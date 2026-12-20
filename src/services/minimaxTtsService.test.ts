/**
 * MiniMax 本地缓存的模糊层匹配（F-2：textHash 指纹 + 存量兼容）。
 *
 * 背景：模糊层原先只按 textPreview（text.trim().slice(0, 80)）等值比较，
 * 共享前 80 字符的长句会互相串音 / 误删；且大小写敏感。
 * 现在改成「textHash 命中 ∪ 旧 textPreview 兼容」双条件。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

interface Row {
  key: string;
  textPreview: string;
  textHash?: string;
  [k: string]: unknown;
}

/**
 * 极简 IndexedDB 替身：只实现本服务用到的那几个 API。
 * 服务在模块级缓存 dbInstance（getCacheDB），所以替身与 store 必须跨用例复用，只在用例间清空数据。
 */
const store = new Map<string, Row>();

const makeRequest = (result: () => unknown) => {
  const req: { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
    result: undefined,
    onsuccess: null,
    onerror: null,
  };
  queueMicrotask(() => {
    req.result = result();
    req.onsuccess?.();
  });
  return req;
};

const objectStore = {
  get: (key: string) => makeRequest(() => store.get(key)),
  getAll: () => makeRequest(() => [...store.values()]),
  put: (record: Row) => {
    store.set(record.key, record);
    return makeRequest(() => record.key);
  },
  delete: (key: string) => {
    store.delete(key);
    return makeRequest(() => undefined);
  },
  clear: () => {
    store.clear();
    return makeRequest(() => undefined);
  },
  index: () => ({ getAll: () => makeRequest(() => [...store.values()]) }),
  createIndex: () => undefined,
};

const db = {
  objectStoreNames: { contains: () => true },
  createObjectStore: () => objectStore,
  transaction: () => ({ objectStore: () => objectStore }),
  close: () => undefined,
  onversionchange: null as unknown,
  onerror: null as unknown,
};

vi.stubGlobal('indexedDB', {
  open: () => {
    const request = {
      result: db,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onupgradeneeded: null as unknown,
      onblocked: null as unknown,
    };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  },
});

vi.mock('./ttsCloudCacheService', () => ({
  ttsCloudCacheService: {
    checkCloudAudioExists: vi.fn(async () => ({ exists: false })),
    put: vi.fn(async () => true),
  },
}));

import { minimaxTtsService } from './minimaxTtsService';

const AUDIO = new ArrayBuffer(8);
const row = (overrides: Partial<Row> & { key: string }): Row => ({
  audioData: AUDIO,
  audioType: 'audio/mpeg',
  textPreview: '',
  voice: 'voice-mm',
  createdAt: 1,
  size: 8,
  hitCount: 0,
  lastHitAt: 1,
  ...overrides,
});

const putAudio = (text: string) => minimaxTtsService.setCachedAudio(text, 'voice-mm', new Blob([AUDIO]));

beforeEach(() => {
  store.clear();
});

describe('minimaxTtsService › 模糊层 textHash 匹配', () => {
  it('put 写入的记录同时带 textHash 与 textPreview', async () => {
    expect(await putAudio('Hello world')).toBe(true);

    const record = [...store.values()][0];
    expect(typeof record.textHash).toBe('string');
    expect(record.textPreview).toBe('Hello world');
  });

  it('textHash 命中：大小写不同也能按指纹找到同一条', async () => {
    await putAudio('Hello World');

    expect(await minimaxTtsService.findByText('  hello world  ')).not.toBeNull();
  });

  it('textHash 命中：共享前 80 字符的长句不再串音', async () => {
    const shared = 'A'.repeat(80);
    await putAudio(`${shared} tail-one`);

    expect(await minimaxTtsService.findByText(`${shared} tail-two`)).toBeNull();
    expect(await minimaxTtsService.findByText(`${shared} tail-one`)).not.toBeNull();
  });

  it('存量记录（没有 textHash）仍按 textPreview 兼容命中', async () => {
    store.set('legacy', row({ key: 'legacy', textPreview: 'Legacy sentence without fingerprint' }));

    expect(await minimaxTtsService.findByText('Legacy sentence without fingerprint')).not.toBeNull();
    expect(await minimaxTtsService.findByText('Another sentence')).toBeNull();
  });

  it('deleteCacheByText：共享前 80 字符的新记录只删指纹相同的那一条', async () => {
    const shared = 'B'.repeat(80);
    await putAudio(`${shared} tail-one`);
    await putAudio(`${shared} tail-two`);
    expect(store.size).toBe(2);

    expect(await minimaxTtsService.deleteCacheByText(`${shared} tail-one`)).toBe(1);
    expect(store.size).toBe(1);
    expect(await minimaxTtsService.findByText(`${shared} tail-two`)).not.toBeNull();
  });

  it('deleteCacheByText：存量记录（无 textHash）仍按 textPreview 删除', async () => {
    store.set('legacy', row({ key: 'legacy', textPreview: 'Legacy sentence to delete' }));

    expect(await minimaxTtsService.deleteCacheByText('Legacy sentence to delete')).toBe(1);
    expect(store.size).toBe(0);
  });
});
