import { describe, expect, it } from 'vitest';
import {
  MAX_MATCHES, activeHeading, findAll, headingEdit, linkEdit, outlineOf, replaceAllEdit, toggleWrap,
} from '../../src/editing';
import type { Edit } from '../../src/editing';

const apply = (text: string, edit: Edit): string => text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
const selected = (text: string, edit: Edit): string => apply(text, edit).slice(edit.selStart, edit.selEnd);

describe('outlineOf', () => {
  it('collects ATX and setext headings with their offsets', () => {
    const source = '# 标题一\n正文\n\n## **加粗** 二 ##\n\n副标题\n---\n\n大标题\n===\n';
    expect(outlineOf(source)).toEqual([
      { level: 1, text: '标题一', offset: 0 },
      { level: 2, text: '加粗 二', offset: source.indexOf('## ') },
      { level: 2, text: '副标题', offset: source.indexOf('副标题') },
      { level: 1, text: '大标题', offset: source.indexOf('大标题') },
    ]);
  });

  it('skips fenced code, lists, quotes and thematic breaks', () => {
    const source = '```\n# 不是标题\n```\n- 列表\n---\n> 引用\n---\n\n---\n~~~md\n## 也不是\n~~~\n### 是\n';
    expect(outlineOf(source).map((item) => item.text)).toEqual(['是']);
  });

  it('handles CRLF and empty headings', () => {
    expect(outlineOf('# 一\r\n#\r\n## 二\r\n')).toEqual([
      { level: 1, text: '一', offset: 0 },
      { level: 1, text: '', offset: 5 },
      { level: 2, text: '二', offset: 8 },
    ]);
  });

  it('activeHeading picks the last heading at or before the caret', () => {
    const items = outlineOf('前言\n# A\n文字\n## B\n');
    expect(activeHeading(items, 0)).toBe(-1);
    expect(activeHeading(items, 3)).toBe(0);
    expect(activeHeading(items, 100)).toBe(1);
  });
});

describe('find and replace', () => {
  it('finds literal matches, respecting case only when asked', () => {
    expect(findAll('aA.a', 'a', false)).toEqual([0, 1, 3]);
    expect(findAll('aA.a', 'a', true)).toEqual([0, 3]);
    expect(findAll('a.b(c)', '(c)', true)).toEqual([3]);
    expect(findAll('中文中文', '中', false)).toEqual([0, 2]);
    expect(findAll('abc', '', false)).toEqual([]);
  });

  it('caps the number of matches', () => {
    expect(findAll('x'.repeat(MAX_MATCHES + 5), 'x', true)).toHaveLength(MAX_MATCHES);
  });

  it('replaces all matches as a single edit', () => {
    const text = '猫和猫，还有猫';
    const edit = replaceAllEdit(text, '猫', '狗', true)!;
    expect(apply(text, edit)).toBe('狗和狗，还有狗');
    expect(edit.from).toBe(0);
    expect(replaceAllEdit(text, '鱼', '狗', true)).toBeNull();
    expect(apply('$1 a $1', replaceAllEdit('$1 a $1', '$1', '$&', true)!)).toBe('$& a $&');
  });
});

describe('formatting commands', () => {
  it('wraps the selection and unwraps on a second toggle', () => {
    const text = '你好世界';
    const wrapped = toggleWrap(text, 0, 2, '**', '粗体');
    const once = apply(text, wrapped);
    expect(once).toBe('**你好**世界');
    expect(selected(text, wrapped)).toBe('你好');
    const unwrapped = toggleWrap(once, wrapped.selStart, wrapped.selEnd, '**', '粗体');
    expect(apply(once, unwrapped)).toBe(text);
    expect(apply('**你好**', toggleWrap('**你好**', 0, 6, '**', '粗体'))).toBe('你好');
  });

  it('inserts and selects a placeholder when nothing is selected', () => {
    const edit = toggleWrap('ab', 1, 1, '`', '代码');
    expect(apply('ab', edit)).toBe('a`代码`b');
    expect(selected('ab', edit)).toBe('代码');
  });

  it('creates links, selecting the URL or the label for typing', () => {
    const withLabel = linkEdit('看这里', 0, 3);
    expect(apply('看这里', withLabel)).toBe('[看这里](https://)');
    expect(selected('看这里', withLabel)).toBe('https://');
    const empty = linkEdit('', 0, 0);
    expect(selected('', empty)).toBe('链接文字');
  });

  it('sets, changes and toggles off heading levels on the caret line', () => {
    const text = '第一行\n标题\n第三行';
    const h2 = headingEdit(text, 5, 5, 2);
    const once = apply(text, h2);
    expect(once).toBe('第一行\n## 标题\n第三行');
    expect(h2.selStart).toBe(8);
    const h3 = apply(once, headingEdit(once, 8, 8, 3));
    expect(h3).toBe('第一行\n### 标题\n第三行');
    expect(apply(h3, headingEdit(h3, 9, 9, 3))).toBe(text);
    expect(apply(h3, headingEdit(h3, 9, 9, 0))).toBe(text);
  });
});
