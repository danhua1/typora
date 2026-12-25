// Pure writing helpers: outline, find/replace and Markdown formatting commands.
// They only compute text edits; the editor applies them through the browser's
// editing commands so the native undo/redo history stays intact.
import { parseInline, plainText } from './markdown';

export interface OutlineItem {
  level: number;
  text: string;
  /** Character offset of the heading line in the source. */
  offset: number;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/u;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/u;

/** Top-level headings of a document (ATX and setext), skipping fenced code. */
export function outlineOf(source: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  const lines = source.split('\n');
  let offset = 0;
  let fence: string | null = null;
  // Start offset and text of the paragraph line that a setext underline may promote.
  let paragraph: { offset: number; text: string } | null = null;
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const lineOffset = offset;
    offset += raw.length + 1;
    const fenceMatch = FENCE.exec(line);
    if (fence !== null) {
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length &&
        line.trim() === fenceMatch[1]) fence = null;
      continue;
    }
    if (fenceMatch) { fence = fenceMatch[1]!; paragraph = null; continue; }
    const atx = ATX.exec(line);
    if (atx) {
      const content = (atx[2] ?? '').replace(/[ \t]+#+$/u, '').replace(/^#+$/u, '');
      items.push({ level: atx[1]!.length, text: plainText(parseInline(content.trim())), offset: lineOffset });
      paragraph = null;
      continue;
    }
    const setext = SETEXT.exec(line);
    if (setext && paragraph) {
      items.push({ level: setext[1]![0] === '=' ? 1 : 2, text: plainText(parseInline(paragraph.text)), offset: paragraph.offset });
      paragraph = null;
      continue;
    }
    const trimmed = line.trim();
    // Only plain paragraph lines can become setext headings (not lists, quotes, tables or indented code).
    if (trimmed === '' || /^ {4}|^\t/u.test(line) || /^(?:[>|]|[-+*][ \t]|\d{1,9}[.)][ \t])/u.test(trimmed)) {
      paragraph = null;
    } else if (paragraph === null) {
      paragraph = { offset: lineOffset, text: trimmed };
    } else {
      paragraph = { offset: paragraph.offset, text: `${paragraph.text} ${trimmed}` };
    }
  }
  return items;
}

/** The outline entry the caret is in (the last heading at or before it), or -1. */
export function activeHeading(items: readonly OutlineItem[], caret: number): number {
  let active = -1;
  items.forEach((item, index) => { if (item.offset <= caret) active = index; });
  return active;
}

export const MAX_MATCHES = 10_000;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** Start offsets of every literal match, case-sensitive or not, capped at MAX_MATCHES. */
export function findAll(text: string, query: string, caseSensitive: boolean): number[] {
  if (!query) return [];
  const pattern = new RegExp(escapeRegExp(query), caseSensitive ? 'gu' : 'giu');
  const starts: number[] = [];
  for (const match of text.matchAll(pattern)) {
    starts.push(match.index);
    if (starts.length >= MAX_MATCHES) break;
  }
  return starts;
}

/** A text edit: replace `from..to` with `insert`, then select `selStart..selEnd`. */
export interface Edit {
  from: number;
  to: number;
  insert: string;
  selStart: number;
  selEnd: number;
}

/**
 * Replaces every match with `replacement` as one edit spanning first to last match,
 * so the whole change is a single undo step.
 */
export function replaceAllEdit(text: string, query: string, replacement: string, caseSensitive: boolean): Edit | null {
  const starts = findAll(text, query, caseSensitive);
  if (starts.length === 0) return null;
  const from = starts[0]!;
  const to = starts[starts.length - 1]! + query.length;
  let insert = '';
  let cursor = from;
  for (const start of starts) {
    insert += text.slice(cursor, start) + replacement;
    cursor = start + query.length;
  }
  return { from, to, insert, selStart: from + insert.length, selEnd: from + insert.length };
}

/** Toggles an inline marker (`**`, `*`, `~~`, `` ` ``) around the selection. */
export function toggleWrap(text: string, start: number, end: number, marker: string, placeholder: string): Edit {
  const size = marker.length;
  const selected = text.slice(start, end);
  // Already wrapped outside the selection: unwrap.
  if (text.slice(start - size, start) === marker && text.slice(end, end + size) === marker) {
    return { from: start - size, to: end + size, insert: selected, selStart: start - size, selEnd: end - size };
  }
  // Selection includes the markers: unwrap.
  if (selected.length >= size * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(size, -size);
    return { from: start, to: end, insert: inner, selStart: start, selEnd: start + inner.length };
  }
  const body = selected || placeholder;
  return { from: start, to: end, insert: `${marker}${body}${marker}`, selStart: start + size, selEnd: start + size + body.length };
}

/** Wraps the selection as a link and selects the URL placeholder for typing. */
export function linkEdit(text: string, start: number, end: number): Edit {
  const label = text.slice(start, end) || '链接文字';
  const url = 'https://';
  const insert = `[${label}](${url})`;
  const urlStart = start + label.length + 3;
  return text.slice(start, end)
    ? { from: start, to: end, insert, selStart: urlStart, selEnd: urlStart + url.length }
    : { from: start, to: end, insert, selStart: start + 1, selEnd: start + 1 + label.length };
}

const lineStart = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1;
const lineEnd = (text: string, at: number): number => {
  const index = text.indexOf('\n', at);
  return index < 0 ? text.length : index;
};

/** Sets the heading level of the caret's line (0 removes it); the same level again toggles it off. */
export function headingEdit(text: string, start: number, end: number, level: number): Edit {
  const from = lineStart(text, start);
  const to = lineEnd(text, Math.max(start, end));
  const line = text.slice(from, lineEnd(text, from));
  const current = /^(#{1,6})[ \t]+/u.exec(line);
  const prefixLength = current ? current[0].length : 0;
  const nextLevel = current && current[1]!.length === level ? 0 : level;
  const prefix = nextLevel > 0 ? `${'#'.repeat(nextLevel)} ` : '';
  const shift = prefix.length - prefixLength;
  const insert = prefix + text.slice(from + prefixLength, to);
  return {
    from, to, insert,
    selStart: Math.max(from + prefix.length, start + shift), selEnd: Math.max(from + prefix.length, end + shift),
  };
}
