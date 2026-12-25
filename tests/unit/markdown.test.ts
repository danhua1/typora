import { describe, expect, it } from 'vitest';
import { classifyUrl, headingIds, parseInline, parseMarkdown, plainText, slugify, splitTableRow } from '../../src/markdown';
import type { Block, Inline } from '../../src/markdown';

const only = <T>(list: readonly T[]): T => {
  expect(list).toHaveLength(1);
  return list[0]!;
};

/** Collects every inline node in a tree, so security checks see nested content too. */
function inlines(blocks: readonly Block[]): Inline[] {
  const out: Inline[] = [];
  const walkInline = (nodes: readonly Inline[]) => {
    for (const node of nodes) {
      out.push(node);
      if ('children' in node) walkInline(node.children);
    }
  };
  const walk = (list: readonly Block[]) => {
    for (const block of list) {
      if (block.type === 'heading' || block.type === 'paragraph') walkInline(block.children);
      else if (block.type === 'quote') walk(block.children);
      else if (block.type === 'list') block.items.forEach((item) => walk(item.children));
      else if (block.type === 'table') [block.head, ...block.rows].flat().forEach(walkInline);
    }
  };
  walk(blocks);
  return out;
}

describe('classifyUrl', () => {
  it('allows only http(s)/mailto to leave the document', () => {
    expect(classifyUrl('https://example.com').kind).toBe('external');
    expect(classifyUrl('HTTP://example.com').kind).toBe('external');
    expect(classifyUrl('mailto:a@b.c').kind).toBe('external');
    expect(classifyUrl('#标题').kind).toBe('anchor');
    expect(classifyUrl('notes/a.md').kind).toBe('local');
    expect(classifyUrl('../a.md').kind).toBe('local');
  });

  it('blocks script-capable and network schemes, including obfuscated ones', () => {
    for (const href of [
      'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', ' javascript:alert(1)',
      'java\u0000script:alert(1)', 'vbscript:x', 'data:text/html,<script>', 'file:///etc/passwd',
      'moye://editor/index.html', '//evil.example/x', '\\\\server\\share', '/\\evil.example',
    ]) {
      expect(classifyUrl(href).kind, href).toBe('blocked');
    }
  });
});

describe('blocks', () => {
  it('parses headings, paragraphs, rules and fenced code', () => {
    const blocks = parseMarkdown('# 一级\n\n## 二级 ##\n\n正文第一行\n第二行\n\n---\n\n```ts\nconst a = 1;\n```\n');
    expect(blocks.map((block) => block.type)).toEqual(['heading', 'heading', 'paragraph', 'hr', 'code']);
    expect(blocks[0]).toMatchObject({ type: 'heading', level: 1 });
    expect(plainText((blocks[1] as Extract<Block, { type: 'heading' }>).children)).toBe('二级');
    expect(blocks[4]).toEqual({ type: 'code', lang: 'ts', value: 'const a = 1;' });
  });

  it('parses setext headings and does not treat #hashtags as headings', () => {
    const blocks = parseMarkdown('标题\n===\n\n#标签\n');
    expect(blocks[0]).toMatchObject({ type: 'heading', level: 1 });
    expect(blocks[1]).toMatchObject({ type: 'paragraph' });
  });

  it('keeps code block content literal and handles CRLF', () => {
    const blocks = parseMarkdown('```\r\n<script>alert(1)</script>\r\n**不加粗**\r\n```\r\n');
    expect(only(blocks)).toEqual({ type: 'code', lang: '', value: '<script>alert(1)</script>\n**不加粗**' });
  });

  it('closes an unterminated fence at the end of the document', () => {
    expect(only(parseMarkdown('```\n未闭合\n'))).toMatchObject({ type: 'code', value: '未闭合' });
  });

  it('parses nested quotes', () => {
    const quote = only(parseMarkdown('> 外层\n> > 内层\n'));
    expect(quote.type).toBe('quote');
    const inner = (quote as Extract<Block, { type: 'quote' }>).children;
    expect(inner.some((block) => block.type === 'quote')).toBe(true);
  });

  it('parses ordered, unordered, nested and task lists', () => {
    const list = only(parseMarkdown('- [x] 完成\n- [ ] 待办\n  - 子项\n')) as Extract<Block, { type: 'list' }>;
    expect(list).toMatchObject({ type: 'list', ordered: false, loose: false });
    expect(list.items.map((item) => item.task)).toEqual([true, false]);
    expect(list.items[1]!.children.some((block) => block.type === 'list')).toBe(true);

    const ordered = only(parseMarkdown('3. 三\n4. 四\n')) as Extract<Block, { type: 'list' }>;
    expect(ordered).toMatchObject({ ordered: true, start: 3 });
    expect(ordered.items).toHaveLength(2);
  });

  it('parses GFM tables with alignment and escaped pipes', () => {
    const table = only(parseMarkdown('| 名称 | 数量 | 备注 |\n| :--- | ---: | :-: |\n| 甲 | 1 | a\\|b |\n')) as
      Extract<Block, { type: 'table' }>;
    expect(table.type).toBe('table');
    expect(table.align).toEqual(['left', 'right', 'center']);
    expect(table.head.map(plainText)).toEqual(['名称', '数量', '备注']);
    expect(table.rows.map((row) => row.map(plainText))).toEqual([['甲', '1', 'a|b']]);
    expect(splitTableRow('| a | b |')).toEqual(['a', 'b']);
  });

  it('returns no blocks for an empty or blank document', () => {
    expect(parseMarkdown('')).toEqual([]);
    expect(parseMarkdown('\n  \n\t\n')).toEqual([]);
  });
});

