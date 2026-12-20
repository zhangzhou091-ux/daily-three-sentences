import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { Sentence } from '../types';
import { storageService } from '../services/storage';
import { supabaseService } from '../services/supabaseService';
import { sentenceAudioService } from '../services/sentenceAudioService';
import { elevenLabsService, getModelIdForEngine } from '../services/elevenLabsService';
import { buildFullHashProbeOpts } from '../services/ttsHashProbeOpts';
import { ttsCloudCacheService } from '../services/ttsCloudCacheService';
import { generateUUID } from '../utils/uuid';
import { getSafeTags } from '../utils/format';
import { getRelativeDateString, getTomorrowDateString } from '../utils/date';
import { listManualEntryErrorFields, validateManualEntryDraft } from '../utils/validators';
import { StatisticsSection } from '../components/manage/StatisticsSection';
import { SentenceList } from '../components/manage/SentenceList';
import { Calendar } from '../components/calendar/Calendar';

const BATCH_SIZE = 100;

/**
 * 拦截 / 无法确认的中性文案：L2 守卫抛异常、L3 服务层守卫返回 null 时共用。
 * 两种成因（云端已有录音 / 状态无法确认）都不该再暗示「API Key 或网络有问题」。
 */
const GUARD_BLOCKED_MESSAGE = '已拦截生成：云端已有录音或无法确认，请刷新或稍后重试';

/**
 * 修复 5(v2.1):弱网检测(Network Information API,仅 Chromium 系可用,iOS Safari 缺失时返回 false)。
 * 弱网时 L2 守卫跳过阶段 3 文件验证——其弱网下本就 fail-open,跳过行为等价且省一次 Storage 请求。
 */
const isWeakNetwork = (): boolean => {
  const conn = (navigator as Navigator & { connection?: { effectiveType?: string; saveData?: boolean } }).connection;
  if (!conn) return false;
  if (conn.saveData) return true;
  return ['slow-2g', '2g'].includes(conn.effectiveType || '');
};

interface ExcelValidationResult {
  valid: boolean;
  error?: string;
}

const validateExcelFile = async (file: File): Promise<ExcelValidationResult> => {
  const MAX_FILE_SIZE = 10 * 1024 * 1024;
  const MIN_XLSX_SIZE = 100;
  const VALID_EXTENSIONS = ['.xlsx', '.xls'];
  
  const fileExtension = file.name.toLowerCase().substring(file.name.lastIndexOf('.'));
  
  if (!VALID_EXTENSIONS.includes(fileExtension)) {
    return { valid: false, error: '请上传 Excel 文件（.xlsx 或 .xls 格式）' };
  }
  
  if (file.size < 8) {
    return { valid: false, error: '文件过小或损坏，无法识别格式' };
  }
  
  if (file.size > MAX_FILE_SIZE) {
    return { valid: false, error: `文件大小不能超过 10MB，当前文件大小：${(file.size / 1024 / 1024).toFixed(2)}MB` };
  }
  
  try {
    const arrayBuffer = await file.slice(0, 8).arrayBuffer();
    const header = new Uint8Array(arrayBuffer);
    
    if (!header || header.length < 4) {
      return { valid: false, error: '文件内容不完整，无法识别格式' };
    }
    
    const isXlsx = header[0] === 0x50 && header[1] === 0x4B && header[2] === 0x03 && header[3] === 0x04;
    const isXls = header.length >= 8 && 
      header[0] === 0xD0 && header[1] === 0xCF && header[2] === 0x11 && header[3] === 0xE0 && 
      header[4] === 0xA1 && header[5] === 0xB1 && header[6] === 0x1A && header[7] === 0xE1;
    
    if (!isXlsx && !isXls) {
      return { valid: false, error: '文件内容不是有效的 Excel 格式' };
    }
    
    if (isXlsx && file.size < MIN_XLSX_SIZE) {
      return { valid: false, error: '文件结构不完整，可能已损坏' };
    }
    
    if (isXlsx && file.size >= 1024) {
      const contentBuffer = await file.slice(0, 1024).arrayBuffer();
      const contentBytes = new Uint8Array(contentBuffer);
      const contentStr = new TextDecoder('utf-8', { fatal: false }).decode(contentBytes);
      
      const hasXlsxStructure = contentStr.includes('[Content_Types]') || 
                                contentStr.includes('.xml') ||
                                contentStr.includes('xl/');
      
      if (!hasXlsxStructure) {
        return { valid: false, error: '文件结构不完整，可能已损坏' };
      }
    }
    
    return { valid: true };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : '文件读取失败，请重试';
    return { valid: false, error: errorMsg };
  }
};

interface ImportProgress {
  total: number;
  processed: number;
  success: number;
  fileDuplicates: number;
  dbDuplicates: number;
  invalidRows: number;
  errors: Array<{ row: number; message: string }>;
  status: 'idle' | 'validating' | 'importing' | 'done' | 'error';
}

interface ManagePageProps {
  sentences: Sentence[];
  onUpdate: () => Promise<void>;
}

