// Pure helpers for the file tree; no DOM or bridge access so they are unit-tested directly.
import type { TreeNode } from './shared/desktop-api';

export const isWithin = (target: string, ancestor: string): boolean =>
  target === ancestor || target.startsWith(`${ancestor}/`);

export function replacePrefix(target: string, from: string, to: string): string {
  if (target === from) return to;
  return isWithin(target, from) ? `${to}${target.slice(from.length)}` : target;
}

export function parentOf(target: string): string {
  const index = target.lastIndexOf('/');
  return index < 0 ? '' : target.slice(0, index);
}

export function baseName(target: string): string {
  return target.slice(target.lastIndexOf('/') + 1);
}

const fold = (value: string): string => value.normalize('NFC').toLocaleLowerCase('zh-CN');

/**
 * Filename search: keeps files whose name contains the query (case-insensitive,
 * NFC-normalized) and the folders leading to them. An empty query keeps everything.
 */
export function filterTree(nodes: readonly TreeNode[], query: string): TreeNode[] {
  const needle = fold(query.trim());
  if (!needle) return [...nodes];
  const matches: TreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'file') {
      if (fold(node.name).includes(needle)) matches.push(node);
      continue;
    }
    const children = filterTree(node.children ?? [], query);
    if (children.length > 0) matches.push({ ...node, children });
  }
  return matches;
}

export function countFiles(nodes: readonly TreeNode[]): number {
  return nodes.reduce((total, node) => total + (node.kind === 'file' ? 1 : countFiles(node.children ?? [])), 0);
}

// ---- Recently used files (the sidebar only lists files the user worked with) ----

/** Moves `target` to the front, keeping the list distinct and bounded. */
export function touchRecent(list: readonly string[], target: string, limit: number): string[] {
  return [target, ...list.filter((item) => item !== target)].slice(0, limit);
}

/** Follows a rename/move of a file or a whole folder. */
export function renameRecent(list: readonly string[], from: string, to: string): string[] {
  const moved = list.map((item) => (isWithin(item, from) ? replacePrefix(item, from, to) : item));
  return [...new Set(moved)];
}

/** Drops a deleted file, or everything inside a deleted folder. */
export function removeRecent(list: readonly string[], target: string): string[] {
  return list.filter((item) => !isWithin(item, target));
}

/** Collects every file path in the tree, for pruning entries that no longer exist. */
export function filePaths(nodes: readonly TreeNode[], out: Set<string> = new Set()): Set<string> {
  for (const node of nodes) {
    if (node.kind === 'file') out.add(node.path);
    else filePaths(node.children ?? [], out);
  }
  return out;
}

/** Case- and width-insensitive file-name match used by the sidebar search. */
export function matchesQuery(target: string, query: string): boolean {
  const needle = fold(query.trim());
  return needle === '' || fold(baseName(target)).includes(needle);
}

/**
 * Resolves a Markdown link/image target written in `documentPath` to a path relative to
 * the authorized folder. Returns null for anything that is not a plain relative path or
 * that would leave the folder: absolute paths, drive letters, backslashes, `..` past the
 * root, empty targets. The main process re-checks every path (and refuses symlinks).
 */
export function resolveDocumentPath(documentPath: string, target: string): string | null {
  let raw = target.trim();
  const cut = raw.search(/[?#]/u);
  if (cut >= 0) raw = raw.slice(0, cut);
  try { raw = decodeURIComponent(raw); } catch { return null; }
  if (!raw || raw.startsWith('/') || raw.includes('\\') || raw.includes('\0') || /^[a-z]:/iu.test(raw)) return null;
  const parts = parentOf(documentPath).split('/').filter(Boolean);
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length ? parts.join('/').normalize('NFC') : null;
}
