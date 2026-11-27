/**
 * 'pending' 占位符守卫（同步合并层）。
 *
 * preserveCloudAudioPaths 在合并回推时保留云端的真实路径。'pending' 是本地占位符，
 * 必须与空值同等对待，否则生成后的占位符赶上同步时会把云端真实路径覆盖掉。
 */
import { describe, it, expect } from 'vitest';
import { supabaseService, type CloudSentenceData } from './supabaseService';

const guard = supabaseService as unknown as {
  preserveCloudAudioPaths: (a: CloudSentenceData, b?: CloudSentenceData) => CloudSentenceData;
};
const REAL_EL = 'elevenlabs/v2/real.wav';
const REAL_MM = 'minimax/real.mp3';

const row = (el?: string | null, mm?: string | null): CloudSentenceData => ({ tts_audio_path_el: el, tts_audio_path_mm: mm }) as CloudSentenceData;

describe('pending 占位符 › 同步合并保留云端真实路径', () => {
  it('本地为 pending、云端有真实路径 → 保留云端路径', () => {
    expect(guard.preserveCloudAudioPaths(row('pending'), row(REAL_EL)).tts_audio_path_el).toBe(REAL_EL);
  });

  it('本地为空、云端有真实路径 → 保留云端路径（原行为不变）', () => {
    expect(guard.preserveCloudAudioPaths(row(null), row(REAL_EL)).tts_audio_path_el).toBe(REAL_EL);
  });

  it('本地有真实路径 → 保留本地路径', () => {
    expect(guard.preserveCloudAudioPaths(row('elevenlabs/v2/local.wav'), row(REAL_EL)).tts_audio_path_el).toBe('elevenlabs/v2/local.wav');
  });

  it('两边都是占位符或空 → 原样返回', () => {
    expect(guard.preserveCloudAudioPaths(row('pending', null), row('pending', null))).toEqual(row('pending', null));
  });

  it('两列各自独立判断', () => {
    const result = guard.preserveCloudAudioPaths(row('elevenlabs/v2/local.wav', 'pending'), row(REAL_EL, REAL_MM));
    expect(result.tts_audio_path_el).toBe('elevenlabs/v2/local.wav');
    expect(result.tts_audio_path_mm).toBe(REAL_MM);
  });

  it('云端无记录 → 原样返回', () => {
    expect(guard.preserveCloudAudioPaths(row('pending'), undefined)).toEqual(row('pending'));
  });
});
