// Shared by the main process, the sandboxed preload and the renderer; no Node imports.
export const FILE_LIMITS = Object.freeze({
  /** Largest Markdown document (and draft) that is opened or written, in bytes. */
  documentBytes: 5 * 1024 * 1024,
  /** Folder tree stops listing after this many visible entries. */
  treeEntries: 5000,
  /** Folder tree does not descend deeper than this. */
  treeDepth: 16,
  /** Largest local image shown in the preview, in bytes. */
  imageBytes: 10 * 1024 * 1024,
  /** Longest single file or folder name, in UTF-8 bytes. */
  nameBytes: 255,
  /** Longest relative path accepted across the bridge, in characters. */
  pathChars: 4096,
});

/** Recently used files remembered per authorized folder (the sidebar list). */
export const MAX_RECENT_FILES = 50;

export const AUTOSAVE_DELAY_MS = 1500;
export const DRAFT_DELAY_MS = 800;