const ManagePage: React.FC<ManagePageProps> = ({ sentences, onUpdate }) => {
  const [newEn, setNewEn] = useState('');
  const [newZh, setNewZh] = useState('');
  const [newTags, setNewTags] = useState('');
  const [scheduledDate, setScheduledDate] = useState<string>(() => getTomorrowDateString());
  const [searchQuery, setSearchQuery] = useState('');
  
  const [duplicateWarning, setDuplicateWarning] = useState<{ show: boolean; existing?: Sentence }>({ show: false });
  const [isAddingSentence, setIsAddingSentence] = useState(false);
  const isAddingSentenceRef = useRef(false);
  const [toast, setToast] = useState<{ show: boolean; message: string; type: 'success' | 'error' }>({ show: false, message: '', type: 'success' });
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [isCalendarCollapsed, setIsCalendarCollapsed] = useState(true);

  // 单句覆盖撤销 Toast 状态
  const [undoToast, setUndoToast] = useState<{ show: boolean; message: string; sentenceId: string | null }>({
    show: false,
    message: '',
    sentenceId: null,
  });
  const undoBackupRef = useRef<Sentence | null>(null);
  const undoCloudUpdatedAtRef = useRef<number | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  
  const [importProgress, setImportProgress] = useState<ImportProgress>({
    total: 0,
    processed: 0,
    success: 0,
    fileDuplicates: 0,
    dbDuplicates: 0,
    invalidRows: 0,
    errors: [],
    status: 'idle'
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const xlsxRef = useRef<typeof import('xlsx') | null>(null);
  const xlsxLoadPromiseRef = useRef<Promise<typeof import('xlsx')> | null>(null);
  const isMountedRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);
  const englishInputRef = useRef<HTMLTextAreaElement>(null);
  const scheduledDateInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    };
  }, []);

  const loadXlsx = useCallback(async (): Promise<typeof import('xlsx')> => {
    if (xlsxRef.current) return xlsxRef.current;
    if (xlsxLoadPromiseRef.current) return xlsxLoadPromiseRef.current;

    xlsxLoadPromiseRef.current = import('xlsx').then(mod => {
      xlsxRef.current = mod;
      return mod;
    });
    return xlsxLoadPromiseRef.current;
  }, []);

  const showToast = useCallback((message: string, type: 'success' | 'error') => {
    setToast({ show: true, message, type });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(prev => ({ ...prev, show: false })), 2500);
  }, []);

  const addSentence = useCallback(async () => {
    const english = newEn.trim();
    const chinese = newZh.trim();

    // 防连点闸：必须独立成行、排在最前，不能被校验块吞并（:191 置位 / finally 复位的生命周期依赖它）
    if (isAddingSentenceRef.current) return;

    // 兜底校验：按钮置灰后正常走不到这里；只有跨零点瞬间（渲染时日期仍有效、点击时已是今天）才触发。
    // 必须在 isAddingSentenceRef 置位之前返回，否则 finally 不执行，按钮会永久卡在「正在保存」。
    // 不传 opts.today：取点击那一刻的本地日期。
    const draftErrors = validateManualEntryDraft({ english, chinese, tags: newTags, scheduledDate });
    const errorFields = listManualEntryErrorFields(draftErrors);
    const firstErrorMessage = errorFields.length > 0 ? draftErrors[errorFields[0]] : undefined;
    if (firstErrorMessage) {
      showToast(firstErrorMessage, 'error');
      // 不变式：点击时只有日期可能「新」失效——其余三项的变更都会触发重渲染、按钮随即置灰。
      // 所以只在日期出错时聚焦；将来加规则时不要对其他字段无条件聚焦。
      if (draftErrors.scheduledDate) {
        scheduledDateInputRef.current?.focus();
      }
      return;
    }

    isAddingSentenceRef.current = true;
    setIsAddingSentence(true);

    try {
      const existing = await storageService.checkDuplicate(english);
      if (existing) {
        setDuplicateWarning({ show: true, existing });
        return;
      }

      const tagsArray = getSafeTags(newTags);
      
      const newItem: Sentence = {
        id: generateUUID(),
        english,
        chinese,
        addedAt: Date.now(),
        lastReviewedAt: null,
        nextReviewDate: null,
        intervalIndex: 0,
        masteryLevel: 0,
        timesReviewed: 0,
        wrongDictations: 0,
        tags: tagsArray,
        updatedAt: Date.now(),
        isManual: true,
        scheduledDate
      };
      
      console.log('[TRACE-SCHEDULE] ManagePage预约 | english="' + english + '" | scheduledDate=' + scheduledDate + ' | intervalIndex=0');
      await storageService.addSentence(newItem);
      
      await onUpdate();
      setNewEn('');
      setNewZh('');
      setNewTags('');
      setScheduledDate(getTomorrowDateString());
      setDuplicateWarning({ show: false });
      showToast('✅ 保存成功', 'success');
      
      setTimeout(() => {
        englishInputRef.current?.focus();
      }, 100);
    } catch (error) {
      console.error("保存失败:", error);
      showToast('❌ 保存失败，请重试', 'error');
    } finally {
      isAddingSentenceRef.current = false;
      setIsAddingSentence(false);
    }
  }, [newEn, newZh, newTags, onUpdate, scheduledDate, showToast]);

  const deleteSentence = useCallback(async (id: string) => {
    if (!window.confirm('确定要从数据库中永久移除这句话吗？')) return;
    await storageService.deleteSentence(id);
    await onUpdate();
  }, [onUpdate]);

  const deleteSentenceAudio = useCallback(async (sentence: Sentence) => {
    try {
      await sentenceAudioService.deleteSentenceAudio(sentence);
      showToast('语音缓存已清除', 'success');
      await onUpdate();
    } catch {
      showToast('清除语音缓存失败', 'error');
    }
  }, [onUpdate, showToast]);

  // 第二层去重（第一层在列表组件，按句子同步拦截）：记录正在生成的句子 id
  const generatingIdsRef = useRef(new Set<string>());

  const runGenerateSentenceAudio = useCallback(async (sentence: Sentence, engine: 'elevenlabs' | 'minimax') => {
    // L1 守卫:本地元数据快速拦截(同步,无网络开销)
    // 修复 2:'pending' 是上次生成未完成的本地占位符(云端大概率无文件),与真实路径分开提示
    const hasRealPath = (v?: string) => !!v && v !== 'pending';
    if (hasRealPath(sentence.ttsAudioPathEl) || hasRealPath(sentence.ttsAudioPathMm)) {
      const existingEngine = hasRealPath(sentence.ttsAudioPathEl) ? 'ElevenLabs' : 'MiniMax';
      showToast(`⛔ 云端已有 ${existingEngine} 语音，禁止重新生成`, 'error');
      return;
    }
    if (sentence.ttsAudioPathEl === 'pending' || sentence.ttsAudioPathMm === 'pending') {
      showToast('上次生成未完成（云端无文件），请先清除语音缓存后重试', 'error');
      return;
    }

    // settings 必须先读：L2 守卫的兜底检查需要当前音色 / 模型
    const settings = storageService.getSettings();
    // 候选覆盖全部已知音色 + 旧版格式：换音色后这句话的旧录音也要查得到
    const hashProbeBase = await buildFullHashProbeOpts(settings);

    // L2 守卫:直查 supabase + 文件验证(防御本地元数据与云端不一致)
    // 修复 5(v2.1):弱网时跳过阶段 3 文件验证(其弱网下本就 fail-open,跳过等价且省一次请求)
    try {
      const guard = await ttsCloudCacheService.checkCloudAudioExists(
        sentence.english,
        { ...(isWeakNetwork() ? { skipFileVerify: true } : {}), hashProbe: hashProbeBase }
      );
      // v3.1 第 5 项：手动生成是用户在场的人工动作——云端状态「无法确认」(网络异常 / 文件探测失败)
      // 时明确阻止，而不是像旧版那样把「探测失败」当成「没有」而放行重复生成。
      // iPhone 上没有 Network Information API，弱信号下必走这条分支。
      if (guard.error) {
        showToast('网络不佳，无法确认云端是否已有语音，请稍后重试', 'error');
        return;
      }
      if (guard.exists) {
        const existingEngine = guard.engine === 'elevenlabs' ? 'ElevenLabs' : 'MiniMax';
        showToast(`⛔ 云端已有 ${existingEngine} 语音，禁止重新生成`, 'error');
        return;
      }
    } catch {
      // 守卫本身抛异常 = 无从确认云端状态：不再 fail-open 放行（放行会给已有录音的句子再生成一遍并扣额度）
      console.warn('🔊 [ManagePage] L2 云端守卫异常，拦截生成');
      showToast(GUARD_BLOCKED_MESSAGE, 'error');
      return;
    }

    const text = sentence.english.trim();

    try {
      let blob: Blob | null = null;
      // 合成请求被超时预算切断时置真，用来区分「超时」和「其他失败」
      let timedOut = false;
      const onTimeout = () => {
        timedOut = true;
      };

      if (engine === 'elevenlabs') {
        const apiKey = settings.elevenLabsApiKey;
        if (!apiKey || !apiKey.trim()) {
          showToast('请先在设置中配置 ElevenLabs API Key', 'error');
          return;
        }
        const voiceId = settings.elevenLabsVoiceId || elevenLabsService.getDefaultVoiceId();
        // 模型必须跟随设置里选的 EL 引擎（v3 / multilingual_v2 / v4），否则选了 v4 也仍用 v3 合成。
        // 设置为非 EL 引擎时 getModelIdForEngine 回退 eleven_v3，与改动前行为一致。
        const modelId = getModelIdForEngine(settings.ttsEngine || 'elevenlabs');
        // L3 守卫:服务层兜底(防 L2 与 fetchAudioBlob 之间的竞态)
        blob = await elevenLabsService.fetchAudioBlob(text, apiKey, voiceId, modelId, {
          checkCloudFirst: true,
          onTimeout,
          hashProbe: { ...hashProbeBase, modelId, elevenLabsVoiceId: voiceId },
        });
      } else {
        const { minimaxTtsService } = await import('../services/minimaxTtsService');
        const apiKey = settings.minimaxApiKey || '';
        if (!apiKey.trim()) {
          showToast('请先在设置中配置 MiniMax API Key', 'error');
          return;
        }
        const voiceId = settings.minimaxVoiceId || minimaxTtsService.getDefaultVoiceId();
        blob = await minimaxTtsService.fetchAudioBlob(text, apiKey, voiceId, undefined, {
          checkCloudFirst: true,
          onTimeout,
          hashProbe: { ...hashProbeBase, minimaxVoiceId: voiceId },
        });
      }

      if (blob) {
        const field = engine === 'elevenlabs' ? 'ttsAudioPathEl' : 'ttsAudioPathMm';
        // 占位符只在字段为空时写入：上传可能已经完成并回写了真实路径，整体覆盖会把它抹掉
        await storageService.markSentenceAudioPending(sentence.id, field).catch(() => {});
        showToast('🔊 语音生成成功', 'success');
        await onUpdate();
      } else if (timedOut) {
        showToast('网络慢，生成超时，请稍后重试', 'error');
      } else {
        // L3 兜底拦截也会落到这里（云端已有录音 / 状态无法确认），文案保持中性，不误导用户去查 API Key
        showToast(GUARD_BLOCKED_MESSAGE, 'error');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '未知错误';
      showToast(`语音生成失败: ${msg}`, 'error');
    }
  }, [onUpdate, showToast]);

  const generateSentenceAudio = useCallback(async (sentence: Sentence, engine: 'elevenlabs' | 'minimax') => {
    if (generatingIdsRef.current.has(sentence.id)) return;
    generatingIdsRef.current.add(sentence.id);
    try {
      await runGenerateSentenceAudio(sentence, engine);
    } finally {
      // 生成函数里有多个提前 return，全部经过这里，该句之后才能再次生成
      generatingIdsRef.current.delete(sentence.id);
    }
  }, [runGenerateSentenceAudio]);

  const editSentence = useCallback(async (sentence: Sentence, english: string, chinese: string, tags: string[]) => {
    try {
      const allSentences = await storageService.getSentences();
      const duplicate = allSentences.find(
        s => s.id !== sentence.id &&
        s.english.trim().toLowerCase() === english.toLowerCase()
      );
      if (duplicate) {
        showToast('该英文句子已存在', 'error');
        return;
      }

      const enChanged = sentence.english.trim().toLowerCase() !== english.toLowerCase();
      if (enChanged) {
        try {
          await sentenceAudioService.deleteSentenceAudio(sentence);
        } catch { /* 清缓存失败不影响编辑 */ }
      }

      await storageService.updateSentence(sentence.id, {
        english,
        chinese,
        tags: tags.length > 0 ? tags : undefined,
      });

      showToast('✅ 修改已保存', 'success');
      await onUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '未知错误';
      showToast(`修改失败: ${msg}`, 'error');
    }
  }, [onUpdate, showToast]);

  /**
   * 从云端拉取单条句子并覆盖本地（用户主动触发）
   *
   * 流程：
   * 1. 二次确认（window.confirm 展示字段差异）
   * 2. 调用 supabaseService.fetchSingleCloudSentence 拉取云端数据
   * 3. 调用 syncQueueService.removeTasksForSentence 清理本地待同步队列
   *    （避免旧状态的同步任务把云端又改回旧状态）
   * 4. 调用 storageService.overwriteSingleSentence 覆盖本地（返回备份）
   * 5. 触发 onUpdate 刷新 UI
   * 6. 异步推送跨设备信号（pushSingleSentenceOverwriteSignal）
   * 7. 显示 5 秒撤销 Toast（仅当本地原 intervalIndex >= 云端时才允许撤销）
   */
  const handleRestoreFromCloud = useCallback(async (sentence: Sentence) => {
    if (!supabaseService.isReady) {
      showToast('☁️ 云同步未配置，无法从云端恢复', 'error');
      return;
    }

    // 步骤 1：二次确认
    const confirmMsg = `确定要从云端恢复该句子吗？\n\n` +
      `当前本地状态：\n` +
      `  • 英文：${sentence.english}\n` +
      `  • 阶段：${sentence.intervalIndex}\n` +
      `  • 复习次数：${sentence.timesReviewed}\n` +
      `  • 稳定度：${sentence.stability ?? 0}\n\n` +
      `此操作将用云端数据完全覆盖本地学习进度和状态。\n` +
      `本地音频缓存将保留。`;
    if (!window.confirm(confirmMsg)) return;

    try {
      // 步骤 2：拉取云端数据（记录拉取时的云端 updatedAt 作为乐观锁期望值）
      const cloudSentence = await supabaseService.fetchSingleCloudSentence(
        sentence.id,
        sentence.english
      );

      if (!cloudSentence) {
        showToast('☁️ 云端未找到该句子', 'error');
        return;
      }

      const cloudBeforeUpdatedAt = cloudSentence.updatedAt || 0;
      const restoreTime = Date.now();

      // 步骤 3：构造恢复后的数据（updatedAt = 恢复操作时间）
      // 目的：让云端 updatedAt 成为权威，使其他设备通过正常时间戳比较自动用云端覆盖本地
      const restoredSentence: Sentence = {
        ...cloudSentence,
        id: sentence.id, // 使用本地 ID（与云端一致）
        updatedAt: restoreTime,
      };

      // 步骤 4：乐观锁 Push（filter 式 update + .eq('updatedat', cloudBeforeUpdatedAt)）
      // 成功：云端 updatedAt = restoreTime，成为最新
      // 失败：云端已被其他设备更新，重新拉取最新用之
      const lockResult = await supabaseService.forceUpdateSentenceWithLock(
        restoredSentence,
        cloudBeforeUpdatedAt
      );

      let finalSentence: Sentence;
      if (lockResult.success) {
        // 乐观锁成功：用 restoredSentence（updatedAt = restoreTime）
        finalSentence = restoredSentence;
      } else if (lockResult.actualData) {
        // 乐观锁失败（并发冲突）：云端已被其他设备更新
        // 简化处理：用最新云端数据覆盖本地（用户已主动确认"信任云端"）
        console.log('[RESTORE] 乐观锁冲突，改用最新云端数据:', lockResult.message);
        finalSentence = {
          ...lockResult.actualData,
          id: sentence.id,
          updatedAt: lockResult.actualData.updatedAt || restoreTime,
        };
        showToast('ℹ️ 云端有更新版本，已用最新数据覆盖', 'success');
      } else {
        // Push 失败但无法获取最新数据 → 仍用原始拉取的云端数据覆盖本地
        console.warn('[RESTORE] 乐观锁失败且无法获取最新云端:', lockResult.message);
        finalSentence = restoredSentence;
      }

      // 步骤 5：清理本地待同步队列（动态导入避免循环依赖）
      const { syncQueueService } = await import('../services/syncQueueService');
      syncQueueService.removeTasksForSentence(sentence.id);

      // 记录本地原 intervalIndex（用于决定是否允许撤销）
      const localOriginalInterval = sentence.intervalIndex || 0;
      const cloudInterval = finalSentence.intervalIndex || 0;

      // 步骤 6：覆盖本地（返回备份）
      // finalSentence.updatedAt 与乐观锁 Push 的时间戳一致
      const backup = await storageService.overwriteSingleSentence(finalSentence);

      // 步骤 7：刷新 UI
      await onUpdate();

      // 步骤 8：异步推送跨设备信号（仅当乐观锁 Push 成功时才推信号）
      // 原因：信号 originalUpdatedAt = restoreTime 必须等于云端当前 updatedAt
      //       若 Push 失败，云端 updatedAt ≠ restoreTime，信号检查1会误判
      if (lockResult.success) {
        supabaseService.pushSingleSentenceOverwriteSignal(
          sentence.id,
          sentence.english,
          restoreTime // 信号生成时间 = 恢复操作时间 = 云端新 updatedAt
        ).catch(err => {
          console.warn('⚠️ 推送跨设备信号失败（不影响本次覆盖）:', err instanceof Error ? err.message : String(err));
        });
      }

      // 步骤 9：显示 5 秒撤销 Toast
      // 限制：仅当本地原 intervalIndex >= 云端 intervalIndex 时才允许撤销
      // 原因：若本地 < 云端，说明本地状态已过时，撤销会恢复"脏数据"
      if (backup && localOriginalInterval >= cloudInterval) {
        undoBackupRef.current = backup;
        // 存储云端 updatedAt，供撤销时对齐，避免反向推送污染
        undoCloudUpdatedAtRef.current = finalSentence.updatedAt || restoreTime;
        // 清除之前的 undo 计时器
        if (undoTimerRef.current) clearTimeout(undoTimerRef.current);

        setUndoToast({
          show: true,
          message: '✅ 已从云端恢复',
          sentenceId: sentence.id,
        });

        undoTimerRef.current = setTimeout(() => {
          setUndoToast({ show: false, message: '', sentenceId: null });
          undoBackupRef.current = null;
          undoCloudUpdatedAtRef.current = null;
          undoTimerRef.current = null;
        }, 5000);
      } else {
        showToast('✅ 已从云端恢复', 'success');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '未知错误';
      showToast(`从云端恢复失败: ${msg}`, 'error');
    }
  }, [onUpdate, showToast]);

  /**
   * 撤销单句覆盖：用备份快照恢复本地数据
   * 传入 cloudUpdatedAt 对齐时间戳，避免下次同步反向推送 backup 到云端
   */
  const handleUndoRestore = useCallback(async () => {
    const backup = undoBackupRef.current;
    const cloudUpdatedAt = undoCloudUpdatedAtRef.current;
    if (!backup) return;

    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }

    try {
      await storageService.undoRestoreSingleSentence(backup, cloudUpdatedAt ?? undefined);
      undoBackupRef.current = null;
      undoCloudUpdatedAtRef.current = null;
      setUndoToast({ show: false, message: '', sentenceId: null });
      showToast('↩️ 已撤销恢复', 'success');
      await onUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '未知错误';
      showToast(`撤销失败: ${msg}`, 'error');
    }
  }, [onUpdate, showToast]);

  const handleExcelImport = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    
    if (fileInputRef.current) fileInputRef.current.value = '';
    
    if (!file) return;

    if (isImporting) {
      setImportProgress({
        total: 0,
        processed: 0,
        success: 0,
        fileDuplicates: 0,
        dbDuplicates: 0,
        invalidRows: 0,
        errors: [{ row: 0, message: '已有导入任务进行中，请等待完成' }],
        status: 'error'
      });
      return;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    const validation = await validateExcelFile(file);
    if (!validation.valid) {
      if (!isMountedRef.current) return;
      setImportProgress({
        total: 0,
        processed: 0,
        success: 0,
        fileDuplicates: 0,
        dbDuplicates: 0,
        invalidRows: 0,
        errors: [{ row: 0, message: validation.error || '文件验证失败' }],
        status: 'error'
      });
      return;
    }

    const MAX_IMPORT_COUNT = 500;
    const MAX_ENGLISH_LENGTH = 1000;
    const MAX_CHINESE_LENGTH = 500;

    if (!isMountedRef.current) return;
    setIsImporting(true);
    setImportProgress({
      total: 0,
      processed: 0,
      success: 0,
      fileDuplicates: 0,
      dbDuplicates: 0,
      invalidRows: 0,
      errors: [],
      status: 'validating'
    });

    const reader = new FileReader();
    
    reader.onerror = () => {
      if (!isMountedRef.current) return;
      setIsImporting(false);
      setImportProgress(prev => ({
        ...prev,
        status: 'error',
        errors: [{ row: 0, message: '文件读取失败，请重试。' }]
      }));
    };

    reader.onload = async (evt) => {
      if (signal.aborted || !isMountedRef.current) {
        setIsImporting(false);
        return;
      }
      
      try {
        const XLSX = await loadXlsx();
        const arrayBuffer = evt.target?.result;
        const wb = XLSX.read(arrayBuffer, { type: 'array' });
        
        if (!wb.SheetNames || wb.SheetNames.length === 0) {
          if (!isMountedRef.current) return;
          setIsImporting(false);
          setImportProgress(prev => ({
            ...prev,
            status: 'error',
            errors: [{ row: 0, message: '文件不是有效的 Excel 工作簿（无工作表）' }]
          }));
          return;
        }
        
        const wsname = wb.SheetNames[0];
        const ws = wb.Sheets[wsname];
        const data = XLSX.utils.sheet_to_json(ws) as Record<string, unknown>[];

        if (data.length === 0) {
          if (!isMountedRef.current) return;
          setIsImporting(false);
          setImportProgress(prev => ({
            ...prev,
            status: 'error',
            errors: [{ row: 0, message: 'Excel 文件为空，请检查文件内容。' }]
          }));
          return;
        }

        if (data.length > MAX_IMPORT_COUNT) {
          if (!isMountedRef.current) return;
          setIsImporting(false);
          setImportProgress(prev => ({
            ...prev,
            status: 'error',
            errors: [{ row: 0, message: `文件包含 ${data.length} 行，超过单次上限 ${MAX_IMPORT_COUNT} 行，请分批导入（可按行数拆分 Excel 后分别导入）` }]
          }));
          return;
        }

        const existingEnglishSet = new Set<string>();
        sentences.forEach(s => {
          existingEnglishSet.add(s.english.toLowerCase());
        });

        if (!isMountedRef.current) return;
        setImportProgress(prev => ({ ...prev, total: data.length, status: 'importing' }));

        const baseTime = Date.now();
        const importTimestamp = baseTime;
        const newSentences: Array<{ sentence: Sentence; rowIndex: number }> = [];
        const errors: Array<{ row: number; message: string }> = [];
        let fileDuplicatesCount = 0;
        let dbDuplicatesCount = 0;
        let invalidRowsCount = 0;
        
        const processedEnglish = new Set<string>();

        const findColumnValue = (row: Record<string, unknown>, patterns: string[]): string => {
          for (const pattern of patterns) {
            if (row[pattern] !== undefined && row[pattern] !== null) {
              return String(row[pattern]).trim();
            }
            const key = Object.keys(row).find(k => k.toLowerCase() === pattern.toLowerCase());
            if (key && row[key] !== undefined && row[key] !== null) {
              return String(row[key]).trim();
            }
          }
          return '';
        };

        const englishPatterns = [
          'English', 'english', '英文', '单词', '词汇', '词',
          'Front', 'front', '正面', 'Word', 'word', 'Term', 'term',
          'Source', 'source', '原词', 'Original', 'original',
          'A', 'a', '列A', '列1', 'Column A', 'column_a'
        ];

        const chinesePatterns = [
          'Chinese', 'chinese', '中文', '翻译', '释义', '意思',
          'Back', 'back', '背面', 'Meaning', 'meaning', 'Definition', 'definition',
          'Translation', 'translation', '译文', '解释',
          'B', 'b', '列B', '列2', 'Column B', 'column_b'
        ];

        for (let index = 0; index < data.length; index++) {
          if (signal.aborted || !isMountedRef.current) {
            setIsImporting(false);
            return;
          }
          
          const row = data[index];
          const english = findColumnValue(row, englishPatterns);
          const chinese = findColumnValue(row, chinesePatterns);
          
          if (!english || !chinese) {
            errors.push({ row: index + 1, message: '英文或中文为空' });
            invalidRowsCount++;
            if (index % 50 === 0 || index === data.length - 1) {
              if (!isMountedRef.current) return;
              setImportProgress(prev => ({ ...prev, processed: index + 1, errors, invalidRows: invalidRowsCount }));
              await new Promise(resolve => setTimeout(resolve, 0));
            }
            continue;
          }

          if (english.length > MAX_ENGLISH_LENGTH) {
            errors.push({ row: index + 1, message: `英文内容过长（${english.length}字符）` });
            invalidRowsCount++;
            if (index % 50 === 0 || index === data.length - 1) {
              if (!isMountedRef.current) return;
              setImportProgress(prev => ({ ...prev, processed: index + 1, errors, invalidRows: invalidRowsCount }));
              await new Promise(resolve => setTimeout(resolve, 0));
            }
            continue;
          }

          if (chinese.length > MAX_CHINESE_LENGTH) {
            errors.push({ row: index + 1, message: `中文内容过长（${chinese.length}字符）` });
            invalidRowsCount++;
            if (index % 50 === 0 || index === data.length - 1) {
              if (!isMountedRef.current) return;
              setImportProgress(prev => ({ ...prev, processed: index + 1, errors, invalidRows: invalidRowsCount }));
              await new Promise(resolve => setTimeout(resolve, 0));
            }
            continue;
          }

          const normalizedEnglish = english.toLowerCase();
          
          if (processedEnglish.has(normalizedEnglish)) {
            fileDuplicatesCount++;
            if (index % 50 === 0 || index === data.length - 1) {
              if (!isMountedRef.current) return;
              setImportProgress(prev => ({ ...prev, processed: index + 1, fileDuplicates: fileDuplicatesCount }));
              await new Promise(resolve => setTimeout(resolve, 0));
            }
            continue;
          }

          processedEnglish.add(normalizedEnglish);

          if (existingEnglishSet.has(normalizedEnglish)) {
            dbDuplicatesCount++;
            if (index % 50 === 0 || index === data.length - 1) {
              if (!isMountedRef.current) return;
              setImportProgress(prev => ({ ...prev, processed: index + 1, dbDuplicates: dbDuplicatesCount }));
              await new Promise(resolve => setTimeout(resolve, 0));
            }
            continue;
          }

          const id = generateUUID();
          newSentences.push({
            sentence: {
              id,
              english,
              chinese,
              addedAt: baseTime + index,
              lastReviewedAt: null,
              nextReviewDate: null,
              intervalIndex: 0,
              masteryLevel: 0,
              timesReviewed: 0,
              wrongDictations: 0,
              tags: getSafeTags(row.Tags || row['标签'] || row.tags || row['tags']),
              updatedAt: importTimestamp,
              isManual: false
            },
            rowIndex: index + 1
          });

          if (index % 50 === 0 || index === data.length - 1) {
            if (!isMountedRef.current) return;
            setImportProgress(prev => ({
              ...prev,
              processed: index + 1,
              success: newSentences.length,
              fileDuplicates: fileDuplicatesCount,
              dbDuplicates: dbDuplicatesCount,
              invalidRows: invalidRowsCount
            }));
            await new Promise(resolve => setTimeout(resolve, 0));
          }
        }

        if (newSentences.length > 0) {
          let totalSaved = 0;
          const batchErrors: Array<{ row: number; message: string }> = [];
          
          for (let i = 0; i < newSentences.length; i += BATCH_SIZE) {
            if (signal.aborted || !isMountedRef.current) {
              setIsImporting(false);
              setImportProgress(prev => ({
                ...prev,
                status: 'error',
                errors: [{ row: 0, message: '导入已取消' }]
              }));
              return;
            }
            
            const batch = newSentences.slice(i, i + BATCH_SIZE);
            const batchSentences = batch.map(item => item.sentence);
            
            try {
              const result = await storageService.saveSentences(batchSentences);
              totalSaved += result.saved;
              
              if (result.duplicates > 0) {
                batchErrors.push({ 
                  row: batch[0].rowIndex, 
                  message: `批次 ${Math.floor(i / BATCH_SIZE) + 1} 有 ${result.duplicates} 条重复被跳过` 
                });
              }
              
              if (!isMountedRef.current) {
                setIsImporting(false);
                return;
              }
              setImportProgress(prev => ({
                ...prev,
                success: totalSaved,
                errors: [...prev.errors, ...batchErrors]
              }));
            } catch (batchErr: unknown) {
              const errorMsg = batchErr instanceof Error ? batchErr.message : '未知错误';
              batchErrors.push({ 
                row: batch[0].rowIndex, 
                message: `批次 ${Math.floor(i / BATCH_SIZE) + 1} 保存失败: ${errorMsg}` 
              });
              console.error(`批次 ${Math.floor(i / BATCH_SIZE) + 1} 保存失败:`, batchErr);
            }
          }
          
          await onUpdate();
          
          if (!isMountedRef.current) {
            setIsImporting(false);
            return;
          }
          setImportProgress(prev => ({
            ...prev,
            processed: data.length,
            success: totalSaved,
            fileDuplicates: fileDuplicatesCount,
            dbDuplicates: dbDuplicatesCount,
            invalidRows: invalidRowsCount,
            errors: [...errors, ...batchErrors],
            status: 'done'
          }));
        } else {
          if (!isMountedRef.current) {
            setIsImporting(false);
            return;
          }
          setImportProgress(prev => ({
            ...prev,
            processed: data.length,
            success: 0,
            fileDuplicates: fileDuplicatesCount,
            dbDuplicates: dbDuplicatesCount,
            invalidRows: invalidRowsCount,
            errors,
            status: 'done'
          }));
        }
      } catch (err: unknown) {
        console.error('Import Error:', err);
        if (!isMountedRef.current) {
          setIsImporting(false);
          return;
        }
        const errorMessage = err instanceof Error 
          ? err.message 
          : '导入失败，请确保文件格式正确（支持 .xlsx, .xls 格式）。';
        setImportProgress(prev => ({
          ...prev,
          status: 'error',
          errors: [{ row: 0, message: errorMessage }]
        }));
      } finally {
        setIsImporting(false);
      }
    };
    reader.readAsArrayBuffer(file);
  }, [sentences, onUpdate, isImporting]);

  const resetImportProgress = useCallback(() => {
    setImportProgress({
      total: 0,
      processed: 0,
      success: 0,
      fileDuplicates: 0,
      dbDuplicates: 0,
      invalidRows: 0,
      errors: [],
      status: 'idle'
    });
  }, []);

  const sentenceTagsMap = useMemo(() => {
    return new Map(sentences.map(s => [s.id, getSafeTags(s.tags)]));
  }, [sentences]);

  const filteredSentences = useMemo(() => {
    if (!searchQuery || searchQuery.trim() === '') return sentences;
    const query = searchQuery.toLowerCase();
    return sentences.filter(s => {
      const tags = sentenceTagsMap.get(s.id) || [];
      const en = (s.english || '').toLowerCase();
      const zh = s.chinese || '';
      return en.includes(query) ||
        zh.includes(query) ||
        tags.some(t => t.toLowerCase().includes(query));
    });
  }, [sentences, searchQuery, sentenceTagsMap]);

  const exportToExcel = useCallback(async () => {
    const XLSX = await loadXlsx();
    const data = sentences.map(s => {
      const tags = sentenceTagsMap.get(s.id) || [];
      return {
        English: s.english,
        Chinese: s.chinese,
        Tags: tags.join(';'),
        Stage: s.intervalIndex,
        AddedAt: new Date(s.addedAt).toLocaleString()
      };
    });
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sentences");

    const filename = `Database_Backup_${new Date().toISOString().split('T')[0]}.xlsx`;
    const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

    if (navigator.share && navigator.canShare && navigator.canShare({ files: [new File([blob], filename, { type: blob.type })] })) {
      try {
        await navigator.share({
          files: [new File([blob], filename, { type: blob.type })],
          title: '导出 Excel 备份',
        });
        return;
      } catch {
      }
    }

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [sentences, sentenceTagsMap]);

  // 手动入库校验：每次渲染现算（「今天」随时间变，不做缓存），决定保存按钮是否置灰与提示行内容
  const manualEntryErrors = validateManualEntryDraft({
    english: newEn,
    chinese: newZh,
    tags: newTags,
    scheduledDate,
  });
  const manualEntryErrorFields = listManualEntryErrorFields(manualEntryErrors);
  const manualEntryIncomplete = manualEntryErrorFields.length > 0;
  const manualEntryThreeTextsEmpty = newEn.trim() === '' && newZh.trim() === '' && newTags.trim() === '';
  const manualEntryDateValid = manualEntryErrors.scheduledDate === undefined;
  // 提示行抑制条件：三项文本全空「且」日期合法 → 不渲染（刚进页面 / 保存成功后清空）。
  // 日期不合法时即使文本全空也要显示，否则会出现「灰按钮却没有任何解释」。
  const showManualEntryHint = manualEntryIncomplete && !(manualEntryThreeTextsEmpty && manualEntryDateValid);
  const manualEntryHintText = manualEntryErrorFields
    .map(field => manualEntryErrors[field] ?? '')
    .filter(message => message !== '')
    .join('；');

  return (
    <div className="space-y-10 animate-in fade-in slide-in-from-bottom-2 duration-700">
      
      {/* 统计分析部分（Memoized） */}
      <StatisticsSection 
        sentences={sentences} 
        onImportClick={() => {
          if (!isImporting) {
            fileInputRef.current?.click();
          }
        }}
        importStatus={importProgress.status}
      />
      
      {/* 隐藏的文件输入框 */}
      <input 
        type="file" 
        ref={fileInputRef} 
        className="absolute opacity-0 pointer-events-none w-0 h-0" 
        accept=".xlsx, .xls" 
        onChange={handleExcelImport}
      />

      {importProgress.status !== 'idle' && (
        <div className="apple-card p-10">
          <div className="flex justify-between items-center mb-6">
            <h2 className="text-xl font-black text-gray-900 tracking-tight">导入进度</h2>
            {(importProgress.status === 'done' || importProgress.status === 'error') && (
              <button 
                onClick={resetImportProgress}
                className="text-[10px] font-black text-gray-600 bg-gray-100 px-4 py-2 rounded-full uppercase tracking-widest hover:bg-gray-200 transition-colors"
              >
                关闭
              </button>
            )}
          </div>

          {importProgress.status === 'validating' && (
            <div className="text-center py-10">
              <div className="animate-spin w-10 h-10 border-4 border-blue-500 border-t-transparent rounded-full mx-auto mb-4"></div>
              <p className="text-gray-600 font-bold">正在验证数据...</p>
            </div>
          )}

          {importProgress.status === 'importing' && (
            <div className="space-y-6">
              <div className="flex justify-between text-sm font-bold text-gray-600">
                <span>处理中</span>
                <span>{importProgress.processed} / {importProgress.total}</span>
              </div>
              <div className="w-full bg-gray-200 rounded-full h-3 overflow-hidden">
                <div 
                  className="bg-blue-500 h-full rounded-full transition-all duration-300"
                  style={{ width: `${importProgress.total > 0 ? (importProgress.processed / importProgress.total) * 100 : 0}%` }}
                ></div>
              </div>
              <div className="grid grid-cols-4 gap-4 text-sm">
                <div className="bg-green-50 p-4 rounded-2xl">
                  <p className="text-green-600 font-black text-2xl">{importProgress.success}</p>
                  <p className="text-green-500 text-[9px] font-black uppercase tracking-widest">成功导入</p>
                </div>
                <div className="bg-amber-50 p-4 rounded-2xl">
                  <p className="text-amber-600 font-black text-2xl">{importProgress.fileDuplicates}</p>
                  <p className="text-amber-500 text-[9px] font-black uppercase tracking-widest">文件内重复</p>
                </div>
                <div className="bg-orange-50 p-4 rounded-2xl">
                  <p className="text-orange-600 font-black text-2xl">{importProgress.dbDuplicates}</p>
                  <p className="text-orange-500 text-[9px] font-black uppercase tracking-widest">数据库已存在</p>
                </div>
                <div className="bg-gray-50 p-4 rounded-2xl">
                  <p className="text-gray-600 font-black text-2xl">{importProgress.invalidRows}</p>
                  <p className="text-gray-500 text-[9px] font-black uppercase tracking-widest">无效行</p>
                </div>
              </div>
              <button
                onClick={() => {
                  if (abortControllerRef.current) {
                    abortControllerRef.current.abort();
                    setIsImporting(false);
                    setImportProgress(prev => ({ ...prev, status: 'error', errors: [{ row: 0, message: '导入已取消' }] }));
                  }
                }}
                className="w-full py-3 px-4 bg-red-500 hover:bg-red-600 text-white font-bold rounded-xl transition-colors"
              >
                取消导入
              </button>
            </div>
          )}

          {importProgress.status === 'done' && (
            <div className="space-y-6">
              <div className="grid grid-cols-4 gap-4 text-sm">
                <div className="bg-green-50 p-6 rounded-2xl text-center">
                  <p className="text-green-600 font-black text-3xl">{importProgress.success}</p>
                  <p className="text-green-500 text-[9px] font-black uppercase tracking-widest mt-2">成功导入</p>
                </div>
                <div className="bg-amber-50 p-6 rounded-2xl text-center">
                  <p className="text-amber-600 font-black text-3xl">{importProgress.fileDuplicates}</p>
                  <p className="text-amber-500 text-[9px] font-black uppercase tracking-widest mt-2">文件内重复</p>
                </div>
                <div className="bg-orange-50 p-6 rounded-2xl text-center">
                  <p className="text-orange-600 font-black text-3xl">{importProgress.dbDuplicates}</p>
                  <p className="text-orange-500 text-[9px] font-black uppercase tracking-widest mt-2">数据库已存在</p>
                </div>
                <div className="bg-gray-50 p-6 rounded-2xl text-center">
                  <p className="text-gray-600 font-black text-3xl">{importProgress.invalidRows}</p>
                  <p className="text-gray-600 text-[9px] font-black uppercase tracking-widest mt-2">无效行</p>
                </div>
              </div>
              
              {importProgress.errors.length > 0 && (
                <div className="bg-red-50 border border-red-200 rounded-2xl p-6">
                  <h3 className="text-red-800 font-black text-sm mb-4">验证错误详情</h3>
                  <div className="space-y-2 max-h-40 overflow-y-auto">
                    {importProgress.errors.slice(0, 10).map((err, idx) => (
                      <p key={idx} className="text-red-600 text-xs">
                        第 {err.row} 行：{err.message}
                      </p>
                    ))}
                    {importProgress.errors.length > 10 && (
                      <p className="text-red-500 text-xs italic">...还有 {importProgress.errors.length - 10} 条错误</p>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {importProgress.status === 'error' && (
            <div className="text-center py-10">
              <div className="text-red-500 text-4xl mb-4">❌</div>
              <p className="text-red-600 font-bold mb-2">导入失败</p>
              {importProgress.errors.map((err, idx) => (
                <p key={idx} className="text-red-500 text-sm">{err.message}</p>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="apple-card p-10 space-y-6">
        <h2 className="text-xl font-black text-gray-900 tracking-tight">手动入库</h2>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="manual-entry-english" className="block text-xs font-bold text-gray-400">
              英文句子<span className="text-red-500 ml-0.5" aria-hidden="true">*</span>
            </label>
            <textarea
              id="manual-entry-english"
              ref={englishInputRef}
              value={newEn}
              onChange={(e) => { setNewEn(e.target.value); setDuplicateWarning({ show: false }); }}
              placeholder="录入精彩英文句子..."
              aria-required="true"
              className="w-full p-6 bg-gray-50 rounded-[1.8rem] border-none focus:ring-2 focus:ring-gray-200 outline-none text-lg font-bold"
              rows={2}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="manual-entry-chinese" className="block text-xs font-bold text-gray-400">
              中文翻译<span className="text-red-500 ml-0.5" aria-hidden="true">*</span>
            </label>
            <textarea
              id="manual-entry-chinese"
              value={newZh}
              onChange={(e) => setNewZh(e.target.value)}
              placeholder="中文翻译..."
              aria-required="true"
              className="w-full p-6 bg-gray-50 rounded-[1.8rem] border-none focus:ring-2 focus:ring-gray-200 outline-none text-lg font-bold"
              rows={2}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="manual-entry-tags" className="block text-xs font-bold text-gray-400">
              标签<span className="text-red-500 ml-0.5" aria-hidden="true">*</span>
            </label>
            <input
              id="manual-entry-tags"
              value={newTags}
              onChange={(e) => setNewTags(e.target.value)}
              placeholder="标签 (用逗号分隔)"
              aria-required="true"
              className="px-6 py-4 bg-gray-50 rounded-2xl border-none focus:ring-2 focus:ring-gray-200 outline-none text-sm font-medium"
            />
          </div>
          
          <div className="flex items-center gap-3">
            <label htmlFor="manual-entry-scheduled-date" className="text-sm font-bold text-gray-500 shrink-0">
              预约日期<span className="text-red-500 ml-0.5" aria-hidden="true">*</span>
            </label>
            <div className="flex items-center gap-2">
              {(() => {
                const options = [
                  { value: getTomorrowDateString(), label: '次日' },
                  { value: getRelativeDateString(2), label: '后天' },
                ];
                return options.map(opt => (
                  <button
                    key={opt.value}
                    onClick={() => setScheduledDate(opt.value)}
                    className={`px-4 py-2 rounded-full text-xs font-bold transition-all ${
                      scheduledDate === opt.value
                        ? 'bg-black text-white shadow-sm'
                        : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ));
              })()}
              <input
                id="manual-entry-scheduled-date"
                ref={scheduledDateInputRef}
                type="date"
                value={scheduledDate}
                onChange={(e) => setScheduledDate(e.target.value)}
                min={getTomorrowDateString()}
                aria-required="true"
                className="px-3 py-2 bg-gray-50 rounded-xl border-none text-sm font-medium text-gray-600 focus:ring-2 focus:ring-gray-200 outline-none"
              />
            </div>
          </div>
          
          {duplicateWarning.show && duplicateWarning.existing && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
              <div className="flex items-start gap-3">
                <span className="text-amber-500 text-xl">⚠️</span>
                <div className="flex-1">
                  <p className="text-amber-800 font-bold text-sm">该英文句子已存在</p>
                  <p className="text-amber-600 text-xs mt-1">
                    已有翻译：{duplicateWarning.existing.chinese}
                  </p>
                </div>
                <button 
                  onClick={() => setDuplicateWarning({ show: false })}
                  className="text-amber-400 hover:text-amber-600 text-lg"
                >
                  ✕
                </button>
              </div>
            </div>
          )}
          
          {showManualEntryHint && (
            <p
              role="status"
              aria-live="polite"
              className="text-sm font-bold text-red-500"
            >
              {manualEntryHintText}
            </p>
          )}
          
          <button 
            onClick={addSentence} 
            disabled={isAddingSentence || manualEntryIncomplete}
            className={`w-full py-5 rounded-[2rem] font-black text-lg shadow-xl transition-all ${
              isAddingSentence || manualEntryIncomplete
                ? 'bg-gray-400 cursor-not-allowed' 
                : 'bg-black text-white active:scale-95 shadow-black/10'
            }`}
          >
            {isAddingSentence ? (
              <span className="flex items-center justify-center gap-2">
                <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                正在保存...
              </span>
            ) : (
              "保存单条到数据库"
            )}
          </button>
        </div>
      </div>

      <div className="mb-6">
        <button
          onClick={() => setIsCalendarCollapsed(v => !v)}
          className="w-full flex items-center justify-between px-1 py-2 min-h-[44px] text-sm font-black text-gray-600 hover:text-gray-900 transition-colors"
        >
          <span className="flex items-center gap-2">
            <span className="w-1.5 h-4 bg-indigo-500 rounded-full"></span>
            日程表
          </span>
          <span className="text-lg transition-transform" style={{ transform: isCalendarCollapsed ? 'rotate(0deg)' : 'rotate(180deg)' }}>
            ▼
          </span>
        </button>
        {!isCalendarCollapsed && <Calendar sentences={sentences} />}
      </div>

      <div className="space-y-6">
        <div className="flex justify-between items-end px-6">
           <h3 className="text-[11px] font-black text-gray-600 uppercase tracking-[0.3em]">Database Explorer</h3>
           <button onClick={exportToExcel} className="text-[10px] font-black text-blue-500 uppercase tracking-widest flex items-center gap-1.5 bg-blue-50 px-4 py-2 rounded-full hover:bg-blue-100 transition-all">📤 导出 Excel 备份</button>
        </div>
        
        <div className="px-6">
            <input 
              type="text" 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="🔍 在词库中快速检索..."
              className="w-full px-6 py-4 bg-white/50 backdrop-blur-md rounded-2xl border border-black/5 outline-none text-sm font-bold focus:bg-white transition-all shadow-sm"
            />
        </div>

        {/* 使用提取后的句子列表组件 */}
        <SentenceList
          sentences={filteredSentences}
          onDeleteAudio={deleteSentenceAudio}
          onGenerateAudio={generateSentenceAudio}
          onEdit={editSentence}
          onOverwriteFromCloud={handleRestoreFromCloud}
        />
      </div>

      {undoToast.show && (
        <div className="fixed bottom-20 left-4 right-4 z-[100] px-4 py-3 rounded-xl text-sm font-medium shadow-lg animate-fade-in flex items-center justify-between bg-blue-500 text-white">
          <span>{undoToast.message}</span>
          <button
            onClick={handleUndoRestore}
            className="ml-3 px-3 py-1 bg-white text-blue-600 rounded-lg text-xs font-black uppercase tracking-wider active:scale-95 transition-transform"
          >
            撤销
          </button>
        </div>
      )}

      {toast.show && (
        <div
          role="alert"
          className={`fixed bottom-20 left-4 right-4 z-[100] px-4 py-2 rounded-xl text-sm font-medium shadow-lg animate-fade-in flex items-center justify-center ${
          toast.type === 'success' ? 'bg-green-500 text-white' : 'bg-red-500 text-white'
        }`}>
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
};

export default ManagePage;
