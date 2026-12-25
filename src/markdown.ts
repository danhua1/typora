// A small, dependency-free Markdown parser for the preview pane.
//
// It produces a plain data tree that the renderer turns into React elements, so
// nothing in a document is ever interpreted as HTML: raw HTML stays literal text,
// links are classified (and dangerous schemes blocked) here, and images are never
// fetched. It covers the CommonMark/GFM subset people actually write — headings,
// paragraphs, emphasis, code, quotes, lists, task lists, tables, rules, links —
// and stays linear-ish on hostile input (bounded scans, bounded nesting).

export type LinkKind = 'external' | 'anchor' | 'local' | 'blocked';

export type Inline =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'strong' | 'em' | 'del'; children: Inline[] }
  | { type: 'link'; kind: LinkKind; href: string; title: string; children: Inline[] }
  | { type: 'image'; kind: LinkKind; src: string; alt: string; title: string }
  | { type: 'br' };

export type Align = 'left' | 'center' | 'right' | null;

export interface ListItem { task: boolean | null; children: Block[] }

export type Block =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'code'; lang: string; value: string }
  | { type: 'quote'; children: Block[] }
  | { type: 'list'; ordered: boolean; start: number; loose: boolean; items: ListItem[] }
  | { type: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { type: 'hr' };

const MAX_BLOCK_DEPTH = 24;
const MAX_INLINE_DEPTH = 24;
const MAX_LINK_TEXT = 2000;
const MAX_LINK_DEST = 4000;
const MAX_CLOSER_SCAN = 256;
const ANGLE_AUTOLINK = /<((?:https?|mailto):[^\s<>]{0,4000})>/iuy;
const BARE_AUTOLINK = /https?:\/\/[^\s<>]{1,4000}/iuy;

// ---------------------------------------------------------------------------
// URLs

/** Classifies a link target. Only http(s)/mailto leave the document; everything else with a scheme is blocked. */
export function classifyUrl(raw: string): { kind: LinkKind; href: string } {
  const href = raw.trim();
  // Browsers ignore embedded whitespace and control characters in schemes ("java\tscript:").
  // eslint-disable-next-line no-control-regex -- deliberately matching control characters.
  const compact = href.replace(/[\u0000- \u007f]+/gu, '').toLowerCase();
  if (compact.startsWith('#')) return { kind: 'anchor', href };
  const scheme = /^([a-z][a-z0-9+.-]*):/u.exec(compact);
  if (scheme) {
    return ['http', 'https', 'mailto'].includes(scheme[1]!) ? { kind: 'external', href } : { kind: 'blocked', href };
  }
  // Protocol-relative URLs ("//host/x") reach the network: treat them as blocked.
  if (compact.startsWith('//') || compact.startsWith('\\\\') || compact.startsWith('/\\')) return { kind: 'blocked', href };
  return { kind: 'local', href };
}

// ---------------------------------------------------------------------------
// Inline parsing

const ASCII_PUNCT = /[!-/:-@[-`{-~]/u;
const isPunct = (ch: string | undefined) => ch !== undefined && ASCII_PUNCT.test(ch);
const isSpace = (ch: string | undefined) => ch === undefined || /\s/u.test(ch);
const isAlnum = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

interface Run { pos: number; len: number; ch: string; open: boolean; close: boolean }

class InlineParser {
  /** Code span start → [end, content]. Matched once over the whole text, in linear time. */
  private readonly codeSpans = new Map<number, [number, string]>();
  private readonly runs: Run[] = [];
  private readonly runAt = new Map<number, number>();
  /** `[` position → matching `]`, paired in one stack pass so links never rescan text. */
  private readonly brackets = new Map<number, number>();

  constructor(private readonly text: string) {
    this.scanCodeSpans();
    this.scanRuns();
    this.scanBrackets();
  }

  private scanBrackets(): void {
    const { text } = this;
    const stack: number[] = [];
    for (let i = 0; i < text.length; i++) {
      const span = this.codeSpans.get(i);
      if (span) { i = span[0] - 1; continue; }
      const ch = text[i];
      if (ch === '\\') i++;
      else if (ch === '[') stack.push(i);
      else if (ch === ']' && stack.length) this.brackets.set(stack.pop()!, i);
    }
  }

  private scanCodeSpans(): void {
    const { text } = this;
    const runs: Array<[number, number]> = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\\') { i++; continue; }
      if (text[i] !== '`') continue;
      let j = i;
      while (text[j] === '`') j++;
      runs.push([i, j - i]);
      i = j - 1;
    }
    // Pair each opener with the next run of the same length; unmatched runs stay literal.
    const byLength = new Map<number, number[]>();
    runs.forEach(([, len], index) => {
      const list = byLength.get(len) ?? [];
      list.push(index);
      byLength.set(len, list);
    });
    const cursor = new Map<number, number>();
    let consumedUntil = -1;
    for (let index = 0; index < runs.length; index++) {
      const [pos, len] = runs[index]!;
      if (pos < consumedUntil) continue;
      const list = byLength.get(len)!;
      let k = cursor.get(len) ?? 0;
      while (k < list.length && list[k]! <= index) k++;
      cursor.set(len, k);
      const partner = list[k];
      if (partner === undefined) continue;
      const [closePos] = runs[partner]!;
      let content = text.slice(pos + len, closePos).replace(/\n/gu, ' ');
      if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '') {
        content = content.slice(1, -1);
      }
      this.codeSpans.set(pos, [closePos + len, content]);
      consumedUntil = closePos + len;
      cursor.set(len, k + 1);
    }
  }

  private scanRuns(): void {
    const { text } = this;
    for (let i = 0; i < text.length; i++) {
      const span = this.codeSpans.get(i);
      if (span) { i = span[0] - 1; continue; }
      const ch = text[i]!;
      if (ch === '\\') { i++; continue; }
      if (ch !== '*' && ch !== '_' && ch !== '~') continue;
      let j = i;
      while (text[j] === ch) j++;
      const prev = text[i - 1];
      const next = text[j];
      const left = !isSpace(next) && (!isPunct(next) || isSpace(prev) || isPunct(prev));
      const right = !isSpace(prev) && (!isPunct(prev) || isSpace(next) || isPunct(next));
      // Underscores never open or close inside words (snake_case stays literal).
      const open = ch === '_' ? left && (!right || isPunct(prev)) && !isAlnum(prev) : left;
      const close = ch === '_' ? right && (!left || isPunct(next)) && !isAlnum(next) : right;
      this.runAt.set(i, this.runs.length);
      this.runs.push({ pos: i, len: j - i, ch, open, close });
      i = j - 1;
    }
  }

  parse(from = 0, to = this.text.length, depth = 0, inLink = false): Inline[] {
    const { text } = this;
    const out: Inline[] = [];
    let buffer = '';
    const flush = () => { if (buffer) { pushText(out, buffer); buffer = ''; } };
    if (depth > MAX_INLINE_DEPTH) return [{ type: 'text', value: text.slice(from, to) }];

    let i = from;
    while (i < to) {
      const ch = text[i]!;
      const span = this.codeSpans.get(i);
      if (span && span[0] <= to) {
        flush();
        out.push({ type: 'code', value: span[1] });
        i = span[0];
        continue;
      }
      if (ch === '\\' && i + 1 < to) {
        const next = text[i + 1]!;
        if (next === '\n') { flush(); out.push({ type: 'br' }); i += 2; continue; }
        if (isPunct(next)) { buffer += next; i += 2; continue; }
      }
      if (ch === '\n') {
        const hard = / {2,}$/u.test(buffer);
        buffer = buffer.replace(/ +$/u, '');
        if (hard) { flush(); out.push({ type: 'br' }); } else buffer += '\n';
        i++;
        continue;
      }
      if (ch === '!' && text[i + 1] === '[') {
        const image = this.link(i + 1, to, depth, true);
        if (image) { flush(); out.push(image.node); i = image.end; continue; }
      }
      if (ch === '[' && !inLink) {
        const link = this.link(i, to, depth, false);
        if (link) { flush(); out.push(link.node); i = link.end; continue; }
      }
      if (ch === '<' && !inLink) {
        ANGLE_AUTOLINK.lastIndex = i;
        const match = ANGLE_AUTOLINK.exec(text);
        if (match && i + match[0].length <= to) {
          flush();
          const { kind, href } = classifyUrl(match[1]!);
          out.push({ type: 'link', kind, href, title: '', children: [{ type: 'text', value: match[1]! }] });
          i += match[0].length;
          continue;
        }
      }
      if ((ch === 'h' || ch === 'H') && !inLink && !isAlnum(text[i - 1]) && text.slice(i, i + 4).toLowerCase() === 'http') {
        BARE_AUTOLINK.lastIndex = i;
        const match = BARE_AUTOLINK.exec(text);
        if (match) {
          const url = trimAutolink(match[0].slice(0, to - i));
          if (url.length > 'https://'.length) {
            flush();
            const { kind, href } = classifyUrl(url);
            out.push({ type: 'link', kind, href, title: '', children: [{ type: 'text', value: url }] });
            i += url.length;
            continue;
          }
        }
      }
      const runIndex = this.runAt.get(i);
      if (runIndex !== undefined) {
        const emphasis = this.emphasis(runIndex, to, depth, inLink);
        if (emphasis) {
          buffer += emphasis.literal;
          flush();
          out.push(emphasis.node);
          i = emphasis.end;
          continue;
        }
        const run = this.runs[runIndex]!;
        const len = Math.min(run.len, to - i);
        buffer += text.slice(i, i + len);
        i += len;
        continue;
      }
      buffer += ch;
      i++;
    }
    flush();
    return out;
  }

  private emphasis(index: number, to: number, depth: number, inLink: boolean):
    { node: Inline; end: number; literal: string } | null {
    const run = this.runs[index]!;
    const available = Math.min(run.len, to - run.pos);
    if (!run.open || available < 1) return null;
    const uses = run.ch === '~' ? (available >= 2 ? [2] : []) : available >= 3 ? [3, 2, 1] : available === 2 ? [2, 1] : [1];
    for (const use of uses) {
      const closer = this.findCloser(index, use, to);
      if (!closer) continue;
      const openEnd = run.pos + available;
      const innerEnd = closer.pos + closer.len - use;
      const children = this.parse(openEnd, innerEnd, depth + 1, inLink);
      if (children.length === 0) continue;
      const node: Inline = run.ch === '~'
        ? { type: 'del', children }
        : use === 3
          ? { type: 'strong', children: [{ type: 'em', children }] }
          : { type: use === 2 ? 'strong' : 'em', children };
      return { node, end: closer.pos + closer.len, literal: this.text.slice(run.pos, run.pos + available - use) };
    }
    return null;
  }

  private findCloser(index: number, use: number, to: number): { pos: number; len: number } | null {
    const opener = this.runs[index]!;
    for (let k = index + 1, scanned = 0; k < this.runs.length && scanned < MAX_CLOSER_SCAN; k++, scanned++) {
      const run = this.runs[k]!;
      if (run.pos >= to) break;
      if (run.ch !== opener.ch || !run.close) continue;
      const len = Math.min(run.len, to - run.pos);
      if (len >= use) return { pos: run.pos, len };
    }
    return null;
  }

  /** `[text](dest "title")` or, with `image`, the `[alt](src)` part of `![alt](src)`. */
  private link(start: number, to: number, depth: number, image: boolean): { node: Inline; end: number } | null {
    const { text } = this;
    const close = this.brackets.get(start);
    if (close === undefined || close >= to || close - start > MAX_LINK_TEXT || text[close + 1] !== '(') return null;
    const dest = parseDestination(text, close + 2, Math.min(to, close + 2 + MAX_LINK_DEST));
    if (!dest) return null;
    const { kind, href } = classifyUrl(dest.url);
    if (image) {
      const alt = plainText(this.parse(start + 1, close, depth + 1, true));
      return { node: { type: 'image', kind, src: href, alt, title: dest.title }, end: dest.end };
    }
    const children = this.parse(start + 1, close, depth + 1, true);
    return { node: { type: 'link', kind, href, title: dest.title, children }, end: dest.end };
  }
}

