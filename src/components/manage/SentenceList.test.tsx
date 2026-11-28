/**
 * 管理页「生成中」状态：按句子记录、跟随请求本身。
 *
 * 修复前：generatingAudioId 是单个值，句 A 生成中时点句 B 会把 A 的状态覆盖掉；
 * 另有固定 30 秒定时器到点清空——请求没结束，「生成中」就先没了。
 * 修复后：按句子记录（多句可同时生成），请求结束时才清，并用 ref 做同步去重。
 */
import React from 'react';
import type { ComponentType, CSSProperties } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sentence } from '../../types';

vi.mock('react-window', async () => {
  const ReactActual = await import('react');
  type RowProps = { index: number; style?: CSSProperties } & Record<string, unknown>;
  type ListProps = {
    rowComponent: ComponentType<RowProps>;
    rowCount: number;
    rowHeight?: (index: number, props: RowProps) => number;
    rowProps?: RowProps;
  };
  // 列表高度写的是 calc(100dvh - 280px)，测试环境里算出来是 0，一行都不渲染。
  // 这里换成按 rowCount 循环渲染的普通组件，每行传 { index, style, ...rowProps }
  const List = ({ rowComponent: Row, rowCount, rowHeight, rowProps }: ListProps) =>
    ReactActual.createElement(
      'div',
      { 'data-testid': 'list' },
      Array.from({ length: rowCount }, (_, index) =>
        ReactActual.createElement(Row, {
          key: index,
          index,
          style: { height: rowHeight ? rowHeight(index, rowProps ?? ({} as RowProps)) : 0 },
          ...(rowProps ?? {}),
        })
      )
    );
  return { List };
});

import { SentenceList } from './SentenceList';

const makeSentence = (id: string, english: string): Sentence =>
  ({ id, english, chinese: '译文', tags: [], intervalIndex: 0 }) as unknown as Sentence;

const SENTENCES = [makeSentence('s1', 'Hello world'), makeSentence('s2', 'Goodbye world')];
const noop = () => {};

const deferred = <T,>() => {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** 某一句所在的那张卡片 */
const rowOf = (english: string): HTMLElement => screen.getByText(english).closest('.apple-card') as HTMLElement;

/** 打开某句的引擎选择弹窗，返回弹窗里要点的那个按钮 */
const openPopup = (english: string, engineLabel: 'ElevenLabs' | 'MiniMax') => {
  fireEvent.click(within(rowOf(english)).getByTitle('生成语音'));
  return within(rowOf(english)).getByText(`🎙️ ${engineLabel}`);
};

const renderList = (onGenerateAudio: (s: Sentence, engine: 'elevenlabs' | 'minimax') => void | Promise<void>) =>
  render(<SentenceList sentences={SENTENCES} onDeleteAudio={noop} onGenerateAudio={onGenerateAudio} />);

describe('SentenceList：「生成中」跟随请求', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('请求未结束时推进 31 秒：仍显示「生成中」（不再被 30 秒定时器清掉）', async () => {
    const d = deferred<void>();
    renderList(() => d.promise);

    const btn = openPopup('Hello world', 'ElevenLabs');
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(screen.getByText(/ElevenLabs 生成中/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(31000);
    });
    expect(screen.getByText(/ElevenLabs 生成中/)).toBeInTheDocument();

    // 请求真正结束后才清
    await act(async () => {
      d.resolve();
    });
    expect(screen.queryByText(/生成中/)).toBeNull();
  });

  it('请求结束：「生成中」消失', async () => {
    let finish: () => void = noop;
    renderList(() => new Promise<void>(resolve => {
      finish = resolve;
    }));

    const btn = openPopup('Hello world', 'MiniMax');
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(screen.getByText(/MiniMax 生成中/)).toBeInTheDocument();

    await act(async () => {
      finish();
    });
    expect(screen.queryByText(/生成中/)).toBeNull();
    // 「生成语音」按钮回来了
    expect(screen.getAllByTitle('生成语音')).toHaveLength(2);
  });

  it('两句同时生成：两句都显示「生成中」，一句结束不影响另一句', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const onGenerateAudio = vi
      .fn<(s: Sentence, engine: 'elevenlabs' | 'minimax') => Promise<void>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    renderList(onGenerateAudio);

    const btnA = openPopup('Hello world', 'ElevenLabs');
    await act(async () => {
      fireEvent.click(btnA);
    });
    const btnB = openPopup('Goodbye world', 'MiniMax');
    await act(async () => {
      fireEvent.click(btnB);
    });

    // 修复前：第二个值覆盖第一个，只剩 MiniMax 这一句
    expect(screen.getByText(/ElevenLabs 生成中/)).toBeInTheDocument();
    expect(screen.getByText(/MiniMax 生成中/)).toBeInTheDocument();

    await act(async () => {
      first.resolve();
    });
    expect(screen.queryByText(/ElevenLabs 生成中/)).toBeNull();
    expect(screen.getByText(/MiniMax 生成中/)).toBeInTheDocument();

    await act(async () => {
      second.resolve();
    });
    expect(screen.queryByText(/生成中/)).toBeNull();
  });

  it('同一瞬间连点两次：处理函数只被调 1 次', async () => {
    const d = deferred<void>();
    const onGenerateAudio = vi.fn(() => d.promise);
    renderList(onGenerateAudio);

    const btn = openPopup('Hello world', 'ElevenLabs');
    // 同一个 tick 里对同一个按钮连续调两次原生 click()：
    // 弹窗要等状态更新 flush 才会卸载，第二次点击仍会进到处理函数，去重才真正被考到
    await act(async () => {
      btn.click();
      btn.click();
    });

    expect(onGenerateAudio).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/ElevenLabs 生成中/)).toBeInTheDocument();

    await act(async () => {
      d.resolve();
    });
    expect(screen.queryByText(/生成中/)).toBeNull();
  });

  it('处理函数抛错：「生成中」消失，不产生没人接的 rejection，之后可以再次生成', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const onGenerateAudio = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
      renderList(onGenerateAudio);

      const btn = openPopup('Hello world', 'ElevenLabs');
      await act(async () => {
        fireEvent.click(btn);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.queryByText(/生成中/)).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith('[SentenceList] 生成语音异常:', 'boom');

      // 上一次的请求已清掉，这一句可以再次生成
      const again = openPopup('Hello world', 'MiniMax');
      await act(async () => {
        fireEvent.click(again);
      });
      expect(onGenerateAudio).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(/生成中/)).toBeNull();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(onUnhandled).not.toHaveBeenCalled();
  });
});
