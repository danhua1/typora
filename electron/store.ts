import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { THEMES } from '../src/shared/desktop-api';
import type { Draft, DraftSummary, RelativePath, Settings, Theme } from '../src/shared/desktop-api';
import { FILE_LIMITS, MAX_RECENT_FILES } from '../src/shared/limits';
import { FileError, splitRelativePath, writeFileAtomic } from './files';

export const DEFAULT_SETTINGS: Settings = Object.freeze({ autosave: false, theme: 'system' as Theme });
/** Drafts kept per authorized folder; older ones must be resolved before new ones are kept. */
export const MAX_DRAFTS = 200;

interface StoredDraft extends Draft {
  root: string;
}

const DRAFT_NAME = /^[0-9a-f]{64}\.json$/u;

const isStoredDraft = (value: unknown): value is StoredDraft => {
  if (typeof value !== 'object' || value === null) return false;
  const draft = value as Record<string, unknown>;
  return typeof draft.root === 'string' && typeof draft.path === 'string' && typeof draft.content === 'string' &&
    (draft.baseHash === null || typeof draft.baseHash === 'string') && typeof draft.savedAt === 'number';
};

async function readJSON(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch {
    return null; // Missing or corrupt state files fall back to defaults instead of blocking startup.
  }
}

/**
 * Unsaved drafts and settings live in the app's private data folder, never in the
 * user's document folder. Drafts contain document text in plain UTF-8 JSON
 * (owner-only permissions); the README documents this location.
 */
export class AppStore {
  constructor(private readonly directory: string, private readonly now: () => number = Date.now) {}

  private get draftsDirectory(): string {
    return path.join(this.directory, 'drafts');
  }

  /** One sub-folder per authorized folder, so the per-folder limit is a cheap directory count. */
  private rootDirectory(root: string): string {
    return path.join(this.draftsDirectory, createHash('sha256').update(root).digest('hex'));
  }

  private draftFile(root: string, rel: RelativePath): string {
    const key = createHash('sha256').update(`${root}\0${rel}`).digest('hex');
    return path.join(this.rootDirectory(root), `${key}.json`);
  }

  private async draftFiles(root: string): Promise<string[]> {
    const directory = this.rootDirectory(root);
    try {
      return (await readdir(directory)).filter((name) => DRAFT_NAME.test(name)).map((name) => path.join(directory, name));
    } catch {
      return [];
    }
  }

  private async drafts(root: string): Promise<StoredDraft[]> {
    const found: StoredDraft[] = [];
    for (const file of await this.draftFiles(root)) {
      const draft = await readJSON(file);
      if (isStoredDraft(draft) && draft.root === root) found.push(draft);
    }
    return found;
  }

  async saveDraft(root: string, rel: RelativePath, content: string, baseHash: string | null): Promise<void> {
    splitRelativePath(rel);
    if (Buffer.byteLength(content, 'utf8') > FILE_LIMITS.documentBytes) {
      throw new FileError('too-large', '内容超过 5 MB，无法保存恢复草稿');
    }
    const file = this.draftFile(root, rel);
    // Counting must not parse drafts: this runs on every debounced edit.
    const existing = await this.draftFiles(root);
    if (!existing.includes(file) && existing.length >= MAX_DRAFTS) {
      throw new FileError('limit', `恢复草稿已达 ${MAX_DRAFTS} 份，请先处理已有草稿`);
    }
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const draft: StoredDraft = { root, path: rel, content, baseHash, savedAt: this.now() };
    await writeFileAtomic(file, Buffer.from(JSON.stringify(draft), 'utf8'), 0o600);
  }

  async readDraft(root: string, rel: RelativePath): Promise<Draft | null> {
    splitRelativePath(rel);
    const draft = await readJSON(this.draftFile(root, rel));
    if (!isStoredDraft(draft) || draft.root !== root || draft.path !== rel) return null;
    return { path: draft.path, content: draft.content, baseHash: draft.baseHash, savedAt: draft.savedAt };
  }

  async discardDraft(root: string, rel: RelativePath): Promise<void> {
    splitRelativePath(rel);
    await rm(this.draftFile(root, rel), { force: true });
  }

  async listDrafts(root: string): Promise<DraftSummary[]> {
    const drafts = await this.drafts(root);
    return drafts.map((draft) => ({ path: draft.path, savedAt: draft.savedAt }))
      .sort((a, b) => b.savedAt - a.savedAt);
  }

  private recentFile(root: string): string {
    return path.join(this.directory, 'recent', `${createHash('sha256').update(root).digest('hex')}.json`);
  }

  /** Paths only (no document text); unknown, malformed or foreign entries are dropped. */
  async getRecentFiles(root: string): Promise<RelativePath[]> {
    const raw = await readJSON(this.recentFile(root));
    if (typeof raw !== 'object' || raw === null) return [];
    const stored = raw as { root?: unknown; paths?: unknown };
    if (stored.root !== root || !Array.isArray(stored.paths)) return [];
    const valid = stored.paths.filter((item): item is string => {
      try { splitRelativePath(item); return true; } catch { return false; }
    });
    return [...new Set(valid)].slice(0, MAX_RECENT_FILES);
  }

  async setRecentFiles(root: string, paths: readonly RelativePath[]): Promise<RelativePath[]> {
    paths.forEach((item) => splitRelativePath(item));
    const kept = [...new Set(paths)].slice(0, MAX_RECENT_FILES);
    const file = this.recentFile(root);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, Buffer.from(JSON.stringify({ root, paths: kept }), 'utf8'), 0o600);
    return kept;
  }

  async getSettings(): Promise<Settings> {
    const raw = await readJSON(path.join(this.directory, 'settings.json'));
    // Each field falls back on its own, so an old or damaged file never loses the valid ones.
    const stored = typeof raw === 'object' && raw !== null ? (raw as { autosave?: unknown; theme?: unknown }) : {};
    return {
      autosave: typeof stored.autosave === 'boolean' ? stored.autosave : DEFAULT_SETTINGS.autosave,
      theme: THEMES.includes(stored.theme as Theme) ? (stored.theme as Theme) : DEFAULT_SETTINGS.theme,
    };
  }

  async setSettings(settings: Settings): Promise<Settings> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFileAtomic(path.join(this.directory, 'settings.json'),
      Buffer.from(JSON.stringify(settings), 'utf8'), 0o600);
    return settings;
  }
}
