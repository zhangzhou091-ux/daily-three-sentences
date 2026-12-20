import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import ManagePage from './ManagePage';
import { Sentence } from '../types';

// SentenceList 的 mock 工厂会被提升到模块顶部，不能直接引用 describe 作用域里的常量
const { mockSentence } = vi.hoisted(() => ({
  mockSentence: {
    id: 'gen-1',
    english: 'hello world',
    chinese: '你好，世界',
    addedAt: 0,
    lastReviewedAt: null,
    nextReviewDate: null,
    intervalIndex: 0,
    masteryLevel: 0,
    timesReviewed: 0,
    wrongDictations: 0,
    tags: [],
    updatedAt: 0,
    isManual: true,
  },
}));

const mockCheckDuplicate = vi.fn();
const mockAddSentence = vi.fn();
const mockGetSettings = vi.fn();
/** L2 云端守卫替身：默认「没有录音」，用例可改成命中 / 抛异常 */
const mockCheckCloudAudioExists = vi.fn(async (..._args: unknown[]): Promise<{ exists: boolean; error?: boolean; engine?: string; path?: string }> => ({ exists: false }));
const mockMarkPending = vi.fn(async (..._args: unknown[]) => undefined);
const mockFetchAudioBlob = vi.fn(async (..._args: unknown[]) => new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' }));
/** 记录被传入的引擎，并按真实实现返回模型 ID */
const mockGetModelIdForEngine = vi.fn((engine: string) => {
  if (engine === 'eleven_multilingual_v2') return 'eleven_multilingual_v2';
  if (engine === 'eleven_v4') return 'eleven_v4';
  return 'eleven_v3';
});

vi.mock('../services/storage', () => ({
  storageService: {
    checkDuplicate: (...args: unknown[]) => mockCheckDuplicate(...args),
    addSentence: (...args: unknown[]) => mockAddSentence(...args),
    deleteSentence: vi.fn(),
    saveSentences: vi.fn(),
    getSettings: () => mockGetSettings(),
    markSentenceAudioPending: (...args: unknown[]) => mockMarkPending(...args),
  }
}));

vi.mock('../services/elevenLabsService', () => ({
  getModelIdForEngine: (engine: string) => mockGetModelIdForEngine(engine),
  // 与真实实现保持一致：哈希兜底探测要把每个 ElevenLabs 模型的路径都算一遍
  EL_MODEL_VARIANTS: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
  elevenLabsService: {
    getDefaultVoiceId: () => 'voice-el',
    fetchAudioBlob: (...args: unknown[]) => mockFetchAudioBlob(...args),
  },
}));

vi.mock('../services/ttsCloudCacheService', () => ({
  ttsCloudCacheService: {
    checkCloudAudioExists: (...args: unknown[]) => mockCheckCloudAudioExists(...args),
  },
}));

vi.mock('../components/manage/StatisticsSection', () => ({
  StatisticsSection: () => <div data-testid="statistics-section" />
}));

vi.mock('../components/manage/SentenceList', () => ({
  SentenceList: ({ onGenerateAudio }: { onGenerateAudio?: (s: unknown, e: 'elevenlabs' | 'minimax') => void }) => (
    <button data-testid="generate-el" onClick={() => onGenerateAudio?.(mockSentence, 'elevenlabs')}>
      生成 ElevenLabs
    </button>
  ),
}));

describe('ManagePage duplicate guard', () => {
  const existingSentence: Sentence = {
    id: 'existing-1',
    english: 'hello world',
    chinese: '你好，世界',
    addedAt: Date.now(),
    lastReviewedAt: null,
    nextReviewDate: null,
    intervalIndex: 0,
    masteryLevel: 0,
    timesReviewed: 0,
    wrongDictations: 0,
    tags: ['greeting'],
    updatedAt: Date.now(),
    isManual: true
  };

  beforeEach(() => {
    mockCheckDuplicate.mockReset();
    mockAddSentence.mockReset();
    mockGetSettings.mockReset();
    mockMarkPending.mockClear();
    mockFetchAudioBlob.mockClear();
    mockGetModelIdForEngine.mockClear();
    mockGetSettings.mockReturnValue({
      ttsEngine: 'elevenlabs',
      elevenLabsApiKey: 'sk_test',
      elevenLabsVoiceId: 'voice-el',
    });
  });

  it('检测到重复英文时仅提示冲突，不覆盖旧数据', async () => {
    mockCheckDuplicate.mockResolvedValue(existingSentence);

    const renderResult = render(<ManagePage sentences={[existingSentence]} onUpdate={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText('录入精彩英文句子...'), {
      target: { value: 'Hello World' }
    });
    fireEvent.change(screen.getByPlaceholderText('中文翻译...'), {
      target: { value: '新的翻译' }
    });
    // 四项必填生效后，按钮只有填齐才能点：补填标签，并把日期设为远期有效值（不依赖「明天」，无午夜偶发）
    fireEvent.change(screen.getByPlaceholderText('标签 (用逗号分隔)'), {
      target: { value: '标签A' }
    });
    const { container } = renderResult;
    const dateInput = container.querySelector<HTMLInputElement>('input[type="date"]');
    if (!dateInput) throw new Error('未找到日期输入框');
    fireEvent.change(dateInput, { target: { value: '2099-01-01' } });
    fireEvent.click(screen.getByText('保存单条到数据库'));

    expect(await screen.findByText('该英文句子已存在')).toBeInTheDocument();
    expect(screen.getByText('已有翻译：你好，世界')).toBeInTheDocument();
    expect(mockAddSentence).not.toHaveBeenCalled();
  });
});

describe('ManagePage 生成语音时的模型选择', () => {
  beforeEach(() => {
    mockGetSettings.mockReset();
    mockFetchAudioBlob.mockClear();
    mockGetModelIdForEngine.mockClear();
    mockMarkPending.mockClear();
    mockCheckCloudAudioExists.mockReset();
    mockCheckCloudAudioExists.mockResolvedValue({ exists: false });
  });

  it('设置选了 eleven_v4 时，合成请求带 model_id=eleven_v4', async () => {
    mockGetSettings.mockReturnValue({
      ttsEngine: 'eleven_v4',
      elevenLabsApiKey: 'sk_test',
      elevenLabsVoiceId: 'voice-el',
    });

    render(<ManagePage sentences={[mockSentence as unknown as Sentence]} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('generate-el'));

    await waitFor(() => expect(mockFetchAudioBlob).toHaveBeenCalled());
    // 模型必须由设置里的引擎推导，而不是留空回退 eleven_v3
    expect(mockGetModelIdForEngine).toHaveBeenCalledWith('eleven_v4');
    const call = mockFetchAudioBlob.mock.calls[0];
    expect(call[3]).toBe('eleven_v4');
  });

  it('设置仍是 elevenlabs 时，合成请求带 model_id=eleven_v3（既有行为不变）', async () => {
    mockGetSettings.mockReturnValue({
      ttsEngine: 'elevenlabs',
      elevenLabsApiKey: 'sk_test',
      elevenLabsVoiceId: 'voice-el',
    });

    render(<ManagePage sentences={[mockSentence as unknown as Sentence]} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('generate-el'));

    await waitFor(() => expect(mockFetchAudioBlob).toHaveBeenCalled());
    const call = mockFetchAudioBlob.mock.calls[0];
    expect(call[3]).toBe('eleven_v3');
  });

  it('设置是 multilingual_v2 时，合成请求带 model_id=eleven_multilingual_v2', async () => {
    mockGetSettings.mockReturnValue({
      ttsEngine: 'eleven_multilingual_v2',
      elevenLabsApiKey: 'sk_test',
      elevenLabsVoiceId: 'voice-el',
    });

    render(<ManagePage sentences={[mockSentence as unknown as Sentence]} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('generate-el'));

    await waitFor(() => expect(mockFetchAudioBlob).toHaveBeenCalled());
    const call = mockFetchAudioBlob.mock.calls[0];
    expect(call[3]).toBe('eleven_multilingual_v2');
  });

  it('L2 守卫本身抛异常 → 拦截生成并弹提示（守卫出错不得静默放行）', async () => {
    mockGetSettings.mockReturnValue({
      ttsEngine: 'elevenlabs',
      elevenLabsApiKey: 'sk_test',
      elevenLabsVoiceId: 'voice-el',
    });
    mockCheckCloudAudioExists.mockRejectedValue(new Error('guard blew up'));

    render(<ManagePage sentences={[mockSentence as unknown as Sentence]} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('generate-el'));

    await waitFor(() => expect(within(screen.getByRole('alert')).getByText(
      '已拦截生成：云端已有录音或无法确认，请刷新或稍后重试'
    )).toBeInTheDocument());
    expect(mockFetchAudioBlob).not.toHaveBeenCalled();
  });

  it('传入 hashProbe 且哈希路径命中云端已有录音 → 生成被拦截', async () => {
    mockGetSettings.mockReturnValue({
      ttsEngine: 'elevenlabs',
      elevenLabsApiKey: 'sk_test',
      elevenLabsVoiceId: 'voice-el',
    });
    mockCheckCloudAudioExists.mockResolvedValue({
      exists: true,
      engine: 'elevenlabs',
      path: 'elevenlabs/v2/hash.wav',
    });

    render(<ManagePage sentences={[mockSentence as unknown as Sentence]} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('generate-el'));

    await waitFor(() => expect(within(screen.getByRole('alert')).getByText(
      /云端已有.*语音.*禁止重新生成/
    )).toBeInTheDocument());
    expect(mockFetchAudioBlob).not.toHaveBeenCalled();
    // 守卫必须拿到哈希探测参数（当前音色 × 全部模型 + MiniMax）
    const options = mockCheckCloudAudioExists.mock.calls[0][1] as { hashProbe?: Record<string, unknown> };
    expect(options.hashProbe).toEqual(expect.objectContaining({
      engine: 'elevenlabs',
      modelId: 'eleven_v3',
      elevenLabsVoiceId: 'voice-el',
      modelIds: ['eleven_v3', 'eleven_multilingual_v2', 'eleven_v4'],
    }));
  });
});

describe('ManagePage 手动入库必填与日期限制', () => {
  /** 用本地时间构造，不用带 Z 的 ISO 串：本地日期在任何时区都稳定 */
  const FIXED_NOW = new Date(2026, 5, 1, 10, 0, 0);
  const FIXED_TODAY = '2026-06-01';
  const FIXED_TOMORROW = '2026-06-02';
  /** 远期有效日期：任何时刻点击，兜底校验都必然通过 */
  const FAR_FUTURE_DATE = '2099-01-01';

  const setupMocks = () => {
    mockCheckDuplicate.mockReset();
    mockAddSentence.mockReset();
    mockGetSettings.mockReset();
    mockGetSettings.mockReturnValue({
      ttsEngine: 'elevenlabs',
      elevenLabsApiKey: 'sk_test',
      elevenLabsVoiceId: 'voice-el',
    });
  };

  const getSaveButton = () => screen.getByRole('button', { name: '保存单条到数据库' });
  const getHint = () => screen.getByRole('status');
  const queryHint = () => screen.queryByRole('status');

  /** 日期输入框无 placeholder，按 type 定位（全文件唯一） */
  const getDateInput = (container: HTMLElement): HTMLInputElement => {
    const el = container.querySelector<HTMLInputElement>('input[type="date"]');
    if (!el) throw new Error('未找到日期输入框');
    return el;
  };

  const fillEnglish = (value = 'Hello world') =>
    fireEvent.change(screen.getByPlaceholderText('录入精彩英文句子...'), { target: { value } });
  const fillChinese = (value = '你好，世界') =>
    fireEvent.change(screen.getByPlaceholderText('中文翻译...'), { target: { value } });
  const fillTags = (value = '标签A') =>
    fireEvent.change(screen.getByPlaceholderText('标签 (用逗号分隔)'), { target: { value } });
  const fillCompleteDraft = () => {
    fillEnglish();
    fillChinese();
    fillTags();
  };

  afterEach(() => {
    // 无条件复位：同时清掉「只固定系统时间」与假计时器两种状态
    vi.useRealTimers();
  });

  describe('固定日期（只固定系统时间，不启用假计时器）', () => {
    beforeEach(() => {
      setupMocks();
      vi.setSystemTime(FIXED_NOW);
    });

    it('缺英文句子时按钮置灰并提示，不查重不入库', () => {
      const { container } = render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      fillChinese();
      fillTags();

      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('请填写英文句子');
      expect(mockAddSentence).not.toHaveBeenCalled();
      expect(mockCheckDuplicate).not.toHaveBeenCalled();
      expect(getDateInput(container).value).toBe(FIXED_TOMORROW);
    });

    it('缺中文翻译时按钮置灰并提示', () => {
      render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      fillEnglish();
      fillTags();

      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('请填写中文翻译');
      expect(mockAddSentence).not.toHaveBeenCalled();
    });

    it('缺标签时按钮置灰并提示', () => {
      render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      fillEnglish();
      fillChinese();

      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('请至少填写一个标签');
      expect(mockAddSentence).not.toHaveBeenCalled();
      expect(mockCheckDuplicate).not.toHaveBeenCalled();
    });

    it('标签只输逗号算没填，按钮置灰并提示', () => {
      render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      fillEnglish();
      fillChinese();
      fillTags(',,,');

      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('请至少填写一个标签');
      expect(mockAddSentence).not.toHaveBeenCalled();
    });

    it('预约日期为今天时按钮置灰并提示', () => {
      const { container } = render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      fillCompleteDraft();
      expect(getSaveButton()).toBeEnabled();
      fireEvent.change(getDateInput(container), { target: { value: FIXED_TODAY } });

      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('预约日期必须晚于今天');
      expect(mockAddSentence).not.toHaveBeenCalled();
      expect(mockCheckDuplicate).not.toHaveBeenCalled();
    });

    it('预约日期为昨天时按钮置灰并提示', () => {
      const { container } = render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      fillCompleteDraft();
      fireEvent.change(getDateInput(container), { target: { value: '2026-05-31' } });

      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('预约日期必须晚于今天');
      expect(mockAddSentence).not.toHaveBeenCalled();
    });

    it('预约日期被清空时（三项文本也为空）仍显示提示，不出现「灰按钮无解释」', () => {
      const { container } = render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      fireEvent.change(getDateInput(container), { target: { value: '' } });

      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('请填写英文句子；请填写中文翻译；请至少填写一个标签；请选择预约日期');
      expect(mockAddSentence).not.toHaveBeenCalled();
    });

    it('四项齐全且日期晚于今天时可保存，标签与日期原样入库', async () => {
      const onUpdate = vi.fn(async () => undefined);
      const { container } = render(<ManagePage sentences={[]} onUpdate={onUpdate} />);
      fillCompleteDraft();
      fireEvent.change(getDateInput(container), { target: { value: FAR_FUTURE_DATE } });

      expect(queryHint()).toBeNull();
      expect(getSaveButton()).toBeEnabled();
      fireEvent.click(getSaveButton());

      await waitFor(() => expect(mockAddSentence).toHaveBeenCalledTimes(1));
      expect(mockCheckDuplicate).toHaveBeenCalledWith('Hello world');
      expect(mockAddSentence).toHaveBeenCalledWith(expect.objectContaining({
        english: 'Hello world',
        chinese: '你好，世界',
        tags: ['标签A'],
        scheduledDate: FAR_FUTURE_DATE,
        isManual: true,
        intervalIndex: 0,
      }));
      await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    });

    it('默认日期与下限都等于明天', () => {
      const { container } = render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      const dateInput = getDateInput(container);

      expect(dateInput.value).toBe(FIXED_TOMORROW);
      expect(dateInput.getAttribute('min')).toBe(FIXED_TOMORROW);
    });

    it('刚进页面（三项文本全空且日期合法）按钮置灰但不显示提示', () => {
      render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);

      expect(getSaveButton()).toBeDisabled();
      expect(queryHint()).toBeNull();
    });
  });

  describe('跨零点兜底（启用假计时器）', () => {
    beforeEach(() => {
      setupMocks();
      // 顺序硬约束：先启用假计时器再设时间；反过来会因「日期已被单独固定」抛错
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 10, 29, 23, 59, 59));
    });

    afterEach(async () => {
      // 先跑完剩余计时器（冲掉 toast 的 2500ms 定时器），再复位；包在 act 里避免状态更新告警
      await act(async () => {
        vi.runOnlyPendingTimers();
      });
      vi.useRealTimers();
    });

    it('点击那一刻已跨零点：兜底拦截、按钮置灰，不入库不查重', () => {
      const { container } = render(<ManagePage sentences={[]} onUpdate={vi.fn()} />);
      // 渲染时（23:59:59）默认日期 = 2026-11-30，校验通过，按钮可点
      expect(getDateInput(container).value).toBe('2026-11-30');
      fillCompleteDraft();
      expect(getSaveButton()).toBeEnabled();

      vi.setSystemTime(new Date(2026, 10, 30, 0, 0, 1));
      // 直接点击，不再改任何输入框（改动会触发重渲染，按钮提前置灰，走不到兜底路径）
      fireEvent.click(getSaveButton());

      // 兜底 toast 在 click handler 内同步 setState，fireEvent 之后同步断言，不用 waitFor
      expect(within(screen.getByRole('alert')).getByText('预约日期必须晚于今天')).toBeInTheDocument();
      expect(getSaveButton()).toBeDisabled();
      expect(getHint().textContent).toBe('预约日期必须晚于今天');
      expect(mockAddSentence).not.toHaveBeenCalled();
      expect(mockCheckDuplicate).not.toHaveBeenCalled();
    });
  });
});
