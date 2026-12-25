import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHANNELS } from '../../electron/channels';
import { FileError } from '../../electron/files';
import {
  ArgumentError, assertArity, booleanArgument, parseDraftArguments, parseRecentFiles, parseSaveRequest, parseSettings,
  stringArgument, toResult,
} from '../../electron/ipc';
import { AppStore, MAX_DRAFTS } from '../../electron/store';
import { DESKTOP_METHODS } from '../../src/shared/desktop-api';
import { FILE_LIMITS, MAX_RECENT_FILES } from '../../src/shared/limits';
import {
  countFiles, filePaths, filterTree, isWithin, matchesQuery, parentOf, removeRecent, renameRecent, replacePrefix, touchRecent,
} from '../../src/workspace-model';

const HASH = 'a'.repeat(64);
const validSave = { path: 'a.md', content: 'x', expectedHash: HASH, eol: 'lf', bom: false, overwrite: false };

describe('IPC argument validation', () => {
  it('maps every bridge method except local ones to a unique channel', () => {
    const local = new Set(['getAppInfo', 'onCloseRequest']);
    const mapped = DESKTOP_METHODS.filter((name) => !local.has(name));
    expect(mapped.every((name) => name in CHANNELS)).toBe(true);
    const values = Object.values(CHANNELS);
    expect(new Set(values).size).toBe(values.length);
    expect(values.every((value) => value.startsWith('desktop:'))).toBe(true);
  });
  it('accepts well-formed arguments', () => {
    expect(() => assertArity([1, 2], 2)).not.toThrow();
    expect(stringArgument('notes/a.md')).toBe('notes/a.md');
    expect(booleanArgument(true)).toBe(true);
    expect(parseSaveRequest(validSave)).toEqual(validSave);
    expect(parseSaveRequest({ ...validSave, expectedHash: null, eol: 'mixed' }).expectedHash).toBeNull();
    expect(parseSettings({ autosave: true, theme: 'dark' })).toEqual({ autosave: true, theme: 'dark' });
    expect(parseDraftArguments(['a.md', 'text', null])).toEqual(['a.md', 'text', null]);
  });
  it.each([
    ['extra key', { ...validSave, root: '/' }],
    ['missing key', { path: 'a.md', content: 'x', expectedHash: HASH, eol: 'lf', bom: false }],
    ['bad eol', { ...validSave, eol: 'cr' }],
    ['bad hash', { ...validSave, expectedHash: 'not-a-hash' }],
    ['non-string path', { ...validSave, path: ['a.md'] }],
    ['string boolean', { ...validSave, overwrite: 'true' }],
    ['array', [validSave]],
    ['null', null],
    ['class instance', Object.assign(Object.create({ polluted: true }), validSave)],
    ['oversized content', { ...validSave, content: 'x'.repeat(FILE_LIMITS.documentBytes + 1) }],
  ])('rejects save request with %s', (_label, value) => {
    expect(() => parseSaveRequest(value)).toThrow(ArgumentError);
  });
  it('rejects malformed scalar, settings and draft arguments', () => {
    expect(() => assertArity([], 1)).toThrow(ArgumentError);
    expect(() => assertArity([1, undefined], 1)).toThrow(ArgumentError);
    expect(() => stringArgument(1)).toThrow(ArgumentError);
    expect(() => stringArgument('x'.repeat(FILE_LIMITS.pathChars + 1))).toThrow(ArgumentError);
    expect(() => booleanArgument(1)).toThrow(ArgumentError);
    expect(() => parseSettings({ autosave: 1, theme: 'light' })).toThrow(ArgumentError);
    expect(() => parseSettings({ autosave: true })).toThrow(ArgumentError);
    expect(() => parseSettings({ autosave: true, theme: 'blue' })).toThrow(ArgumentError);
    expect(() => parseSettings({ autosave: true, theme: 'light', extra: 1 })).toThrow(ArgumentError);
    expect(() => parseDraftArguments(['a.md', 'x'])).toThrow(ArgumentError);
    expect(() => parseDraftArguments(['a.md', 'x', 'short'])).toThrow(ArgumentError);
  });
  it('turns failures into results without leaking system details, but rethrows argument errors', async () => {
    expect(await toResult(async () => 1)).toEqual({ ok: true, value: 1 });
    expect(await toResult(async () => { throw new FileError('conflict', '冲突'); }))
      .toEqual({ ok: false, code: 'conflict', message: '冲突' });
    const denied = Object.assign(new Error("EACCES: permission denied, open '/Users/me/secret.md'"), { code: 'EACCES' });
    const result = await toResult(async () => { throw denied; });
    expect(result).toMatchObject({ ok: false, code: 'io' });
    expect(JSON.stringify(result)).not.toContain('/Users');
    expect(await toResult(async () => { throw new Error('/private/path boom'); }))
      .toEqual({ ok: false, code: 'io', message: '文件操作失败' });
    await expect(toResult(async () => { throw new ArgumentError(); })).rejects.toBeInstanceOf(ArgumentError);
  });
});

