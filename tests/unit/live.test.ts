import { describe, expect, it } from 'vitest';
import { onFirstLine, onLastLine, segmentAt, segmentsAround, sourceOffsetFor, splitSegments } from '../../src/live-blocks';
import type { Segment } from '../../src/live-blocks';
import { HISTORY_LIMIT, classify, createHistory, currentText, diffRange, interrupt, record, redo, undo } from '../../src/history';

const slices = (text: string, segments: readonly Segment[]): string[] => segments.map(({ from, to }) => text.slice(from, to));

describe('splitSegments', () => {
  it('splits on blank lines and keeps exact offsets', () => {
    const text = '# 标题\n\n第一段\n续行\n\n\n第二段';
    const segments = splitSegments(text);
    expect(slices(text, segments)).toEqual(['# 标题', '第一段\n续行', '第二段']);
    expect(segments[0]).toEqual({ from: 0, to: 4 });
  });
  it('keeps fenced code with blank lines as one block, and an unclosed fence runs to the end', () => {
    const text = '```js\na\n\nb\n```\n\n后文\n\n~~~\nx\n\ny';
    expect(slices(text, splitSegments(text))).toEqual(['```js\na\n\nb\n```', '后文', '~~~\nx\n\ny']);
  });
  it('does not close a fence with a shorter or different marker', () => {
    const text = '````\n```\n\n~~~\n````\n\n后';
    expect(slices(text, splitSegments(text))).toEqual(['````\n```\n\n~~~\n````', '后']);
  });
  it('keeps loose lists and indented continuations together, but ends them at other text', () => {
    const text = '- 一\n\n- 二\n\n  续\n\n段落';
    expect(slices(text, splitSegments(text))).toEqual(['- 一\n\n- 二\n\n  续', '段落']);
    const ordered = '1. a\n\n2) b\n\nc';
    expect(slices(ordered, splitSegments(ordered))).toEqual(['1. a\n\n2) b', 'c']);
  });
  it('keeps indented code across blank lines', () => {
    const text = '    a\n\n    b\n\nc';
    expect(slices(text, splitSegments(text))).toEqual(['    a\n\n    b', 'c']);
  });
  it('handles empty, blank-only and CRLF-free trailing newlines', () => {
    expect(splitSegments('')).toEqual([]);
    expect(splitSegments('\n\n  \n')).toEqual([]);
    expect(slices('a\n', splitSegments('a\n'))).toEqual(['a']);
  });
  it('shifts offsets by base', () => {
    expect(splitSegments('a\n\nb', 10)).toEqual([{ from: 10, to: 11 }, { from: 13, to: 14 }]);
  });
});

describe('segmentsAround', () => {
  it('keeps the active range whole (even with blank lines typed into it) and splits the rest', () => {
    const text = '甲\n\n乙\n\n丙\n\n丁';
    const active = { from: 3, to: 7 }; // "乙\n\n丙" being edited
    expect(slices(text, segmentsAround(text, active))).toEqual(['甲', '乙\n\n丙', '丁']);
    expect(segmentsAround(text, null)).toEqual(splitSegments(text));
  });
  it('covers the source in order without overlaps, so re-joining loses nothing', () => {
    const text = '# h\n\n- a\n- b\n\n```\nx\n\n```\n\n| a |\n| - |\n| 1 |\n';
    const segments = segmentsAround(text, { from: 5, to: 12 });
    for (let index = 1; index < segments.length; index += 1) expect(segments[index]!.from).toBeGreaterThan(segments[index - 1]!.to);
    expect(segments.at(-1)!.to).toBeLessThanOrEqual(text.length);
  });
});

describe('segmentAt', () => {
  const segments = [{ from: 0, to: 3 }, { from: 5, to: 9 }];
  it('finds the containing block, the next one in a gap, else the last', () => {
    expect(segmentAt(segments, 0)).toBe(0);
    expect(segmentAt(segments, 3)).toBe(0);
    expect(segmentAt(segments, 4)).toBe(1);
    expect(segmentAt(segments, 50)).toBe(1);
    expect(segmentAt([], 0)).toBe(-1);
  });
});

