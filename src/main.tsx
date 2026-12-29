import { StrictMode, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  AppInfo, Draft, DraftSummary, FileErrorCode, LineEnding, OpenedDocument, Result, Settings, Theme, TreeNode, WorkspaceTree,
} from './shared/desktop-api';
import { AUTOSAVE_DELAY_MS, DRAFT_DELAY_MS, MAX_RECENT_FILES } from './shared/limits';
import {
  baseName, countFiles, filePaths, filterTree, isWithin, matchesQuery, parentOf, removeRecent, renameRecent, replacePrefix, touchRecent,
} from './workspace-model';
import { slugify } from './markdown';
import { MarkdownPreview } from './preview';
import type { LinkRequest } from './preview';
import { outlineOf } from './editing';
import type { Edit, OutlineItem } from './editing';
import { FindBar, OutlinePanel, handleFormatKey, historyKey, revealOffset } from './writing';
import { LiveEditor } from './live';
import type { LiveHandle } from './live';
import { classify, createHistory, interrupt, record, redo, undo } from './history';
import type { ChangeKind } from './history';
import './styles.css';

class DesktopError extends Error {
  constructor(readonly code: FileErrorCode, message: string) {
    super(message);
    this.name = 'DesktopError';
  }
}

async function unwrap<T>(pending: Promise<Result<T>>): Promise<T> {
  const result = await pending;
  if (!result.ok) throw new DesktopError(result.code, result.message);
  return result.value;
}

const describe = (error: unknown): string => (error instanceof DesktopError ? error.message : '桌面请求失败，请重试');
const isCode = (error: unknown, code: FileErrorCode): boolean => error instanceof DesktopError && error.code === code;
const formatTime = (ms: number): string => new Date(ms).toLocaleString('zh-CN', { hour12: false });

interface OpenDoc {
  path: string;
  /** Text as last read from or written to disk; the editor is dirty while it differs. */
  savedText: string;
  /** Disk version the edits are based on. Sent as expectedHash so external edits are never overwritten silently. */
  baseHash: string | null;
  eol: LineEnding;
  bom: boolean;
}

const docFrom = (opened: OpenedDocument): OpenDoc => ({
  path: opened.path, savedText: opened.content, baseHash: opened.version.hash, eol: opened.eol, bom: opened.bom,
});

interface Choice { id: string; label: string; tone?: 'primary' | 'danger' }
interface PromptSpec { testId: string; title: string; body?: string; input?: string; choices: Choice[] }
interface Answer { choice: string; value: string }
interface ActivePrompt extends PromptSpec { id: number; resolve: (answer: Answer) => void }
type Notice = { tone: 'info' | 'warn' | 'error'; text: string } | null;
type SaveOutcome = { kind: 'saved' } | { kind: 'conflict'; message: string } | { kind: 'failed' };

const CANCEL: Choice = { id: 'cancel', label: '取消' };
type ViewMode = 'live' | 'edit' | 'split' | 'preview';
const VIEW_MODES: ReadonlyArray<[ViewMode, string, string]> = [
  ['live', '即时', '即时排版：光标所在段落显示源码，其余段落显示排版'],
  ['edit', '编辑', '源码编辑'],
  ['split', '分栏', '源码与预览分栏'],
  ['preview', '预览', '只看预览'],
];
const nextView = (view: ViewMode): ViewMode => {
  const index = VIEW_MODES.findIndex(([mode]) => mode === view);
  return VIEW_MODES[(index + 1) % VIEW_MODES.length]![0];
};
// Stable across renders so preview images are not re-read on every keystroke.
const readLocalImage = (target: string) => window.desktop.readImage(target);
const shorten = (value: string): string => (value.length > 120 ? `${value.slice(0, 117)}…` : value);

