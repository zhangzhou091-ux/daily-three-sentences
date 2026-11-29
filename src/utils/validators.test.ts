import { describe, it, expect } from 'vitest';
import {
  listManualEntryErrorFields,
  validateManualEntryDraft,
  ManualEntryDraft,
} from './validators';

/**
 * 手动入库草稿校验（纯函数）单测。
 * 全部通过注入 today 固定判定，不使用任何计时器设置（无 vi.useFakeTimers / vi.setSystemTime）。
 */
const TODAY = '2026-06-01';
const TOMORROW = '2026-06-02';

const validDraft = (): ManualEntryDraft => ({
  english: 'Hello world',
  chinese: '你好，世界',
  tags: '标签A,标签B',
  scheduledDate: TOMORROW,
});

describe('validateManualEntryDraft', () => {
  it('四项齐全且日期为明天 → 全部通过，无任何错误键', () => {
    expect(validateManualEntryDraft(validDraft(), { today: TODAY })).toEqual({});
  });

  it('日期为今天 → 被拦，提示必须晚于今天', () => {
    const draft = { ...validDraft(), scheduledDate: TODAY };

    expect(validateManualEntryDraft(draft, { today: TODAY })).toEqual({
      scheduledDate: '预约日期必须晚于今天',
    });
  });

  it('日期为昨天 → 被拦，提示必须晚于今天', () => {
    const draft = { ...validDraft(), scheduledDate: '2026-05-31' };

    expect(validateManualEntryDraft(draft, { today: TODAY })).toEqual({
      scheduledDate: '预约日期必须晚于今天',
    });
  });

  it('日期为空或格式不对 → 归入「请选择预约日期」，不误导成「必须晚于今天」', () => {
    const empty = validateManualEntryDraft({ ...validDraft(), scheduledDate: '' }, { today: TODAY });
    const badFormat = validateManualEntryDraft({ ...validDraft(), scheduledDate: '2026/06/02' }, { today: TODAY });

    expect(empty).toEqual({ scheduledDate: '请选择预约日期' });
    expect(badFormat).toEqual({ scheduledDate: '请选择预约日期' });
  });

  it('标签只输逗号 → 算没填，被拦', () => {
    const draft = { ...validDraft(), tags: ',,,' };

    expect(validateManualEntryDraft(draft, { today: TODAY })).toEqual({
      tags: '请至少填写一个标签',
    });
  });

  it('标签只输空格 → 算没填，被拦；多项同缺时按固定顺序列出字段', () => {
    const draft = { ...validDraft(), tags: '   ' };

    expect(validateManualEntryDraft(draft, { today: TODAY })).toEqual({
      tags: '请至少填写一个标签',
    });

    const allMissing = validateManualEntryDraft(
      { english: '  ', chinese: '', tags: '', scheduledDate: '' },
      { today: TODAY },
    );
    expect(allMissing).toEqual({
      english: '请填写英文句子',
      chinese: '请填写中文翻译',
      tags: '请至少填写一个标签',
      scheduledDate: '请选择预约日期',
    });
    expect(listManualEntryErrorFields(allMissing)).toEqual(['english', 'chinese', 'tags', 'scheduledDate']);
  });
});