describe('AppStore drafts and settings', () => {
  let directory: string;
  let clock: number;
  let store: AppStore;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'moye-store-'));
    clock = 1000;
    store = new AppStore(path.join(directory, 'state'), () => clock++);
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('keeps drafts per root and path in private files, newest first', async () => {
    await store.saveDraft('/root-a', 'a.md', '草稿 A', HASH);
    await store.saveDraft('/root-a', 'notes/b.md', 'B', null);
    await store.saveDraft('/root-b', 'a.md', 'other root', null);
    expect(await store.readDraft('/root-a', 'a.md')).toEqual({ path: 'a.md', content: '草稿 A', baseHash: HASH, savedAt: 1000 });
    expect(await store.readDraft('/root-b', 'a.md')).toMatchObject({ content: 'other root' });
    expect(await store.listDrafts('/root-a')).toEqual([{ path: 'notes/b.md', savedAt: 1001 }, { path: 'a.md', savedAt: 1000 }]);
    const draftsDir = path.join(directory, 'state', 'drafts');
    const rootDirs = await readdir(draftsDir);
    expect(rootDirs).toHaveLength(2); // One private sub-folder per authorized folder.
    const rootDir = path.join(draftsDir, rootDirs[0]!);
    const files = await readdir(rootDir);
    expect(files.length).toBeGreaterThan(0);
    if (process.platform !== 'win32') {
      expect((await stat(draftsDir)).mode & 0o777).toBe(0o700);
      expect((await stat(rootDir)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(rootDir, files[0]!))).mode & 0o777).toBe(0o600);
    }
    await store.discardDraft('/root-a', 'a.md');
    expect(await store.readDraft('/root-a', 'a.md')).toBeNull();
    await store.discardDraft('/root-a', 'a.md'); // Idempotent.
  });
  it('enforces the size and count limits, but always allows updating an existing draft', async () => {
    await expect(store.saveDraft('/r', 'a.md', 'x'.repeat(FILE_LIMITS.documentBytes + 1), null))
      .rejects.toMatchObject({ code: 'too-large' });
    for (let index = 0; index < MAX_DRAFTS; index++) await store.saveDraft('/r', `n${index}.md`, 'x', null);
    await expect(store.saveDraft('/r', 'one-more.md', 'x', null)).rejects.toMatchObject({ code: 'limit' });
    await store.saveDraft('/r', 'n0.md', 'updated', null);
    expect(await store.readDraft('/r', 'n0.md')).toMatchObject({ content: 'updated' });
    await store.saveDraft('/other', 'a.md', 'x', null); // The limit is per authorized folder.
  });
  it('rejects invalid draft paths and ignores corrupt or foreign draft files', async () => {
    await expect(store.saveDraft('/r', '../x.md', 'x', null)).rejects.toMatchObject({ code: 'invalid-path' });
    await store.saveDraft('/r', 'a.md', 'x', null);
    const draftsDir = path.join(directory, 'state', 'drafts');
    const [rootDirName] = await readdir(draftsDir);
    const rootDir = path.join(draftsDir, rootDirName!);
    const [file] = await readdir(rootDir);
    await writeFile(path.join(rootDir, file!), '{broken');
    await writeFile(path.join(rootDir, 'notes.txt'), 'ignored');
    expect(await store.readDraft('/r', 'a.md')).toBeNull();
    expect(await store.listDrafts('/r')).toEqual([]);
  });
  it('falls back to default settings when missing or corrupt', async () => {
    expect(await store.getSettings()).toEqual({ autosave: false, theme: 'system' });
    expect(await store.setSettings({ autosave: true, theme: 'dark' })).toEqual({ autosave: true, theme: 'dark' });
    expect(await store.getSettings()).toEqual({ autosave: true, theme: 'dark' });
    await writeFile(path.join(directory, 'state', 'settings.json'), '{"autosave":"yes","theme":"dark"}');
    expect(await store.getSettings()).toEqual({ autosave: false, theme: 'dark' });
    // A settings file from before themes existed keeps its autosave choice.
    await writeFile(path.join(directory, 'state', 'settings.json'), '{"autosave":true}');
    expect(await store.getSettings()).toEqual({ autosave: true, theme: 'system' });
  });
});