function parseDestination(text: string, from: number, to: number): { url: string; title: string; end: number } | null {
  let i = from;
  while (i < to && (text[i] === ' ' || text[i] === '\n')) i++;
  let url = '';
  if (text[i] === '<') {
    const close = indexWithin(text, '>', i + 1, to);
    if (close < 0 || text.slice(i + 1, close).includes('\n')) return null;
    url = text.slice(i + 1, close);
    i = close + 1;
  } else {
    let parens = 0;
    const startUrl = i;
    for (; i < to; i++) {
      const ch = text[i]!;
      if (ch === '\\' && isPunct(text[i + 1])) { i++; continue; }
      if (/\s/u.test(ch)) break;
      if (ch === '(') parens++;
      else if (ch === ')') { if (parens === 0) break; parens--; }
    }
    url = text.slice(startUrl, i).replace(/\\([!-/:-@[-`{-~])/gu, '$1');
  }
  while (i < to && (text[i] === ' ' || text[i] === '\n')) i++;
  let title = '';
  const quote = text[i];
  if (quote === '"' || quote === "'" || quote === '(') {
    const closing = quote === '(' ? ')' : quote;
    const close = indexWithin(text, closing, i + 1, to);
    if (close < 0) return null;
    title = text.slice(i + 1, close);
    i = close + 1;
    while (i < to && (text[i] === ' ' || text[i] === '\n')) i++;
  }
  if (text[i] !== ')') return null;
  return { url, title, end: i + 1 };
}

function indexWithin(text: string, ch: string, from: number, to: number): number {
  for (let i = from; i < to; i++) if (text[i] === ch) return i;
  return -1;
}

function trimAutolink(url: string): string {
  let end = url.length;
  // Trailing punctuation belongs to the sentence; an unbalanced ")" too.
  while (end > 0 && /[.,:;!?'"*_~]/u.test(url[end - 1]!)) end--;
  while (end > 0 && url[end - 1] === ')') {
    const slice = url.slice(0, end);
    if ((slice.match(/\(/gu)?.length ?? 0) >= (slice.match(/\)/gu)?.length ?? 0)) break;
    end--;
  }
  return url.slice(0, end);
}

function pushText(out: Inline[], value: string): void {
  const last = out[out.length - 1];
  if (last?.type === 'text') last.value += value;
  else out.push({ type: 'text', value });
}

/** Text content of inline nodes (image alt text, heading anchors, outline). */
export function plainText(nodes: readonly Inline[]): string {
  return nodes.map((node) => {
    switch (node.type) {
      case 'text': case 'code': return node.value;
      case 'image': return node.alt;
      case 'br': return ' ';
      default: return plainText(node.children);
    }
  }).join('');
}

export function parseInline(text: string): Inline[] {
  return new InlineParser(text).parse();
}

// ---------------------------------------------------------------------------
// Block parsing

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/u;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/u;
const QUOTE = /^ {0,3}> ?/u;
const LIST = /^( {0,3})([-*+]|(\d{1,9})([.)]))( +|$)(.*)$/u;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/u;
const TABLE_DELIMITER = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/u;

function fenceAt(line: string): { marker: string; lang: string; closing: RegExp } | null {
  const match = FENCE_OPEN.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  const info = match[2]!.trim();
  if (marker[0] === '`' && info.includes('`')) return null;
  const closing = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`, 'u');
  return { marker, lang: info.split(/\s+/u)[0] ?? '', closing };
}

const isBlank = (line: string) => line.trim() === '';
const indentOf = (line: string) => line.length - line.trimStart().length;

function expandTabs(line: string): string {
  const match = /^[ \t]+/u.exec(line);
  if (!match || !match[0].includes('\t')) return line;
  let width = 0;
  for (const ch of match[0]) width = ch === '\t' ? width + 4 - (width % 4) : width + 1;
  return ' '.repeat(width) + line.slice(match[0].length);
}

function startsBlock(line: string): boolean {
  if (fenceAt(line) || ATX.test(line) || HR.test(line) || QUOTE.test(line)) return true;
  const list = LIST.exec(line);
  // Only a non-empty bullet or an ordered list starting at 1 may interrupt a paragraph.
  return !!list && list[6]!.trim() !== '' && (list[3] === undefined || list[3] === '1');
}

export function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  let ticks = 0;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i]!;
    if (ch === '\\' && row[i + 1] === '|') { cell += '|'; i++; continue; }
    if (ch === '`') ticks ^= 1;
    if (ch === '|' && ticks === 0) { cells.push(cell.trim()); cell = ''; continue; }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

function tableAt(lines: readonly string[], i: number): number {
  const header = lines[i];
  const delimiter = lines[i + 1];
  if (header === undefined || delimiter === undefined || !header.includes('|') || !TABLE_DELIMITER.test(delimiter)) return 0;
  const columns = splitTableRow(delimiter).length;
  return splitTableRow(header).length === columns ? columns : 0;
}

function parseBlocks(input: readonly string[], depth: number): Block[] {
  const lines = input.map(expandTabs);
  if (depth > MAX_BLOCK_DEPTH) {
    return [{ type: 'paragraph', children: [{ type: 'text', value: lines.join('\n') }] }];
  }
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) { i++; continue; }

    const fence = fenceAt(line);
    if (fence) {
      const indent = indentOf(line);
      const body: string[] = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        const current = lines[i]!;
        if (fence.closing.test(current)) { i++; closed = true; break; }
        body.push(current.slice(Math.min(indent, indentOf(current))));
        i++;
      }
      // An unterminated fence runs to the end of the document; its trailing blank lines are not content.
      if (!closed) while (body.length && isBlank(body[body.length - 1]!)) body.pop();
      blocks.push({ type: 'code', lang: fence.lang, value: body.join('\n') });
      continue;
    }

    if (indentOf(line) >= 4) {
      const body: string[] = [];
      while (i < lines.length && (isBlank(lines[i]!) || indentOf(lines[i]!) >= 4)) body.push(lines[i++]!.slice(4));
      while (body.length && isBlank(body[body.length - 1]!)) body.pop();
      blocks.push({ type: 'code', lang: '', value: body.join('\n') });
      continue;
    }

    const atx = ATX.exec(line);
    if (atx) {
      const content = (atx[2] ?? '').trim().replace(/(?:^|[ \t]+)#+$/u, '');
      blocks.push({ type: 'heading', level: atx[1]!.length as 1 | 2 | 3 | 4 | 5 | 6, children: parseInline(content) });
      i++;
      continue;
    }

    if (HR.test(line)) { blocks.push({ type: 'hr' }); i++; continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length) {
        const current = lines[i]!;
        if (QUOTE.test(current)) body.push(current.replace(QUOTE, ''));
        else if (!isBlank(current) && body.length && !isBlank(body[body.length - 1]!) && !startsBlock(current)) body.push(current);
        else break;
        i++;
      }
      blocks.push({ type: 'quote', children: parseBlocks(body, depth + 1) });
      continue;
    }

    if (LIST.test(line)) {
      const { block, next } = parseList(lines, i, depth);
      blocks.push(block);
      i = next;
      continue;
    }

    const columns = tableAt(lines, i);
    if (columns) {
      const align = splitTableRow(lines[i + 1]!).map((cell): Align => {
        const left = cell.startsWith(':');
        const right = cell.endsWith(':');
        return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
      });
      const row = (source: string) => {
        const cells = splitTableRow(source).slice(0, columns);
        while (cells.length < columns) cells.push('');
        return cells.map((cell) => parseInline(cell));
      };
      const head = row(lines[i]!);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes('|') && !startsBlock(lines[i]!)) rows.push(row(lines[i++]!));
      blocks.push({ type: 'table', align, head, rows });
      continue;
    }

    // Paragraph, possibly turned into a setext heading by an underline.
    const body: string[] = [line.trim()];
    i++;
    let heading: 1 | 2 | null = null;
    while (i < lines.length) {
      const current = lines[i]!;
      if (isBlank(current)) break;
      const setext = SETEXT.exec(current);
      if (setext) { heading = setext[1]![0] === '=' ? 1 : 2; i++; break; }
      if (startsBlock(current) || tableAt(lines, i)) break;
      body.push(current.trimStart());
      i++;
    }
    const content = body.join('\n').replace(/[ \t]+$/u, '');
    blocks.push(heading ? { type: 'heading', level: heading, children: parseInline(content) } : { type: 'paragraph', children: parseInline(content) });
  }
  return blocks;
}

