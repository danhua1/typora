// Writing tools around the plain textarea: formatting shortcuts, find/replace and
// the outline. Every change goes through the browser's own editing command, so it
// raises a normal input event and is recorded by the app's document history.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { MAX_MATCHES, activeHeading, findAll, headingEdit, linkEdit, replaceAllEdit, toggleWrap } from './editing';
import type { Edit, OutlineItem } from './editing';

/** Applies an edit as one undoable step and then sets the selection it asks for. */
export function applyEdit(area: HTMLTextAreaElement, edit: Edit): void {
  area.focus();
  area.setSelectionRange(edit.from, edit.to);
  const inserted = edit.insert === ''
    ? edit.from === edit.to || document.execCommand('delete')
    : document.execCommand('insertText', false, edit.insert);
  if (!inserted) {
    // Fallback without native undo; still raises `input` so React sees the change.
    area.setRangeText(edit.insert, edit.from, edit.to, 'end');
    area.dispatchEvent(new Event('input', { bubbles: true }));
  }
  area.setSelectionRange(edit.selStart, edit.selEnd);
}

/** Moves the caret to `offset` and scrolls its line to the top of the editor. */
export function revealOffset(area: HTMLTextAreaElement, offset: number, length = 0, focus = true): void {
  if (focus) area.focus();
  // Jumping to the end first makes the browser scroll back up just far enough to show the target at the top.
  area.setSelectionRange(area.value.length, area.value.length);
  area.setSelectionRange(offset, offset + length);
  if (!focus) {
    const before = area.value.slice(0, offset).split('\n').length - 1;
    const lineHeight = Number.parseFloat(getComputedStyle(area).lineHeight) || 24;
    area.scrollTop = Math.max(0, before * lineHeight - lineHeight);
  }
}

const isMod = (event: ReactKeyboardEvent): boolean => (event.ctrlKey || event.metaKey) && !event.altKey;

/**
 * The undo/redo command a key press asks for, if any. Ctrl/Cmd+Z undoes; Ctrl+Y and
 * Ctrl/Cmd+Shift+Z redo. Never during IME composition.
 */
export function historyKey(event: ReactKeyboardEvent): 'undo' | 'redo' | null {
  if (event.nativeEvent.isComposing || event.key === 'Process' || !isMod(event)) return null;
  const key = event.key.toLowerCase();
  if (key === 'z' || event.code === 'KeyZ') return event.shiftKey ? 'redo' : 'undo';
  if ((key === 'y' || event.code === 'KeyY') && !event.shiftKey) return 'redo';
  return null;
}

/**
 * Markdown formatting shortcuts for the editor. Returns true when the key was handled.
 * Nothing runs during IME composition, so Chinese input is never interrupted.
 */
export function handleFormatKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  if (event.nativeEvent.isComposing || event.key === 'Process' || !isMod(event)) return false;
  const area = event.currentTarget;
  const { value, selectionStart: start, selectionEnd: end } = area;
  const key = event.key.toLowerCase();
  let edit: Edit | null = null;
  if (!event.shiftKey && key === 'b') edit = toggleWrap(value, start, end, '**', '粗体');
  else if (!event.shiftKey && key === 'i') edit = toggleWrap(value, start, end, '*', '斜体');
  else if (!event.shiftKey && key === 'e') edit = toggleWrap(value, start, end, '`', '代码');
  else if (event.shiftKey && key === 'x') edit = toggleWrap(value, start, end, '~~', '删除线');
  else if (!event.shiftKey && key === 'k') edit = linkEdit(value, start, end);
  else if (!event.shiftKey && /^[0-6]$/u.test(event.key)) edit = headingEdit(value, start, end, Number(event.key));
  if (!edit) return false;
  event.preventDefault();
  applyEdit(area, edit);
  return true;
}

interface FindProps {
  areaRef: RefObject<HTMLTextAreaElement | null>;
  text: string;
  replace: boolean;
  /** Changes whenever the bar is asked to open again, so it refocuses its input. */
  focusToken: number;
  onToggleReplace: (replace: boolean) => void;
  onClose: () => void;
  /** Shows a match somewhere other than the source textarea (the live view). */
  onReveal?: ((from: number, to: number) => void) | undefined;
  /** Applies a replacement without the source textarea (the live view, where it is hidden). */
  onApply?: ((edit: Edit) => void) | undefined;
}

