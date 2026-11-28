import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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
  elevenLabsService: {
    getDefaultVoiceId: () => 'voice-el',
    fetchAudioBlob: (...args: unknown[]) => mockFetchAudioBlob(...args),
  },
}));

vi.mock('../services/ttsCloudCacheService', () => ({
  ttsCloudCacheService: {
    checkCloudAudioExists: vi.fn(async () => ({ exists: false })),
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

    render(<ManagePage sentences={[existingSentence]} onUpdate={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText('录入精彩英文句子...'), {
      target: { value: 'Hello World' }
    });
    fireEvent.change(screen.getByPlaceholderText('中文翻译...'), {
      target: { value: '新的翻译' }
    });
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
});