const THEME_OPTIONS: ReadonlyArray<[Theme, string]> = [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']];
const darkQuery = (): MediaQueryList | null => (typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null);

const MIXED_EOL_WARNING = '该文件混用了多种换行符：编辑器统一显示为 LF，保存时将写为 LF。';

function App() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [tree, setTree] = useState<WorkspaceTree | null>(null);
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<TreeNode | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [doc, setDocState] = useState<OpenDoc | null>(null);
  const [text, setTextState] = useState('');
  const [autosave, setAutosave] = useState(false);
  const [theme, setTheme] = useState<Theme>('system');
  const [systemDark, setSystemDark] = useState(() => darkQuery()?.matches ?? false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  /** null while closed; otherwise whether the replace row is shown. */
  const [find, setFind] = useState<{ replace: boolean; token: number } | null>(null);
  const [caret, setCaret] = useState(0);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const liveRef = useRef<LiveHandle>(null);
  /** Undo/redo of the whole document, shared by every view (see history.ts). */
  const historyRef = useRef(createHistory(''));
  /** Selection the source textarea takes after the next render (undo/redo, live-view replace). */
  const pendingSelection = useRef<[number, number] | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [prompt, setPrompt] = useState<ActivePrompt | null>(null);
  const [view, setView] = useState<ViewMode>('live');
  /** Files the user opened, created or saved here; the sidebar lists only these by default. */
  const [recent, setRecentState] = useState<readonly string[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const recentRef = useRef<readonly string[]>([]);
  const recentChain = useRef<Promise<void>>(Promise.resolve());
  // The preview re-parses on a deferred copy so typing never waits for rendering.
  const previewText = useDeferredValue(text);
  const previewRef = useRef<HTMLDivElement>(null);

  // The preview never navigates: anchors scroll inside it, everything else only explains itself.
  const followLink = useCallback(({ kind, href }: LinkRequest) => {
    if (kind === 'anchor') {
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch { /* keep the raw fragment */ }
      const pane = previewRef.current;
      const find = (value: string) => (value ? pane?.querySelector(`[id="${CSS.escape(value)}"]`) : null);
      const target = find(id) ?? find(slugify(id));
      if (target) target.scrollIntoView({ block: 'start' });
      else setNotice({ tone: 'warn', text: `文档中没有对应的标题：${shorten(href)}` });
    } else if (kind === 'blocked') {
      setNotice({ tone: 'warn', text: `已拦截不安全的链接：${shorten(href)}` });
    } else if (kind === 'external') {
      setNotice({ tone: 'info', text: `外部链接不会在应用内打开：${shorten(href)}` });
    } else {
      setNotice({ tone: 'info', text: `预览中暂不支持打开本地链接：${shorten(href)}` });
    }
  }, []);

  // Async flows read these refs. They are written together with the state, so they
  // are never a render behind when a flow continues after an await.
  const docRef = useRef<OpenDoc | null>(null);
  const textRef = useRef('');
  const promptOpen = useRef(false);
  const promptCounter = useRef(0);
  const inflightSave = useRef<Promise<SaveOutcome> | null>(null);
  const autosavePaused = useRef(false);
  const draftChain = useRef<Promise<unknown>>(Promise.resolve());
  const draftStored = useRef(false);

  const setDoc = (next: OpenDoc | null) => { docRef.current = next; setDocState(next); };
  const setText = (next: string) => { textRef.current = next; setTextState(next); };
  /** A user edit: becomes (part of) an undo step. */
  const editText = (next: string, kind: ChangeKind) => {
    record(historyRef.current, next, kind, Date.now());
    setText(next);
  };
  const isDirty = () => docRef.current !== null && textRef.current !== docRef.current.savedText;
  const dirty = doc !== null && text !== doc.savedText;

  /** Undo/redo for every view: restores the document text and puts the caret at the restored change. */
  const runHistory = (command: 'undo' | 'redo') => {
    const restored = command === 'undo' ? undo(historyRef.current) : redo(historyRef.current);
    if (!restored) return;
    setText(restored.text);
    setCaret(restored.caret);
    if (view === 'live') liveRef.current?.reveal(restored.caret, restored.caret, true);
    else pendingSelection.current = [restored.caret, restored.caret];
  };
  /** A find/replace edit made without the source textarea (the live view). */
  const applyDocEdit = (edit: Edit) => {
    const current = textRef.current;
    editText(current.slice(0, edit.from) + edit.insert + current.slice(edit.to), 'other');
    liveRef.current?.reveal(edit.selStart, edit.selEnd, false);
  };
  /** Shows a find match in the live view: its block opens as source with the match selected. */
  const revealInLive = (from: number, to: number) => { liveRef.current?.reveal(from, to, false); setCaret(from); };

  // Applies the selection undo/redo asked for once the source textarea shows the restored text.
  useLayoutEffect(() => {
    const selection = pendingSelection.current;
    const area = editorRef.current;
    if (!selection || !area) return;
    pendingSelection.current = null;
    if (area.hidden) return;
    area.focus({ preventScroll: true });
    area.setSelectionRange(selection[0], selection[1]);
    revealOffset(area, selection[0], selection[1] - selection[0]);
  });

  const ask = (spec: PromptSpec) => new Promise<Answer>((resolve) => {
    promptOpen.current = true;
    promptCounter.current += 1;
    setPrompt({
      ...spec,
      id: promptCounter.current,
      resolve: (answer) => { promptOpen.current = false; setPrompt(null); resolve(answer); },
    });
  });

  const refreshDrafts = async () => {
    try { setDrafts(await unwrap(window.desktop.listDrafts())); } catch { /* The list is advisory only. */ }
  };

  /** Updates the list at once and persists it in order, so the stored list never goes back in time. */
  const updateRecent = (change: (list: readonly string[]) => readonly string[]) => {
    const next = change(recentRef.current);
    if (next.length === recentRef.current.length && next.every((item, index) => item === recentRef.current[index])) return;
    recentRef.current = next;
    setRecentState(next);
    recentChain.current = recentChain.current
      .then(() => unwrap(window.desktop.setRecentFiles([...next])))
      .then(() => undefined, () => undefined); // Advisory: the in-memory list still works this session.
  };
  const touch = (path: string) => updateRecent((list) => touchRecent(list, path, MAX_RECENT_FILES));

  const refreshTree = async () => {
    try { setTree(await unwrap(window.desktop.readTree())); } catch (error) {
      setNotice({ tone: 'error', text: `无法读取文件夹：${describe(error)}` });
    }
  };

  /** Draft writes and deletions run strictly in order, so a late write never resurrects a discarded draft. */
  const queueDraft = (operation: () => Promise<void>): Promise<void> => {
    const next = draftChain.current.then(operation);
    draftChain.current = next.catch(() => undefined);
    return next;
  };

  const discardDraft = (path: string) => queueDraft(async () => {
    draftStored.current = false;
    await unwrap(window.desktop.discardDraft(path));
    await refreshDrafts();
  }).catch(() => undefined);

  const showDoc = (next: OpenDoc, content: string) => {
    autosavePaused.current = false;
    setDoc(next);
    setText(content);
    historyRef.current = createHistory(content);
    touch(next.path);
    setNotice(next.eol === 'mixed' ? { tone: 'warn', text: MIXED_EOL_WARNING } : null);
  };

  const reloadFromDisk = async (path: string): Promise<boolean> => {
    try {
      const opened = await unwrap(window.desktop.readFile(path));
      await discardDraft(path);
      showDoc(docFrom(opened), opened.content);
      return true;
    } catch (error) {
      setNotice({ tone: 'error', text: `无法载入磁盘版本：${describe(error)}` });
      return false;
    }
  };

  const writeOnce = async (overwrite: boolean): Promise<SaveOutcome> => {
    const current = docRef.current;
    if (!current) return { kind: 'saved' };
    const content = textRef.current;
    const eol: LineEnding = current.eol === 'mixed' ? 'lf' : current.eol;
    setSaving(true);
    try {
      const version = await unwrap(window.desktop.saveFile({
        path: current.path, content, expectedHash: current.baseHash, eol, bom: current.bom, overwrite,
      }));
      const latest = docRef.current;
      if (latest && latest.path === current.path) {
        setDoc({ ...latest, savedText: content, baseHash: version.hash, eol });
        if (textRef.current === content) await discardDraft(current.path);
      }
      touch(current.path);
      setNotice({ tone: 'info', text: `已保存 ${baseName(current.path)}` });
      return { kind: 'saved' };
    } catch (error) {
      if (isCode(error, 'conflict')) return { kind: 'conflict', message: describe(error) };
      // The text and the dirty state stay untouched; the draft keeps protecting the edits.
      setNotice({ tone: 'error', text: `保存失败：${describe(error)}。修改仍保留在编辑器中。` });
      return { kind: 'failed' };
    } finally {
      setSaving(false);
    }
  };

  const write = (overwrite: boolean): Promise<SaveOutcome> => {
    const pending = writeOnce(overwrite).finally(() => {
      if (inflightSave.current === pending) inflightSave.current = null;
    });
    inflightSave.current = pending;
    return pending;
  };

  const resolveConflict = async (message: string): Promise<boolean> => {
    const current = docRef.current;
    if (!current) return true;
    const answer = await ask({
      testId: 'conflict-dialog',
      title: '磁盘文件已变化',
      body: `${message}。为避免静默覆盖，请选择如何处理“${baseName(current.path)}”。`,
      choices: [
        { id: 'overwrite', label: '用编辑器内容覆盖', tone: 'danger' },
        { id: 'reload', label: '载入磁盘版本，放弃修改' },
        CANCEL,
      ],
    });
    if (answer.choice === 'overwrite') return (await write(true)).kind === 'saved';
    if (answer.choice === 'reload') return reloadFromDisk(current.path);
    autosavePaused.current = true;
    setNotice({ tone: 'error', text: '未保存：磁盘文件已被修改。修改仍保留在编辑器中，自动保存已暂停。' });
    return false;
  };

  const save = async (): Promise<boolean> => {
    while (inflightSave.current) await inflightSave.current;
    if (!docRef.current) return true;
    const outcome = await write(false);
    if (outcome.kind === 'conflict') return resolveConflict(outcome.message);
    return outcome.kind === 'saved';
  };

  const manualSave = async () => {
    if (promptOpen.current || !docRef.current) return;
    autosavePaused.current = false;
    await save();
  };

  /** Save / don't save / cancel before anything replaces the open document. */
  const guard = async (action: string): Promise<boolean> => {
    while (inflightSave.current) await inflightSave.current;
    const current = docRef.current;
    if (!current || !isDirty()) return true;
    const answer = await ask({
      testId: 'unsaved-dialog',
      title: '有未保存的修改',
      body: `“${baseName(current.path)}”有未保存的修改，${action}前是否保存？`,
      choices: [{ id: 'save', label: '保存', tone: 'primary' }, { id: 'discard', label: '不保存', tone: 'danger' }, CANCEL],
    });
    if (answer.choice === 'save') return save();
    if (answer.choice === 'discard') {
      // Recorded as an undo step so "不保存" in a still-open document can be undone.
      editText(current.savedText, 'other');
      await discardDraft(current.path);
      return true;
    }
    return false;
  };

  const openFile = async (path: string) => {
    if (docRef.current?.path === path) return;
    if (!(await guard('打开其他文件'))) return;
    let opened: OpenedDocument | null = null;
    let readError: unknown = null;
    try { opened = await unwrap(window.desktop.readFile(path)); } catch (error) { readError = error; }
    let draft: Draft | null = null;
    try { draft = await unwrap(window.desktop.readDraft(path)); } catch { draft = null; }

    if (!opened) {
      if (!draft || !isCode(readError, 'not-found')) {
        setNotice({ tone: 'error', text: `无法打开：${describe(readError)}` });
        return;
      }
      const answer = await ask({
        testId: 'draft-dialog',
        title: '发现恢复草稿',
        body: `原文件已不存在。草稿保存于 ${formatTime(draft.savedAt)}，恢复后保存会重新创建该文件。`,
        choices: [{ id: 'recover', label: '恢复草稿', tone: 'primary' }, { id: 'discard', label: '丢弃草稿', tone: 'danger' }, CANCEL],
      });
      if (answer.choice === 'discard') await discardDraft(path);
      if (answer.choice !== 'recover') return;
      draftStored.current = true;
      showDoc({ path, savedText: '', baseHash: null, eol: 'lf', bom: false }, draft.content);
      return;
    }

    if (draft && draft.content !== opened.content) {
      const stale = draft.baseHash !== opened.version.hash;
      const answer = await ask({
        testId: 'draft-dialog',
        title: '发现恢复草稿',
        body: `“${baseName(path)}”有一份保存于 ${formatTime(draft.savedAt)} 的未保存草稿。` +
          (stale ? '草稿之后磁盘文件已被修改，恢复后保存时会请你处理冲突。' : ''),
        choices: [{ id: 'recover', label: '恢复草稿', tone: 'primary' }, { id: 'discard', label: '丢弃草稿', tone: 'danger' }, CANCEL],
      });
      if (answer.choice === 'recover') {
        draftStored.current = true;
        showDoc({ ...docFrom(opened), baseHash: draft.baseHash }, draft.content);
        return;
      }
      if (answer.choice !== 'discard') return;
      await discardDraft(path);
    } else if (draft) {
      await discardDraft(path); // Identical to the disk content: nothing to recover.
    }
    draftStored.current = false;
    showDoc(docFrom(opened), opened.content);
  };

  const applyTree = async (next: WorkspaceTree) => {
      await draftChain.current;
      let stored: readonly string[] = [];
      try { stored = await unwrap(window.desktop.getRecentFiles()); } catch { stored = []; }
      recentRef.current = stored;
      setRecentState(stored);
      setDoc(null);
      setText('');
      setTree(next);
      setSelected(null);
      setQuery('');
      setCollapsed(new Set());
      draftStored.current = false;
      setNotice(next.truncated ? { tone: 'warn', text: `文件夹内容过多，仅显示前 ${next.entries} 项` } : null);
      await refreshDrafts();
  };

  const openFolder = async () => {
    // The main process switches folders as soon as one is picked, so resolve edits first.
    if (!(await guard('切换文件夹'))) return;
    await recentChain.current;
    try {
      const next = await unwrap(window.desktop.openWorkspace());
      if (!next) return; // Cancelled: nothing changed.
      await applyTree(next);
    } catch (error) {
      setNotice({ tone: 'error', text: `无法打开文件夹：${describe(error)}` });
    }
  };

  const openSingleFile = async () => {
    if (!(await guard('打开其他文件'))) return;
    await recentChain.current;
    let picked: { tree: WorkspaceTree; path: string } | null;
    try {
      picked = await unwrap(window.desktop.openMarkdownFile());
    } catch (error) {
      setNotice({ tone: 'error', text: `无法打开文件：${describe(error)}` });
      return;
    }
    if (!picked) return; // Cancelled: nothing changed.
    await applyTree(picked.tree);
    await openFile(picked.path);
  };

  const createParent = (): string => {
    if (!selected) return '';
    return selected.kind === 'directory' ? selected.path : parentOf(selected.path);
  };

  const create = async (kind: 'file' | 'directory') => {
    if (!tree) return;
    const parent = createParent();
    const answer = await ask({
      testId: 'name-dialog',
      title: kind === 'file' ? '新建 Markdown 文件' : '新建文件夹',
      body: `位置：${parent || tree.rootName}${kind === 'file' ? '（未写扩展名时自动添加 .md）' : ''}`,
      input: '',
      choices: [{ id: 'confirm', label: '创建', tone: 'primary' }, CANCEL],
    });
    if (answer.choice !== 'confirm') return;
    try {
      const created = await unwrap(kind === 'file'
        ? window.desktop.createFile(parent, answer.value)
        : window.desktop.createDirectory(parent, answer.value));
      setCollapsed((previous) => { const next = new Set(previous); next.delete(parent); return next; });
      await refreshTree();
      setSelected({ name: baseName(created), path: created, kind });
      setNotice({ tone: 'info', text: `已创建 ${created}` });
      if (kind === 'file') await openFile(created);
    } catch (error) {
      setNotice({ tone: 'error', text: `创建失败：${describe(error)}` });
    }
  };

  const rename = async () => {
    const target = selected;
    if (!target) return;
    const current = docRef.current;
    if (current && isWithin(current.path, target.path) && !(await guard('重命名'))) return;
    const answer = await ask({
      testId: 'name-dialog',
      title: target.kind === 'file' ? '重命名文件' : '重命名文件夹',
      body: `当前名称：${target.name}`,
      input: target.name,
      choices: [{ id: 'confirm', label: '重命名', tone: 'primary' }, CANCEL],
    });
    if (answer.choice !== 'confirm' || answer.value === target.name) return;
    try {
      const renamed = await unwrap(window.desktop.renameEntry(target.path, answer.value));
      const latest = docRef.current;
      if (latest && isWithin(latest.path, target.path)) {
        setDoc({ ...latest, path: replacePrefix(latest.path, target.path, renamed) });
      }
      updateRecent((list) => renameRecent(list, target.path, renamed));
      setSelected({ ...target, name: baseName(renamed), path: renamed });
      await refreshTree();
      setNotice({ tone: 'info', text: `已重命名为 ${baseName(renamed)}` });
    } catch (error) {
      setNotice({ tone: 'error', text: `重命名失败：${describe(error)}` });
    }
  };

  const trash = async () => {
    const target = selected;
    if (!target) return;
    const answer = await ask({
      testId: 'trash-dialog',
      title: '移入回收站',
      body: `确定将“${target.name}”${target.kind === 'directory' ? '及其中的全部内容' : ''}移入系统回收站吗？之后可从回收站还原。`,
      choices: [{ id: 'trash', label: '移入回收站', tone: 'danger' }, CANCEL],
    });
    if (answer.choice !== 'trash') return;
    const current = docRef.current;
    const affectsDoc = current !== null && isWithin(current.path, target.path);
    if (affectsDoc && !(await guard('移入回收站'))) return;
    try {
      await unwrap(window.desktop.trashEntry(target.path));
      if (affectsDoc) { setDoc(null); setText(''); }
      updateRecent((list) => removeRecent(list, target.path));
      setSelected(null);
      await refreshTree();
      setNotice({ tone: 'info', text: `已将 ${target.name} 移入回收站` });
    } catch (error) {
      setNotice({ tone: 'error', text: `移入回收站失败：${describe(error)}` });
    }
  };

  const settingsRef = useRef<Settings>({ autosave: false, theme: 'system' });
  const applySettings = (settings: Settings) => {
    settingsRef.current = settings;
    setAutosave(settings.autosave);
    setTheme(settings.theme);
  };
  const updateSettings = async (patch: Partial<Settings>) => {
    // Optimistic, so the control reflects the click at once; rolled back if persisting fails.
    const previous = settingsRef.current;
    applySettings({ ...previous, ...patch });
    try {
      applySettings(await unwrap(window.desktop.setSettings(settingsRef.current)));
    } catch (error) {
      applySettings(previous);
      setNotice({ tone: 'error', text: `设置未保存：${describe(error)}` });
    }
  };
  const toggleAutosave = (value: boolean) => {
    autosavePaused.current = false;
    return updateSettings({ autosave: value });
  };

  const openFind = (replace: boolean) => {
    if (!docRef.current) return;
    // Find works on the source text, so a preview-only view switches to split.
    setView((current) => (current === 'preview' ? 'split' : current));
    setFind((previous) => ({ replace: replace || (previous?.replace ?? false), token: (previous?.token ?? 0) + 1 }));
  };
  const closeFind = () => {
    setFind(null);
    if (view === 'live') liveRef.current?.reveal(caret, caret, true);
    else editorRef.current?.focus();
  };

  const jumpTo = (item: OutlineItem, index: number) => {
    if (view === 'live') {
      // Scroll to the rendered heading without opening it for editing.
      setCaret(item.offset);
      const blocks = Array.from(previewRef.current?.querySelectorAll<HTMLElement>('[data-from]') ?? []);
      const target = blocks.filter((block) => Number(block.dataset.from) <= item.offset).pop();
      target?.scrollIntoView({ block: 'start' });
      return;
    }
    const area = editorRef.current;
    if (area && view !== 'preview') revealOffset(area, item.offset);
    setCaret(item.offset);
    const pane = previewRef.current;
    const heading = pane?.querySelectorAll(':scope > .markdown-body > :is(h1, h2, h3, h4, h5, h6)')[index];
    heading?.scrollIntoView({ block: 'start' });
  };

  /** On focus, pick up external changes: reload a clean document, warn about a dirty one. */
  const checkDisk = async () => {
    if (!tree || promptOpen.current) return;
    await refreshTree();
    const current = docRef.current;
    if (!current || inflightSave.current) return;
    try {
      const version = await unwrap(window.desktop.statFile(current.path));
      if (docRef.current !== current || (version ? version.hash : null) === current.baseHash) return;
      if (version && !isDirty()) {
        if (await reloadFromDisk(current.path)) setNotice({ tone: 'info', text: '已载入磁盘上的外部修改' });
      } else {
        setNotice({
          tone: 'warn',
          text: `${version ? '磁盘上的文件已被其他程序修改' : '磁盘上的文件已被删除或移动'}，保存时会请你选择如何处理。`,
        });
      }
    } catch { /* A failed check changes nothing. */ }
  };

  const handleClose = async () => {
    if (promptOpen.current) return;
    if (!(await guard('关闭窗口'))) return;
    await draftChain.current;
    await window.desktop.confirmClose();
  };

  const actions = useRef({ handleClose, checkDisk, manualSave, openFind });
  actions.current = { handleClose, checkDisk, manualSave, openFind };

  useEffect(() => {
    let active = true;
    window.desktop.getAppInfo().then(
      (value) => { if (active) setInfo(value); },
      () => { if (active) setFailed(true); },
    );
    unwrap(window.desktop.getSettings()).then(
      (settings) => { if (active) applySettings(settings); },
      () => undefined,
    );
    return () => { active = false; };
  }, []);

  useEffect(() => window.desktop.onCloseRequest(() => { void actions.current.handleClose(); }), []);

  useEffect(() => {
    const onFocus = () => { void actions.current.checkDisk(); };
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void actions.current.manualSave();
      } else if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key === '\\') {
        // Ctrl/Cmd+\ shows or hides the sidebar.
        event.preventDefault();
        setSidebarOpen((open) => !open);
      } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && (event.key.toLowerCase() === 'f' || event.code === 'KeyF')) {
        // Ctrl/Cmd+F finds; Ctrl/Cmd+Alt+F (or Ctrl+H) also opens replace.
        event.preventDefault();
        actions.current.openFind(event.altKey);
      } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'h') {
        event.preventDefault();
        actions.current.openFind(true);
      } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'o') {
        // Ctrl/Cmd+Shift+O shows or hides the outline.
        event.preventDefault();
        setOutlineOpen((open) => !open);
      } else if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key === '/') {
        // Ctrl/Cmd+/ cycles 即时 → 编辑 → 分栏 → 预览, like Typora's source-mode toggle.
        event.preventDefault();
        setView(nextView);
      }
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // The resolved theme lives on <html> so the whole window, dialogs included, follows it.
  useEffect(() => {
    const query = darkQuery();
    if (!query) return undefined;
    const onChange = () => setSystemDark(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  const resolvedTheme = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme;
  useEffect(() => { document.documentElement.dataset.theme = resolvedTheme; }, [resolvedTheme]);

  // The find bar and caret belong to one document.
  useEffect(() => { setFind(null); setCaret(0); }, [doc?.path]);

  const outline = useMemo(() => (outlineOpen ? outlineOf(previewText) : []), [outlineOpen, previewText]);

  // The main process only holds a window open for close protection while this is true.
  useEffect(() => { window.desktop.setDirty(dirty).catch(() => undefined); }, [dirty]);

  // Independent recovery draft, written shortly after typing stops.
  useEffect(() => {
    if (!doc) return;
    if (text === doc.savedText) {
      if (draftStored.current) void discardDraft(doc.path);
      return;
    }
    const { path, baseHash } = doc;
    const timer = setTimeout(() => {
      queueDraft(async () => {
        // Re-checked when the write actually runs: a save or discard may have happened meanwhile.
        if (docRef.current?.path !== path || !isDirty()) return;
        await unwrap(window.desktop.saveDraft(path, textRef.current, baseHash));
        if (!draftStored.current) { draftStored.current = true; await refreshDrafts(); }
      }).catch((error: unknown) => setNotice({ tone: 'error', text: `恢复草稿未写入：${describe(error)}` }));
    }, DRAFT_DELAY_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- helpers read refs only.
  }, [doc, text]);

  useEffect(() => {
    if (!autosave || !dirty) return;
    const timer = setTimeout(() => {
      if (promptOpen.current || autosavePaused.current || inflightSave.current || !isDirty()) return;
      void save();
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- helpers read refs only.
  }, [autosave, dirty, text]);

  const searching = query.trim() !== '';
  const visible = useMemo(() => (tree ? filterTree(tree.nodes, query) : []), [tree, query]);
  const draftPaths = useMemo(() => new Set(drafts.map((draft) => draft.path)), [drafts]);
  const existing = useMemo(() => (tree ? filePaths(tree.nodes) : new Set<string>()), [tree]);
  // Entries whose file vanished outside the app are hidden (unless a draft still holds their text).
  const recentFiles = useMemo(
    () => recent.filter((path) => tree?.truncated || existing.has(path) || draftPaths.has(path)),
    [recent, tree, existing, draftPaths],
  );
  const recentVisible = useMemo(() => recentFiles.filter((path) => matchesQuery(path, query)), [recentFiles, query]);

  const renderRecent = (paths: readonly string[]): ReactNode => (
    <ul className="tree-list recent-list">
      {paths.map((path) => {
        const classes = ['tree-item', 'file',
          selected?.path === path ? 'selected' : '', doc?.path === path ? 'current' : ''].filter(Boolean).join(' ');
        const folder = parentOf(path);
        return (
          <li key={path}>
            <button
              type="button" className={classes} title={path} data-path={path} data-kind="file"
              aria-current={doc?.path === path ? 'page' : undefined}
              onClick={() => onNode({ name: baseName(path), path, kind: 'file' })}
            >
              <span className="tree-icon" aria-hidden="true">·</span>
              <span className="tree-name">{baseName(path)}</span>
              {folder && <span className="tree-hint">{folder}</span>}
              {draftPaths.has(path) && <span className="draft-badge">草稿</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );

  const onNode = (node: TreeNode) => {
    setSelected(node);
    if (node.kind === 'file') { void openFile(node.path); return; }
    if (searching) return;
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(node.path)) next.delete(node.path); else next.add(node.path);
      return next;
    });
  };

  const renderNodes = (nodes: readonly TreeNode[]): ReactNode => (
    <ul className="tree-list">
      {nodes.map((node) => {
        const open = node.kind === 'directory' && (searching || !collapsed.has(node.path));
        const classes = ['tree-item', node.kind,
          selected?.path === node.path ? 'selected' : '', doc?.path === node.path ? 'current' : ''].filter(Boolean).join(' ');
        return (
          <li key={node.path}>
            <button
              type="button" className={classes} title={node.path} data-path={node.path} data-kind={node.kind}
              aria-current={doc?.path === node.path ? 'page' : undefined}
              aria-expanded={node.kind === 'directory' ? open : undefined}
              onClick={() => onNode(node)}
            >
              <span className="tree-icon" aria-hidden="true">{node.kind === 'directory' ? (open ? '▾' : '▸') : '·'}</span>
              <span className="tree-name">{node.name}</span>
              {draftPaths.has(node.path) && <span className="draft-badge">草稿</span>}
            </button>
            {open && node.children && node.children.length > 0 && renderNodes(node.children)}
          </li>
        );
      })}
    </ul>
  );

  const encodingLabel = doc
    ? `UTF-8${doc.bom ? ' BOM' : ''} · ${doc.eol === 'crlf' ? 'CRLF' : doc.eol === 'mixed' ? '混合换行→LF' : 'LF'}`
    : '';

  return (
    <div className="desktop-shell">
      <aside className={sidebarOpen ? 'sidebar' : 'sidebar collapsed'} aria-label="文件侧边栏" data-testid="sidebar">
        <button
          type="button" className="sidebar-toggle" aria-expanded={sidebarOpen}
          aria-label={sidebarOpen ? '收起侧边栏' : '展开侧边栏'} title={`${sidebarOpen ? '收起' : '展开'}侧边栏（Ctrl/⌘+\\）`}
          onClick={() => setSidebarOpen((open) => !open)}
        >{sidebarOpen ? '«' : '»'}</button>
        {sidebarOpen && (<>
        <div className="brand"><span className="brand-mark" aria-hidden="true">墨</span><div>墨页<small>留一页，给想法。</small></div></div>
        <div className="section-heading">
          文件空间{tree && <span className="root-name" title={tree.rootName} data-testid="root-name">{tree.rootName}</span>}
        </div>
        <div className="open-actions">
          <button type="button" className="open-folder" onClick={() => void openFolder()}>{tree ? '切换文件夹' : '打开文件夹'}</button>
          <button type="button" className="open-folder" onClick={() => void openSingleFile()}>打开文件</button>
        </div>
        {tree ? (
          <>
            <input
              className="search" type="search" placeholder="按文件名搜索" aria-label="按文件名搜索"
              value={query} onChange={(event) => setQuery(event.target.value)}
            />
            <div className="tree-actions" role="toolbar" aria-label="文件操作">
              <button type="button" onClick={() => void create('file')}>新建文件</button>
              <button type="button" onClick={() => void create('directory')}>新建文件夹</button>
              <button type="button" disabled={!selected} onClick={() => void rename()}>重命名</button>
              <button type="button" className="danger" disabled={!selected} onClick={() => void trash()}>删除</button>
            </div>
            <div className="list-switch" role="group" aria-label="侧边栏显示范围">
              <button type="button" aria-pressed={!showAll} onClick={() => setShowAll(false)}>最近文件</button>
              <button type="button" aria-pressed={showAll} onClick={() => setShowAll(true)}>全部文件</button>
            </div>
            {showAll ? (
              <nav className="tree" aria-label="Markdown 文件树">
                {visible.length > 0 ? renderNodes(visible)
                  : <p className="tree-empty">{searching ? '没有匹配的文件' : '此文件夹中还没有 Markdown 文件'}</p>}
              </nav>
            ) : (
              <nav className="tree" aria-label="最近文件">
                {recentVisible.length > 0 ? renderRecent(recentVisible) : (
                  <p className="tree-empty">
                    {searching ? '最近文件中没有匹配项' : '还没有打开或编辑过的文件。可新建文件、点“打开文件”，或切换到“全部文件”。'}
                  </p>
                )}
              </nav>
            )}
            {drafts.length > 0 && (
              <section className="drafts" aria-label="恢复草稿">
                <h3>待处理的恢复草稿</h3>
                <ul>
                  {drafts.map((draft) => (
                    <li key={draft.path}>
                      <button type="button" data-draft={draft.path} title={`保存于 ${formatTime(draft.savedAt)}`} onClick={() => void openFile(draft.path)}>
                        {draft.path}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <p className="sidebar-note" data-testid="tree-summary">
              {showAll
                ? (searching ? `找到 ${countFiles(visible)} 个文件` : `${countFiles(tree.nodes)} 个 Markdown 文件`)
                : (searching ? `找到 ${recentVisible.length} 个文件` : `最近 ${recentFiles.length} 个文件 · 共 ${countFiles(tree.nodes)} 个`)}
              {tree.truncated ? ' · 仅显示部分' : ''}
            </p>
          </>
        ) : (
          <div className="folder-empty">
            <span className="folder-icon" aria-hidden="true">▱</span>
            <p>尚未打开文件夹</p>
            <span>只读写你选择的文件夹中的 .md / .markdown 文件</span>
          </div>
        )}
        </>)}
      </aside>
      <div className="workspace">
        <header className="topbar" aria-label="文档工具栏">
          <div className="document-label">
            <span className={dirty ? 'document-dot dirty' : 'document-dot'} aria-hidden="true" />
            <span data-testid="document-path">{doc ? doc.path : '未打开文档'}</span>
          </div>
          <div className="toolbar">
            <div className="view-switch" role="group" aria-label="视图模式">
              {VIEW_MODES.map(([mode, label, hint]) => (
                <button
                  key={mode} type="button" aria-pressed={view === mode} className={view === mode ? 'active' : undefined}
                  disabled={!doc} title={`${hint}（Ctrl/Cmd+/ 切换）`} onClick={() => setView(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="tool-group" role="group" aria-label="写作工具">
              <button type="button" aria-pressed={outlineOpen} disabled={!doc} title="大纲（Ctrl/Cmd+Shift+O）" onClick={() => setOutlineOpen((open) => !open)}>大纲</button>
              <button type="button" aria-pressed={find !== null} disabled={!doc} title="查找替换（Ctrl/Cmd+F）" onClick={() => (find ? closeFind() : openFind(false))}>查找</button>
              <button type="button" disabled={!doc || view === 'preview'} title="撤销（Ctrl/Cmd+Z）" aria-label="撤销" onMouseDown={(event) => event.preventDefault()} onClick={() => runHistory('undo')}>↶</button>
              <button type="button" disabled={!doc || view === 'preview'} title="重做（Ctrl+Y / Cmd+Shift+Z）" aria-label="重做" onMouseDown={(event) => event.preventDefault()} onClick={() => runHistory('redo')}>↷</button>
            </div>
            <select className="theme-select" aria-label="主题" value={theme} onChange={(event) => void updateSettings({ theme: event.target.value as Theme })}>
              {THEME_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <label className="toggle">
              <input type="checkbox" checked={autosave} onChange={(event) => void toggleAutosave(event.target.checked)} />
              自动保存
            </label>
            <button type="button" className="primary" disabled={!doc || saving} onClick={() => void manualSave()}>保存</button>
          </div>
        </header>
        {notice && (
          <div className={`notice-bar ${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'} data-testid="notice">
            <span>{notice.text}</span>
            <button type="button" aria-label="关闭提示" onClick={() => setNotice(null)}>×</button>
          </div>
        )}
        {doc && find && (
          <FindBar
            key={doc.path} areaRef={editorRef} text={text} replace={find.replace} focusToken={find.token}
            onToggleReplace={(replace) => setFind((previous) => (previous ? { ...previous, replace } : previous))}
            onClose={closeFind}
            onReveal={view === 'live' ? revealInLive : undefined}
            onApply={view === 'live' ? applyDocEdit : undefined}
          />
        )}
        <main className={`writing-area view-${view}`} aria-label="编辑区">
          {doc ? (
            <>
              {outlineOpen && <OutlinePanel items={outline} caret={caret} onJump={jumpTo} />}
              {/* Kept mounted (only hidden) in the live and preview views so the caret survives view switches.
                  Undo/redo is the document history above, shared by every view and reset per file. */}
              <textarea
                key={`source:${doc.path}`} ref={editorRef} className="editor" aria-label="Markdown 编辑器" spellCheck={false}
                hidden={view === 'preview' || view === 'live'} value={text}
                onChange={(event) => {
                  const next = event.target.value;
                  editText(next, classify(textRef.current, next, (event.nativeEvent as InputEvent).isComposing === true));
                  setCaret(event.target.selectionStart);
                }}
                onCompositionStart={() => interrupt(historyRef.current)}
                onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
                onKeyDown={(event) => {
                  const command = historyKey(event);
                  if (command) { event.preventDefault(); runHistory(command); return; }
                  handleFormatKey(event);
                }}
              />
              {view === 'live' && (
                <LiveEditor
                  key={`live:${doc.path}`} ref={liveRef} paneRef={previewRef} text={text}
                  onEdit={(next, composing) => editText(next, classify(textRef.current, next, composing))}
                  onCaret={setCaret} onCompositionStart={() => interrupt(historyRef.current)} onHistory={runHistory}
                  onLink={followLink} documentPath={doc.path} readImage={readLocalImage}
                />
              )}
              {(view === 'split' || view === 'preview') && (
                <div className="preview-pane" ref={previewRef}>
                  <MarkdownPreview source={previewText} onLink={followLink} documentPath={doc.path} readImage={readLocalImage} />
                </div>
              )}
            </>
          ) : (
            <div className="empty-editor">
              <p>{tree ? '从左侧选择或新建一个 Markdown 文件' : '打开一个文件夹开始写作'}</p>
              <span>未保存的修改会另存为恢复草稿，位于应用私有数据目录，不写入你的文件夹。</span>
            </div>
          )}
        </main>
        <footer className="statusbar" aria-label="状态栏">
          <span role="status" data-testid="desktop-status">
            <i className={failed ? 'status-dot error' : 'status-dot'} />
            {failed ? '桌面连接失败' : info ? '桌面外壳已就绪' : '正在连接桌面…'}
          </span>
          <span data-testid="save-state">
            {!doc ? '尚无文档' : saving ? '正在保存…' : dirty ? '未保存' : '已保存'}
            {doc && <><span className="status-divider">·</span>{encodingLabel}</>}
            <span className="status-divider">·</span>{autosave ? '自动保存开' : '自动保存关'}
          </span>
        </footer>
      </div>
      {prompt && <PromptDialog key={prompt.id} prompt={prompt} />}
    </div>
  );
}

function PromptDialog({ prompt }: { prompt: ActivePrompt }) {
  const [value, setValue] = useState(prompt.input ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  const focusRef = useRef<HTMLButtonElement>(null);
  const primary = prompt.choices.find((choice) => choice.tone === 'primary');
  // Never put initial focus on a destructive choice.
  const focusId = primary?.id ?? CANCEL.id;

  useEffect(() => {
    if (inputRef.current) { inputRef.current.focus(); inputRef.current.select(); } else focusRef.current?.focus();
  }, []);

  const answer = (choice: string) => prompt.resolve({ choice, value });
  const submit = (event: FormEvent) => { event.preventDefault(); if (primary) answer(primary.id); };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); answer(CANCEL.id); }
  };

  return (
    <div className="modal-backdrop" onKeyDown={onKeyDown}>
      <form className="modal" role="dialog" aria-modal="true" aria-labelledby="prompt-title" data-testid={prompt.testId} onSubmit={submit}>
        <h2 id="prompt-title">{prompt.title}</h2>
        {prompt.body && <p>{prompt.body}</p>}
        {prompt.input !== undefined && (
          <input ref={inputRef} aria-label="名称" value={value} onChange={(event) => setValue(event.target.value)} />
        )}
        <div className="modal-actions">
          {prompt.choices.map((choice) => (
            <button
              key={choice.id} type="button" className={choice.tone ?? ''}
              ref={choice.id === focusId ? focusRef : undefined} onClick={() => answer(choice.id)}
            >
              {choice.label}
            </button>
          ))}
        </div>
      </form>
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('缺少应用根节点');
createRoot(root).render(<StrictMode><App /></StrictMode>);
