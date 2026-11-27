/**
 * 'pending' 占位符守卫（存储层）。
 *
 * 场景：管理页生成成功后会写 'pending' 占位符，而上传完成时 ttsCloudCacheService 会回写真实路径。
 * 两个写入赛跑时，占位符不得覆盖真实路径——否则文件在桶里却无人登记，其他设备会重新生成。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Sentence } from '../types';

const store = new Map<string, Sentence>();
const syncedRows: Sentence[][] = [];

vi.mock('./dbService', () => ({
  dbService: {
    getAll: async () => [...store.values()],
    findByEnglish: async (text: string) => [...store.values()].find(s => s.english === text) ?? null,
    put: async (s: Sentence) => { store.set(s.id, s); },
  },
}));

vi.mock('./supabaseService', () => ({
  supabaseService: {
    isReady: true,
    userName: 'tester',
    client: {
      storage: {
        from: () => ({
          list: async () => ({ data: [], error: null }),
          upload: async () => ({ error: null }),
        }),
      },
      from: () => ({
        update: () => ({ eq: () => ({ ilike: async () => ({ error: null, count: 1 }) }) }),
      }),
    },
    syncSentences: async (rows: Sentence[]) => {
      syncedRows.push(rows);
      return { sentences: rows, message: 'ok' };
    },
  },
}));

import { ttsCloudCacheService } from './ttsCloudCacheService';
import { storageSentenceService } from './storage/storageSentenceService';

const makeSentence = (): Sentence => ({
  id: 's1',
  english: 'Placeholder race sentence',
  chinese: '占位符竞态',
  tags: [],
  updatedAt: 1000,
} as unknown as Sentence);

describe('pending 占位符 › 不覆盖真实路径', () => {
  beforeEach(() => {
    store.clear();
    syncedRows.length = 0;
    store.set('s1', makeSentence());
  });

  it('上传先完成并回写真实路径 → 占位符不写入、不同步，真实路径保留', async () => {
    const uploaded = await ttsCloudCacheService.put('Placeholder race sentence', 'voice-1', 'elevenlabs', new Blob(['x']), 'model-1');
    expect(uploaded).toBe(true);
    const realPath = store.get('s1')?.ttsAudioPathEl;
    expect(realPath).toMatch(/^elevenlabs\//);
    syncedRows.length = 0;

    const result = await storageSentenceService.markSentenceAudioPending('s1', 'ttsAudioPathEl');

    expect(store.get('s1')?.ttsAudioPathEl).toBe(realPath);
    expect(result?.ttsAudioPathEl).toBe(realPath);
    expect(syncedRows).toHaveLength(0);
  });

  it('字段为空 → 写入占位符并同步（原行为不变）', async () => {
    const result = await storageSentenceService.markSentenceAudioPending('s1', 'ttsAudioPathEl');

    expect(result?.ttsAudioPathEl).toBe('pending');
    expect(store.get('s1')?.ttsAudioPathEl).toBe('pending');
    expect(syncedRows).toHaveLength(1);
    expect(syncedRows[0][0].ttsAudioPathEl).toBe('pending');
  });

  it('已是占位符 → 不重复写入、不重复同步', async () => {
    await storageSentenceService.markSentenceAudioPending('s1', 'ttsAudioPathEl');
    syncedRows.length = 0;

    await storageSentenceService.markSentenceAudioPending('s1', 'ttsAudioPathEl');

    expect(syncedRows).toHaveLength(0);
  });

  it('只检查目标字段：另一引擎有真实路径时，本引擎字段为空仍写占位符', async () => {
    store.set('s1', { ...makeSentence(), ttsAudioPathMm: 'minimax/real.mp3' } as Sentence);

    await storageSentenceService.markSentenceAudioPending('s1', 'ttsAudioPathEl');

    expect(store.get('s1')?.ttsAudioPathEl).toBe('pending');
    expect(store.get('s1')?.ttsAudioPathMm).toBe('minimax/real.mp3');
  });

  it('句子不存在 → 返回 null，不写入', async () => {
    expect(await storageSentenceService.markSentenceAudioPending('missing', 'ttsAudioPathEl')).toBeNull();
    expect(syncedRows).toHaveLength(0);
  });
});