describe('AppStore recent files', () => {
  let directory: string;
  let store: AppStore;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'moye-recent-'));
    store = new AppStore(path.join(directory, 'state'), () => 1);
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('keeps a separate, bounded, de-duplicated list per root', async () => {
    expect(await store.getRecentFiles('/root-a')).toEqual([]);
    await store.setRecentFiles('/root-a', ['b.md', 'notes/a.md', 'b.md']);
    await store.setRecentFiles('/root-b', ['other.md']);
    expect(await store.getRecentFiles('/root-a')).toEqual(['b.md', 'notes/a.md']);
    expect(await store.getRecentFiles('/root-b')).toEqual(['other.md']);
    const many = Array.from({ length: MAX_RECENT_FILES + 5 }, (_, index) => `f${index}.md`);
    expect(await store.setRecentFiles('/root-a', many)).toHaveLength(MAX_RECENT_FILES);
  });

  it('rejects unsafe paths and drops tampered entries', async () => {
    await expect(store.setRecentFiles('/root-a', ['../evil.md'])).rejects.toBeInstanceOf(FileError);
    await store.setRecentFiles('/root-a', ['a.md']);
    const [file] = await readdir(path.join(directory, 'state', 'recent'));
    await writeFile(path.join(directory, 'state', 'recent', file!), JSON.stringify({ root: '/root-a', paths: ['a.md', '../x.md', 3, '/abs.md'] }));
    expect(await store.getRecentFiles('/root-a')).toEqual(['a.md']);
    await writeFile(path.join(directory, 'state', 'recent', file!), JSON.stringify({ root: '/other', paths: ['a.md'] }));
    expect(await store.getRecentFiles('/root-a')).toEqual([]);
    await writeFile(path.join(directory, 'state', 'recent', file!), '{broken');
    expect(await store.getRecentFiles('/root-a')).toEqual([]);
  });

  it('validates the list sent across the bridge', () => {
    expect(parseRecentFiles(['a.md', 'b.md'])).toEqual(['a.md', 'b.md']);
    for (const bad of ['a.md', ['a.md', 'a.md'], [1], new Array(MAX_RECENT_FILES + 1).fill('x.md').map((v, i) => `${i}${v}`), null]) {
      expect(() => parseRecentFiles(bad)).toThrow(ArgumentError);
    }
  });
});

describe('tree model helpers', () => {
  const nodes = [
    { name: 'notes', path: 'notes', kind: 'directory' as const, children: [
      { name: 'Café.md', path: 'notes/Café.md', kind: 'file' as const },
      { name: 'empty', path: 'notes/empty', kind: 'directory' as const, children: [] },
    ] },
    { name: '读书笔记.md', path: '读书笔记.md', kind: 'file' as const },
  ];
  it('filters by file name, keeps ancestor folders and normalizes case and Unicode', () => {
    expect(filterTree(nodes, '')).toEqual(nodes);
    expect(filterTree(nodes, 'café')).toEqual([{ ...nodes[0], children: [nodes[0]!.children![0]] }]);
    expect(filterTree(nodes, ' 读书 ')).toEqual([nodes[1]]);
    expect(filterTree(nodes, 'empty')).toEqual([]); // Folder names alone do not match.
    expect(countFiles(nodes)).toBe(2);
  });
  it('handles path prefixes without matching sibling names', () => {
    expect(isWithin('notes/a.md', 'notes')).toBe(true);
    expect(isWithin('notes2/a.md', 'notes')).toBe(false);
    expect(replacePrefix('notes/a.md', 'notes', 'docs')).toBe('docs/a.md');
    expect(replacePrefix('notes2/a.md', 'notes', 'docs')).toBe('notes2/a.md');
    expect(parentOf('a/b/c.md')).toBe('a/b');
    expect(parentOf('c.md')).toBe('');
  });
  it('maintains the recent-files list through open, rename and delete', () => {
    expect(touchRecent(['a.md', 'b.md'], 'b.md', 5)).toEqual(['b.md', 'a.md']);
    expect(touchRecent(['a.md', 'b.md', 'c.md'], 'd.md', 3)).toEqual(['d.md', 'a.md', 'b.md']);
    expect(renameRecent(['notes/a.md', 'notes2/b.md', 'c.md'], 'notes', 'docs')).toEqual(['docs/a.md', 'notes2/b.md', 'c.md']);
    expect(renameRecent(['a.md', 'b.md'], 'a.md', 'b.md')).toEqual(['b.md']);
    expect(removeRecent(['notes/a.md', 'notes2/b.md', 'notes'], 'notes')).toEqual(['notes2/b.md']);
    expect([...filePaths(nodes)]).toEqual(['notes/Café.md', '读书笔记.md']);
    expect(matchesQuery('notes/Café.md', 'CAFÉ')).toBe(true);
    expect(matchesQuery('notes/Café.md', 'notes')).toBe(false); // Only the file name is searched.
    expect(matchesQuery('notes/Café.md', '  ')).toBe(true);
  });
});
