// The live (Typora-style) view. The document is split into top-level blocks; every
// block is shown rendered except the one being edited, which shows its Markdown
// source in a plain textarea. Editing only ever replaces that block's exact range of
// the original text, so what is saved is always what was typed: nothing is
// re-serialized. Undo/redo is the document-level history owned by the app.

import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, MouseEvent, Ref } from 'react';
import { MarkdownPreview } from './preview';
import type { ImageReader, LinkRequest } from './preview';
import { onFirstLine, onLastLine, segmentAt, segmentsAround, sourceOffsetFor } from './live-blocks';
import type { Segment } from './live-blocks';
import { handleFormatKey, historyKey } from './writing';

export interface LiveHandle {
  /** Opens the block containing `from` and selects `from..to` there (offsets in the whole document). */
  reveal: (from: number, to: number, focus: boolean) => void;
}

interface Props {
  text: string;
  /** A user edit produced `next`; `composing` is true while an IME composition is in progress. */
  onEdit: (next: string, composing: boolean) => void;
  onCaret: (offset: number) => void;
  /** An IME composition starts in the block: it becomes its own undo step. */
  onCompositionStart: () => void;
  /** Ctrl/Cmd+Z and friends: the app's document history handles them. */
  onHistory: (command: 'undo' | 'redo') => void;
  onLink: (request: LinkRequest) => void;
  documentPath: string;
  readImage: ImageReader;
  ref?: Ref<LiveHandle>;
  paneRef?: Ref<HTMLDivElement>;
}

interface Selection { start: number; end: number; focus: boolean }

/** The rendered text from the start of `block` to the point under the mouse, or null when unknown. */
function renderedPrefix(block: HTMLElement, x: number, y: number): string | null {
  const doc = block.ownerDocument;
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretPositionFromPoint === 'function') {
    const position = doc.caretPositionFromPoint(x, y);
    if (position) { node = position.offsetNode; offset = position.offset; }
  } else if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) { node = range.startContainer; offset = range.startOffset; }
  }
  if (!node || !block.contains(node)) return null;
  const range = doc.createRange();
  range.setStart(block, 0);
  try { range.setEnd(node, offset); } catch { return null; }
  return range.toString();
}

