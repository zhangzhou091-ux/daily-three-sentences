/**
 * 音色来源记录（叶子模块）
 *
 * 哈希候选要覆盖「这句话历史上可能用过的全部音色」。音色有三个来源：
 * 1. 代码内置的默认音色（elevenLabsVoices.DEFAULT_VOICES）；
 * 2. 账号下的全部音色——设置页调 /v1/voices 拉回来的列表（含内置表之外的音色与自定义音色），
 *    拉取成功时记到这里；
 * 3. 本机实际用来生成过录音的音色（上传时记录）。
 *
 * 只依赖 elevenLabsVoices 与 localStorage，不引用任何服务模块。
 */
import { DEFAULT_VOICES } from './elevenLabsVoices';

const USED_KEY = 'tts-used-elevenlabs-voices';
const ACCOUNT_KEY = 'tts-account-elevenlabs-voices';
/** 防止异常情况下无限增长 */
const MAX_REMEMBERED = 500;

const readList = (key: string): string[] => {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
  } catch {
    return [];
  }
};

const writeList = (key: string, ids: string[]): void => {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(ids.slice(0, MAX_REMEMBERED)));
  } catch { /* 存储不可用时只是少一条候选，不影响其余逻辑 */ }
};

const unique = (ids: readonly string[]): string[] => Array.from(new Set(ids.filter(Boolean)));

/** 记下「本机用这个音色生成过录音」（上传成功与登记写入时调用） */
export const rememberUsedElevenLabsVoice = (voiceId: string | undefined | null): void => {
  const id = (voiceId || '').trim();
  if (!id) return;
  writeList(USED_KEY, unique([id, ...readList(USED_KEY)]));
};

/** 记下账号音色列表（/v1/voices 拉取成功时调用） */
export const rememberAccountElevenLabsVoices = (voiceIds: readonly (string | undefined | null)[]): void => {
  const incoming = voiceIds.map(v => (v || '').trim()).filter(Boolean);
  if (incoming.length === 0) return;
  writeList(ACCOUNT_KEY, unique([...incoming, ...readList(ACCOUNT_KEY)]));
};

/** 全部已知音色：默认音色 ∪ 账号音色 ∪ 本机用过的音色 */
export const getKnownElevenLabsVoiceIds = (): string[] => {
  return unique([
    ...DEFAULT_VOICES.map(v => v.voice_id),
    ...readList(ACCOUNT_KEY),
    ...readList(USED_KEY),
  ]);
};

/** 仅测试使用 */
export const resetVoiceHistoryForTests = (): void => {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(USED_KEY);
    localStorage.removeItem(ACCOUNT_KEY);
  } catch { /* ignore */ }
};
