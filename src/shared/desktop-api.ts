export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  platform: string;
}

export type FileErrorCode =
  | 'no-root' | 'invalid-name' | 'invalid-path' | 'outside-root' | 'symlink' | 'not-found'
  | 'exists' | 'not-markdown' | 'too-large' | 'unsupported-encoding' | 'conflict'
  | 'has-draft' | 'limit' | 'not-image' | 'io';

export type Result<T> = { ok: true; value: T } | { ok: false; code: FileErrorCode; message: string };

/** Paths crossing the bridge are always relative to the authorized root and use "/". */
export type RelativePath = string;

export interface DocumentVersion {
  hash: string;
  size: number;
  mtimeMs: number;
}

/** "mixed" files are shown with "\n" and saved with "\n"; the UI warns before that happens. */
export type LineEnding = 'lf' | 'crlf' | 'mixed';

export interface OpenedDocument {
  path: RelativePath;
  content: string;
  version: DocumentVersion;
  eol: LineEnding;
  bom: boolean;
}

export interface SaveRequest {
  path: RelativePath;
  content: string;
  /** Hash of the disk version the edit is based on; null when the file was missing. */
  expectedHash: string | null;
  eol: LineEnding;
  bom: boolean;
  /** Only after an explicit user choice in the conflict UI. */
  overwrite: boolean;
}

/** A local image inside the authorized folder, as raw bytes for a renderer-side blob: URL. */
export interface LocalImage {
  mime: string;
  data: Uint8Array;
}

export interface TreeNode {
  name: string;
  path: RelativePath;
  kind: 'file' | 'directory';
  children?: TreeNode[];
}

export interface WorkspaceTree {
  rootName: string;
  nodes: TreeNode[];
  entries: number;
  truncated: boolean;
}

export interface Draft {
  path: RelativePath;
  content: string;
  baseHash: string | null;
  savedAt: number;
}

export interface DraftSummary {
  path: RelativePath;
  savedAt: number;
}

export type Theme = 'system' | 'light' | 'dark';
export const THEMES: readonly Theme[] = ['system', 'light', 'dark'];

export interface Settings {
  autosave: boolean;
  theme: Theme;
}

export interface DesktopAPI {
  getAppInfo: () => Promise<AppInfo>;
  /** Shows the system folder picker. `null` means the user cancelled and nothing changed. */
  openWorkspace: () => Promise<Result<WorkspaceTree | null>>;
  /**
   * Shows the system file picker for one Markdown file. Its folder becomes the authorized root
   * and the result names the file relative to it. `null` means the user cancelled.
   */
  openMarkdownFile: () => Promise<Result<{ tree: WorkspaceTree; path: RelativePath } | null>>;
  readTree: () => Promise<Result<WorkspaceTree>>;
  readFile: (path: RelativePath) => Promise<Result<OpenedDocument>>;
  statFile: (path: RelativePath) => Promise<Result<DocumentVersion | null>>;
  /** Reads a png/jpeg/gif/webp image inside the authorized folder (no symlinks, size-capped). */
  readImage: (path: RelativePath) => Promise<Result<LocalImage>>;
  saveFile: (request: SaveRequest) => Promise<Result<DocumentVersion>>;
  createFile: (parent: RelativePath, name: string) => Promise<Result<RelativePath>>;
  createDirectory: (parent: RelativePath, name: string) => Promise<Result<RelativePath>>;
  renameEntry: (path: RelativePath, name: string) => Promise<Result<RelativePath>>;
  trashEntry: (path: RelativePath) => Promise<Result<null>>;
  saveDraft: (path: RelativePath, content: string, baseHash: string | null) => Promise<Result<null>>;
  readDraft: (path: RelativePath) => Promise<Result<Draft | null>>;
  discardDraft: (path: RelativePath) => Promise<Result<null>>;
  listDrafts: () => Promise<Result<DraftSummary[]>>;
  /** Files the user opened, created or saved in the current folder, most recent first. */
  getRecentFiles: () => Promise<Result<RelativePath[]>>;
  setRecentFiles: (paths: RelativePath[]) => Promise<Result<RelativePath[]>>;
  getSettings: () => Promise<Result<Settings>>;
  setSettings: (settings: Settings) => Promise<Result<Settings>>;
  setDirty: (dirty: boolean) => Promise<void>;
  confirmClose: () => Promise<void>;
  /** Registers the single close-request handler; returns an unsubscribe function. */
  onCloseRequest: (handler: () => void) => () => void;
}

export const DESKTOP_METHODS = [
  'getAppInfo', 'openWorkspace', 'openMarkdownFile', 'readTree', 'readFile', 'statFile', 'readImage', 'saveFile', 'createFile',
  'createDirectory', 'renameEntry', 'trashEntry', 'saveDraft', 'readDraft', 'discardDraft',
  'listDrafts', 'getRecentFiles', 'setRecentFiles', 'getSettings', 'setSettings', 'setDirty', 'confirmClose', 'onCloseRequest',
] as const satisfies readonly (keyof DesktopAPI)[];