export function LiveEditor({ text, onEdit, onCaret, onCompositionStart, onHistory, onLink, documentPath, readImage, ref, paneRef }: Props) {
  // The block being edited, together with the text it was measured in. When the text
  // changes from outside (undo, replace, reload) the block is re-found by its start.
  const [anchor, setAnchor] = useState<{ seg: Segment; text: string } | null>(null);
  const [, setRequestTick] = useState(0);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<Selection | null>(null);
  const request = useRef<{ from: number; to: number; focus: boolean } | null>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const active = useMemo((): Segment | null => {
    if (!anchor) return null;
    if (anchor.text === text) return anchor.seg;
    const around = segmentsAround(text, null);
    const index = segmentAt(around, Math.min(anchor.seg.from, text.length));
    return index < 0 ? null : around[index]!;
  }, [anchor, text]);
  const listed = useMemo(() => segmentsAround(text, active), [text, active]);
  // An empty (or blank-only) document is edited as a whole so there is always somewhere to type.
  const segments = listed.length ? listed : [{ from: 0, to: text.length }];
  const editing = active ?? (listed.length ? null : segments[0]!);
  const editingIndex = editing ? segments.findIndex((seg) => seg.from === editing.from && seg.to === editing.to) : -1;

  const activate = (seg: Segment, start: number, end: number, focus: boolean) => {
    pending.current = { start, end, focus };
    setAnchor({ seg, text });
  };

  useImperativeHandle(ref, () => ({
    reveal: (from, to, focus) => { request.current = { from, to, focus }; setRequestTick((tick) => tick + 1); },
  }), []);

  useEffect(() => () => { if (blurTimer.current) clearTimeout(blurTimer.current); }, []);

  useLayoutEffect(() => {
    const asked = request.current;
    if (asked) {
      // Resolved here, against the text of this render, because reveal is usually
      // called in the same tick as the text change it refers to.
      request.current = null;
      const index = segmentAt(segments, asked.from);
      const seg = segments[index]!;
      const length = seg.to - seg.from;
      const clamp = (value: number) => Math.max(0, Math.min(length, value - seg.from));
      activate(seg, clamp(asked.from), clamp(asked.to), asked.focus);
      return;
    }
    const area = areaRef.current;
    if (!area) return;
    // Grow with the content: the block reads like the rendered text around it.
    area.style.height = 'auto';
    area.style.height = `${area.scrollHeight}px`;
    const selection = pending.current;
    if (!selection) return;
    pending.current = null;
    if (selection.focus) area.focus({ preventScroll: true });
    area.setSelectionRange(selection.start, selection.end);
    area.scrollIntoView({ block: 'nearest' });
  });

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    if (!editing) return;
    const value = event.target.value;
    const next = text.slice(0, editing.from) + value + text.slice(editing.to);
    setAnchor({ seg: { from: editing.from, to: editing.from + value.length }, text: next });
    onEdit(next, (event.nativeEvent as InputEvent).isComposing === true);
    onCaret(editing.from + event.target.selectionStart);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const command = historyKey(event);
    if (command) { event.preventDefault(); onHistory(command); return; }
    if (handleFormatKey(event)) return;
    if (event.nativeEvent.isComposing || event.key === 'Process') return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const area = event.currentTarget;
    const { value, selectionStart: start, selectionEnd: end } = area;
    if (event.key === 'Escape') { event.preventDefault(); area.blur(); return; }
    if (start !== end || editingIndex < 0) return;
    const previous = segments[editingIndex - 1];
    const next = segments[editingIndex + 1];
    const toPrevious = (event.key === 'ArrowUp' && onFirstLine(value, start)) || (event.key === 'ArrowLeft' && start === 0);
    const toNext = (event.key === 'ArrowDown' && onLastLine(value, start)) || (event.key === 'ArrowRight' && start === value.length);
    if (toPrevious && previous) {
      event.preventDefault();
      const length = previous.to - previous.from;
      activate(previous, length, length, true);
    } else if (toNext && next) {
      event.preventDefault();
      activate(next, 0, 0, true);
    }
  };

  const onBlur = () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    // Checked after the focus change settles: switching blocks refocuses the editor,
    // and when the whole window loses focus the textarea stays the active element.
    blurTimer.current = setTimeout(() => {
      blurTimer.current = null;
      const area = areaRef.current;
      if (area && document.activeElement !== area) setAnchor(null);
    }, 0);
  };

  const onBlockMouseDown = (event: MouseEvent<HTMLDivElement>, seg: Segment) => {
    if (event.button !== 0) return;
    // Ctrl/Cmd+click follows a link, as in Typora; a plain click edits the block.
    if ((event.ctrlKey || event.metaKey) && (event.target as Element).closest('a.md-link')) return;
    event.preventDefault();
    const source = text.slice(seg.from, seg.to);
    const prefix = renderedPrefix(event.currentTarget, event.clientX, event.clientY);
    const offset = prefix === null ? source.length : sourceOffsetFor(source, prefix);
    activate(seg, offset, offset, true);
  };

  // Clicking the empty space below the last block continues editing at the end.
  const onPaneMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    event.preventDefault();
    const last = segments[segments.length - 1]!;
    const length = last.to - last.from;
    activate(last, length, length, true);
  };

  // Keyed by content so editing one block never remounts the others (or re-reads their images).
  const keys = useMemo(() => {
    const seen = new Map<string, number>();
    return segments.map((seg) => {
      const slice = text.slice(seg.from, seg.to);
      const count = seen.get(slice) ?? 0;
      seen.set(slice, count + 1);
      return `${count}\u0000${slice}`;
    });
  }, [segments, text]);

  return (
    <div className="live-pane" ref={paneRef} data-testid="live-view" aria-label="即时排版" onMouseDown={onPaneMouseDown}>
      <div className="live-doc" onMouseDown={onPaneMouseDown}>
        {segments.map((seg, index) => {
          const slice = text.slice(seg.from, seg.to);
          if (index === editingIndex) {
            return (
              <textarea
                key="live-source" ref={areaRef} className="live-source" aria-label="当前段落源码" spellCheck={false} rows={1}
                value={slice} data-from={seg.from} onChange={onChange} onKeyDown={onKeyDown} onBlur={onBlur} onCompositionStart={onCompositionStart}
                onSelect={(event) => onCaret(seg.from + event.currentTarget.selectionStart)}
              />
            );
          }
          return (
            <div key={keys[index]} className="live-block" data-from={seg.from} onMouseDown={(event) => onBlockMouseDown(event, seg)}>
              <MarkdownPreview embedded source={slice} onLink={onLink} documentPath={documentPath} readImage={readImage} />
            </div>
          );
        })}
      </div>
    </div>
  );
}