describe('inlines', () => {
  it('parses emphasis, strike-through, code spans and hard breaks', () => {
    expect(parseInline('**粗** *斜* ~~删~~ `代码`')).toEqual([
      { type: 'strong', children: [{ type: 'text', value: '粗' }] },
      { type: 'text', value: ' ' },
      { type: 'em', children: [{ type: 'text', value: '斜' }] },
      { type: 'text', value: ' ' },
      { type: 'del', children: [{ type: 'text', value: '删' }] },
      { type: 'text', value: ' ' },
      { type: 'code', value: '代码' },
    ]);
    expect(parseInline('甲  \n乙').some((node) => node.type === 'br')).toBe(true);
  });

  it('keeps snake_case, escapes and unmatched markers literal', () => {
    expect(plainText(parseInline('snake_case_name'))).toBe('snake_case_name');
    expect(parseInline('snake_case_name').some((node) => node.type === 'em')).toBe(false);
    expect(plainText(parseInline('\\*不是强调\\*'))).toBe('*不是强调*');
    expect(plainText(parseInline('**未闭合'))).toBe('**未闭合');
  });

  it('parses links, titles, autolinks and images, classifying every target', () => {
    const [link] = parseInline('[官网](https://example.com "标题")');
    expect(link).toMatchObject({ type: 'link', kind: 'external', href: 'https://example.com', title: '标题' });
    expect(parseInline('<https://a.example>')[0]).toMatchObject({ type: 'link', kind: 'external' });
    expect(parseInline('见 https://b.example/x 。').some((node) => node.type === 'link')).toBe(true);
    expect(parseInline('![图](img/a.png)')[0]).toMatchObject({ type: 'image', kind: 'local', alt: '图' });
    expect(parseInline('[x](javascript:alert(1))')[0]).toMatchObject({ type: 'link', kind: 'blocked' });
    expect(parseInline('![x](https://tracker.example/p.gif)')[0]).toMatchObject({ type: 'image', kind: 'external' });
  });

  it('never produces links inside link text', () => {
    const [link] = parseInline('[外 [内](https://b) 层](https://a)');
    const nested = link && 'children' in link ? link.children.filter((node) => node.type === 'link') : [];
    expect(nested).toEqual([]);
  });
});

describe('security: raw HTML is never interpreted', () => {
  it('keeps HTML tags and entities as literal text', () => {
    const source = '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n&lt;b&gt; <b>粗</b>\n';
    const blocks = parseMarkdown(source);
    const text = inlines(blocks).filter((node) => node.type === 'text').map((node) => (node as { value: string }).value).join('');
    expect(text).toContain('<script>alert(1)</script>');
    expect(text).toContain('<img src=x onerror=alert(1)>');
    expect(text).toContain('&lt;b&gt;');
    expect(text).toContain('<b>粗</b>');
    // The only node types are the safe data types the renderer knows.
    for (const node of inlines(blocks)) expect(['text', 'code', 'strong', 'em', 'del', 'link', 'image', 'br']).toContain(node.type);
  });

  it('blocks every dangerous link in a hostile document', () => {
    const source = [
      '[a](javascript:alert(1))', '[b](<javascript:alert(1)>)', '[c](JAVASCRIPT:alert(1))',
      '[d](data:text/html;base64,PHNjcmlwdD4=)', '[e](vbscript:msgbox)', '<javascript:alert(1)>',
      '[f](file:///etc/passwd)', '![g](//evil.example/p.png)',
    ].join('\n\n');
    for (const node of inlines(parseMarkdown(source))) {
      if (node.type === 'link' || node.type === 'image') expect(node.kind, JSON.stringify(node)).not.toBe('external');
      if (node.type === 'link' && /script|data:|file:/iu.test(node.href)) expect(node.kind).toBe('blocked');
    }
  });

  it('stays fast and bounded on pathological input', () => {
    const cases = [
      '*'.repeat(50_000), '['.repeat(50_000), '`'.repeat(30_000), '> '.repeat(5_000) + '深',
      '- '.repeat(5_000) + '深', '**a '.repeat(20_000), '[a]('.repeat(20_000), '_a '.repeat(30_000),
      '|'.repeat(20_000) + '\n|---|\n', `${'a'.repeat(200_000)}\n`.repeat(5),
    ];
    for (const source of cases) {
      const started = performance.now();
      expect(() => parseMarkdown(source)).not.toThrow();
      expect(performance.now() - started, source.slice(0, 20)).toBeLessThan(1500);
    }
  });

  it('does not alter the source text it was given', () => {
    const source = '# 原文\r\n\r\n保持 **不变**\r\n';
    const copy = source.slice();
    parseMarkdown(source);
    expect(source).toBe(copy);
  });
});

describe('heading ids', () => {
  it('builds unique, readable ids for Chinese and duplicate headings', () => {
    const blocks = parseMarkdown('# 第一章：开始\n\n## 第一章：开始\n\n## Hello World!\n');
    // Like GitHub, ASCII punctuation is dropped and full-width punctuation is kept.
    expect([...headingIds(blocks).values()]).toEqual(['第一章：开始', '第一章：开始-1', 'hello-world']);
    expect(slugify('  A  b ')).toBe('a-b');
  });
});
