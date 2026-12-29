// Pure helpers for the live (Typora-style) view: split the source into top-level
// blocks with their exact offsets, and map a click in rendered text back to the
// source. No DOM access, so everything here is unit-tested directly.

/** A top-level block of the source: `text.slice(from, to)`, without its trailing newline. */
export interface Segment { from: number; to: number }

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/u;
const INDENTED = /^(?: {2,}|\t)\S/u;
const CODE_INDENT = /^(?: {4}|\t)/u;
const isBlank = (line: string): boolean => line.trim() === '';

interface Line { text: string; start: number; end: number }

function linesOf(text: string, base: number): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (;;) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    lines.push({ text: text.slice(start, end), start: base + start, end: base + end });
    if (newline < 0) return lines;
    start = newline + 1;
  }
}

/**
 * Splits `text` into top-level blocks separated by blank lines. A fenced code block is
 * one block even with blank lines inside (an unclosed fence runs to the end); a list
 * stays one block across blank lines while the next line is another item or indented
 * continuation, and so does indented code. Offsets are shifted by `base`.
 */
export function splitSegments(text: string, base = 0): Segment[] {
  const lines = linesOf(text, base);
  const segments: Segment[] = [];
  let index = 0;
  while (index < lines.length) {
    if (isBlank(lines[index]!.text)) { index += 1; continue; }
    const first = lines[index]!;
    let last = first;
    let fence: string | null = null;
    const kind = LIST_ITEM.test(first.text) ? 'list' : CODE_INDENT.test(first.text) ? 'code' : 'text';
    for (; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (fence !== null) {
        last = line;
        const close = FENCE.exec(line.text);
        if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length && line.text.trim() === close[1]) fence = null;
        continue;
      }
      if (isBlank(line.text)) {
        // Look past the blank run: lists and indented code may continue after it.
        let next = index;
        while (next < lines.length && isBlank(lines[next]!.text)) next += 1;
        const following = lines[next]?.text;
        const continues = following !== undefined && (
          (kind === 'list' && (LIST_ITEM.test(following) || INDENTED.test(following)))
          || (kind === 'code' && CODE_INDENT.test(following)));
        if (!continues) break;
        index = next - 1;
        continue;
      }
      const open = FENCE.exec(line.text);
      if (open) fence = open[1]!;
      last = line;
    }
    segments.push({ from: first.start, to: last.end });
  }
  return segments;
}

/**
 * Segments around the block being edited. The active range is kept exactly as the
 * user is shaping it (typing a blank line inside it does not split it mid-edit);
 * only the text before and after it is split.
 */
export function segmentsAround(text: string, active: Segment | null): Segment[] {
  if (!active) return splitSegments(text);
  return [
    ...splitSegments(text.slice(0, active.from)),
    { from: active.from, to: active.to },
    ...splitSegments(text.slice(active.to), active.to),
  ];
}

/** Index of the segment containing `offset`, else the first one after it, else the last one. */
export function segmentAt(segments: readonly Segment[], offset: number): number {
  if (!segments.length) return -1;
  const index = segments.findIndex((segment) => offset <= segment.to);
  return index < 0 ? segments.length - 1 : index;
}

/**
 * Maps the rendered text before a click to an offset in the block's source by matching
 * its characters in order, skipping Markdown markup the rendering hid. Whitespace is
 * ignored because rendering collapses it. Text that is not in the source (labels the
 * renderer adds) makes the match fail, and the caret then goes to the end.
 */
export function sourceOffsetFor(source: string, renderedPrefix: string): number {
  let at = 0;
  for (const char of renderedPrefix) {
    if (/\s/u.test(char)) continue;
    const found = source.indexOf(char, at);
    if (found < 0) return source.length;
    at = found + char.length;
  }
  // Step over markup that closes right after the clicked character (e.g. the `**` of bold).
  while (at < source.length && /[*_~`\]]/u.test(source[at]!)) at += 1;
  return at;
}

/** Whether the caret is on the first / last logical line of `value`. */
export const onFirstLine = (value: string, caret: number): boolean => value.lastIndexOf('\n', caret - 1) < 0;
export const onLastLine = (value: string, caret: number): boolean => value.indexOf('\n', caret) < 0;
