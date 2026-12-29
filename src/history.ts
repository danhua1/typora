// Undo/redo history of the document text, shared by the source editor and the live
// view. The live view edits one block at a time in a short-lived textarea, so the
// browser's own per-element history cannot follow the document; this one can.
// Pure data, no DOM: unit-tested directly.

/** How a change was made. Typing and IME composition merge into one undo step. */
export type ChangeKind = 'typing' | 'composing' | 'other';

export interface History {
  entries: string[];
  index: number;
  /** Kind, end offset and time of the newest change; used to merge consecutive typing. */
  last: { kind: ChangeKind; end: number; at: number } | null;
}

export const HISTORY_LIMIT = 500;
export const MERGE_WINDOW_MS = 1000;

export const createHistory = (text: string): History => ({ entries: [text], index: 0, last: null });

export const currentText = (history: History): string => history.entries[history.index]!;

/** The changed range between two texts: `before.slice(from, beforeEnd)` became `after.slice(from, afterEnd)`. */
export function diffRange(before: string, after: string): { from: number; beforeEnd: number; afterEnd: number } {
  const limit = Math.min(before.length, after.length);
  let from = 0;
  while (from < limit && before.charCodeAt(from) === after.charCodeAt(from)) from += 1;
  let tail = 0;
  while (tail < limit - from && before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)) tail += 1;
  return { from, beforeEnd: before.length - tail, afterEnd: after.length - tail };
}

/** Classifies a change made by a plain input event: a short insertion or deletion without newlines is typing. */
export function classify(before: string, after: string, composing: boolean): ChangeKind {
  if (composing) return 'composing';
  const { from, beforeEnd, afterEnd } = diffRange(before, after);
  const removed = beforeEnd - from;
  const inserted = after.slice(from, afterEnd);
  if (removed === 0 && inserted.length > 0 && inserted.length <= 2 && !inserted.includes('\n')) return 'typing';
  if (inserted.length === 0 && removed === 1 && before[from] !== '\n') return 'typing';
  return 'other';
}

/**
 * Records `next` as the new current text. Consecutive typing at the same spot (and all
 * steps of one IME composition) merge into the newest entry; anything else starts a
 * new undo step. Recording after an undo drops the redo branch.
 */
export function record(history: History, next: string, kind: ChangeKind, now: number): void {
  const before = currentText(history);
  if (next === before) return;
  const { from, beforeEnd, afterEnd } = diffRange(before, next);
  const last = history.last;
  const adjacent = last !== null && (from === last.end || beforeEnd === last.end);
  const merge = last !== null && history.index > 0 && last.kind === kind && kind !== 'other'
    && (kind === 'composing' || (adjacent && now - last.at < MERGE_WINDOW_MS));
  history.entries.length = history.index + 1;
  if (merge) history.entries[history.index] = next;
  else {
    history.entries.push(next);
    history.index += 1;
    if (history.entries.length > HISTORY_LIMIT) { history.entries.shift(); history.index -= 1; }
  }
  history.last = { kind, end: afterEnd, at: now };
}

/** Makes the next change start a new undo step (e.g. a new IME composition begins). */
export const interrupt = (history: History): void => { history.last = null; };

/** Where the caret goes after restoring `to` from `from`: the end of the restored change. */
const caretAfter = (from: string, to: string): number => diffRange(from, to).afterEnd;

export function undo(history: History): { text: string; caret: number } | null {
  if (history.index === 0) return null;
  const from = currentText(history);
  history.index -= 1;
  history.last = null;
  const text = currentText(history);
  return { text, caret: caretAfter(from, text) };
}

export function redo(history: History): { text: string; caret: number } | null {
  if (history.index >= history.entries.length - 1) return null;
  const from = currentText(history);
  history.index += 1;
  history.last = null;
  const text = currentText(history);
  return { text, caret: caretAfter(from, text) };
}