describe('sourceOffsetFor', () => {
  it('maps rendered text back past hidden markup', () => {
    expect(sourceOffsetFor('# 标题', '标')).toBe(3);
    expect(sourceOffsetFor('一**粗体**二', '一粗体')).toBe(7);
    expect(sourceOffsetFor('[链接](http://x)', '链')).toBe(2);
    expect(sourceOffsetFor('- [ ] 任务', '任务')).toBe(8);
  });
  it('ignores whitespace and falls back to the end for text not in the source', () => {
    expect(sourceOffsetFor('a\nb', 'a b')).toBe(3);
    expect(sourceOffsetFor('abc', '图片：x')).toBe(3);
    expect(sourceOffsetFor('abc', '')).toBe(0);
  });
});

describe('first / last line', () => {
  it('works on logical lines', () => {
    expect(onFirstLine('ab\ncd', 2)).toBe(true);
    expect(onFirstLine('ab\ncd', 3)).toBe(false);
    expect(onLastLine('ab\ncd', 2)).toBe(false);
    expect(onLastLine('ab\ncd', 3)).toBe(true);
    expect(onFirstLine('', 0) && onLastLine('', 0)).toBe(true);
  });
});

describe('document history', () => {
  it('diffs the changed range', () => {
    expect(diffRange('abc', 'abXc')).toEqual({ from: 2, beforeEnd: 2, afterEnd: 3 });
    expect(diffRange('aaa', 'aa')).toEqual({ from: 2, beforeEnd: 3, afterEnd: 2 });
  });
  it('classifies typing, composition and larger edits', () => {
    expect(classify('ab', 'abc', false)).toBe('typing');
    expect(classify('abc', 'ab', false)).toBe('typing');
    expect(classify('ab', 'ab\n', false)).toBe('other');
    expect(classify('ab', 'abcdef', false)).toBe('other');
    expect(classify('ab', 'ab中', true)).toBe('composing');
  });
  it('merges adjacent typing within the window and splits otherwise', () => {
    const history = createHistory('');
    record(history, 'a', 'typing', 0);
    record(history, 'ab', 'typing', 100);
    record(history, 'abc', 'typing', 5000); // too late: new step
    expect(history.entries).toEqual(['', 'ab', 'abc']);
    expect(undo(history)).toEqual({ text: 'ab', caret: 2 });
    expect(undo(history)).toEqual({ text: '', caret: 0 });
    expect(undo(history)).toBeNull();
    expect(redo(history)?.text).toBe('ab');
  });
  it('keeps one IME composition as one step and starts a new one after interrupt', () => {
    const history = createHistory('x');
    interrupt(history);
    record(history, 'xz', 'composing', 0);
    record(history, 'xzh', 'composing', 10);
    record(history, 'x中', 'composing', 20);
    interrupt(history);
    record(history, 'x中w', 'composing', 30);
    record(history, 'x中文', 'composing', 40);
    expect(history.entries).toEqual(['x', 'x中', 'x中文']);
    expect(undo(history)?.text).toBe('x中');
  });
  it('drops the redo branch on a new edit and ignores no-op records', () => {
    const history = createHistory('a');
    record(history, 'ab', 'other', 0);
    undo(history);
    record(history, 'a', 'other', 1);
    expect(history.entries).toEqual(['a', 'ab']);
    record(history, 'aX', 'other', 2);
    expect(history.entries).toEqual(['a', 'aX']);
    expect(redo(history)).toBeNull();
    expect(currentText(history)).toBe('aX');
  });
  it('caps the number of steps', () => {
    const history = createHistory('');
    for (let index = 0; index < HISTORY_LIMIT + 20; index += 1) record(history, String(index), 'other', index);
    expect(history.entries).toHaveLength(HISTORY_LIMIT);
    expect(currentText(history)).toBe(String(HISTORY_LIMIT + 19));
  });
});