export function FindBar({ areaRef, text, replace, focusToken, onToggleReplace, onClose, onReveal, onApply }: FindProps) {
  const [query, setQuery] = useState(() => {
    const area = areaRef.current;
    const selected = area ? area.value.slice(area.selectionStart, area.selectionEnd) : '';
    return selected.includes('\n') ? '' : selected;
  });
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const matches = useMemo(() => findAll(text, query, caseSensitive), [text, query, caseSensitive]);
  const current = matches.length ? Math.min(index, matches.length - 1) : -1;

  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, [focusToken]);

  const show = (at: number) => {
    if (at < 0 || !matches.length) return;
    if (onReveal) { onReveal(matches[at]!, matches[at]! + query.length); return; }
    const area = areaRef.current;
    if (area) revealOffset(area, matches[at]!, query.length, false);
  };
  const apply = (edit: Edit) => {
    if (onApply) { onApply(edit); return; }
    const area = areaRef.current;
    if (area) applyEdit(area, edit);
  };
  const step = (delta: number) => {
    if (!matches.length) return;
    const next = (current + delta + matches.length) % matches.length;
    setIndex(next);
    show(next);
  };
  const replaceOne = () => {
    if (current < 0) return;
    const from = matches[current]!;
    apply({ from, to: from + query.length, insert: replacement, selStart: from + replacement.length, selEnd: from + replacement.length });
    // The next match now sits at the same index (or wraps to the first).
    inputRef.current?.focus();
  };
  const replaceAll = () => {
    const edit = replaceAllEdit(text, query, replacement, caseSensitive);
    if (edit) apply(edit);
    setIndex(0);
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'Enter' && event.currentTarget === inputRef.current) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    }
  };

  const count = !query ? '' : matches.length === 0 ? '无结果'
    : `${current + 1}/${matches.length}${matches.length >= MAX_MATCHES ? '+' : ''}`;

  return (
    <div className="find-bar" role="search" aria-label="查找替换" data-testid="find-bar">
      <div className="find-row">
        <input
          ref={inputRef} type="text" aria-label="查找" placeholder="查找" value={query} onKeyDown={onKeyDown}
          onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
        />
        <span className="find-count" data-testid="find-count">{count}</span>
        <button type="button" disabled={!matches.length} title="上一个（Shift+Enter）" onClick={() => step(-1)}>↑</button>
        <button type="button" disabled={!matches.length} title="下一个（Enter）" onClick={() => step(1)}>↓</button>
        <label className="find-option">
          <input type="checkbox" checked={caseSensitive} onChange={(event) => { setCaseSensitive(event.target.checked); setIndex(0); }} />
          区分大小写
        </label>
        <button type="button" aria-pressed={replace} onClick={() => onToggleReplace(!replace)}>替换</button>
        <button type="button" aria-label="关闭查找" onClick={onClose}>×</button>
      </div>
      {replace && (
        <div className="find-row">
          <input
            type="text" aria-label="替换为" placeholder="替换为" value={replacement} onKeyDown={onKeyDown}
            onChange={(event) => setReplacement(event.target.value)}
          />
          <button type="button" disabled={current < 0} onClick={replaceOne}>替换当前</button>
          <button type="button" disabled={!matches.length} onClick={replaceAll}>全部替换</button>
        </div>
      )}
    </div>
  );
}

interface OutlineProps {
  items: readonly OutlineItem[];
  caret: number;
  onJump: (item: OutlineItem, index: number) => void;
}

export function OutlinePanel({ items, caret, onJump }: OutlineProps) {
  const active = activeHeading(items, caret);
  const top = items.reduce((min, item) => Math.min(min, item.level), 6);
  return (
    <nav className="outline" aria-label="大纲" data-testid="outline">
      <h3>大纲</h3>
      {items.length === 0 ? <p className="outline-empty">文档中还没有标题</p> : (
        <ul>
          {items.map((item, index) => (
            <li key={`${item.offset}-${index}`}>
              <button
                type="button" className={index === active ? 'active' : undefined}
                style={{ paddingLeft: `${8 + (item.level - top) * 12}px` }}
                aria-current={index === active ? 'location' : undefined} title={item.text}
                onClick={() => onJump(item, index)}
              >
                {item.text || '（空标题）'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}