function parseList(lines: readonly string[], start: number, depth: number): { block: Block; next: number } {
  const first = LIST.exec(lines[start]!)!;
  const ordered = first[3] !== undefined;
  const marker = ordered ? first[4]! : first[2]!;
  const items: string[][] = [];
  let loose = false;
  let i = start;

  while (i < lines.length) {
    const match = LIST.exec(lines[i]!);
    if (!match || (match[3] !== undefined) !== ordered || (ordered ? match[4] : match[2]) !== marker || HR.test(lines[i]!)) break;
    const markerWidth = match[1]!.length + match[2]!.length;
    const spaces = match[5]!.length;
    const contentIndent = markerWidth + (spaces === 0 || spaces > 4 ? 1 : spaces);
    const body = [spaces > 4 ? ' '.repeat(spaces - 1) + match[6]! : match[6]!];
    i++;
    let blankRun = false;
    while (i < lines.length) {
      const current = lines[i]!;
      if (isBlank(current)) { body.push(''); blankRun = true; i++; continue; }
      if (indentOf(current) >= contentIndent) { body.push(current.slice(contentIndent)); blankRun = false; i++; continue; }
      if (LIST.test(current) || blankRun || startsBlock(current)) break;
      body.push(current.trimStart()); // Lazy paragraph continuation.
      i++;
    }
    let trailing = 0;
    while (body.length > 1 && isBlank(body[body.length - 1]!)) { body.pop(); trailing++; }
    if (body.some((entry, index) => isBlank(entry) && index > 0 && index < body.length - 1)) loose = true;
    items.push(body);
    const next = lines[i];
    if (trailing > 0 && next !== undefined && LIST.test(next)) loose = true;
  }

  return {
    block: {
      type: 'list', ordered, start: ordered ? Number.parseInt(first[3]!, 10) : 1, loose,
      items: items.map((body) => {
        const task = /^\[([ xX])\](?:[ \t]+|$)/u.exec(body[0]!);
        if (task) body[0] = body[0]!.slice(task[0].length);
        return { task: task ? task[1] !== ' ' : null, children: parseBlocks(body, depth + 1) };
      }),
    },
    next: i,
  };
}

/** Parses a whole document. Line endings are normalized first; the source text itself is never modified. */
export function parseMarkdown(source: string): Block[] {
  return parseBlocks(source.replace(/\r\n?/gu, '\n').split('\n'), 0);
}

/** Stable, unique heading ids in document order (shared by the preview and anchor links). */
export function headingIds(blocks: readonly Block[]): Map<Block, string> {
  const ids = new Map<Block, string>();
  const used = new Map<string, number>();
  const visit = (list: readonly Block[]) => {
    for (const block of list) {
      if (block.type === 'heading') {
        const base = slugify(plainText(block.children)) || 'section';
        const count = used.get(base) ?? 0;
        used.set(base, count + 1);
        ids.set(block, count ? `${base}-${count}` : base);
      } else if (block.type === 'quote') visit(block.children);
      else if (block.type === 'list') block.items.forEach((item) => visit(item.children));
    }
  };
  visit(blocks);
  return ids;
}

export function slugify(text: string): string {
  return text.normalize('NFC').trim().toLowerCase()
    .replace(/[!-,./:-@[-^`{-~]/gu, '')
    .replace(/\s+/gu, '-');
}
