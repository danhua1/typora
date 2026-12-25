import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  FileError, Workspace, decodeDocument, detectLineEnding, encodeDocument, splitRelativePath, validateNewName,
  writeFileAtomic,
} from '../../electron/files';
import { FILE_LIMITS } from '../../src/shared/limits';

let base: string;
let root: string;
let outside: string;
let trashed: string[];
let ws: Workspace;

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof FileError ? error.code : `raw:${String(error)}`;
  }
};
const syncCode = (fn: () => unknown): string => {
  try { fn(); return 'ok'; } catch (error) { return error instanceof FileError ? error.code : 'raw'; }
};

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'moye-files-'));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'notes', 'deep'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'a.md'), '# A\n');
  await writeFile(path.join(root, 'notes', 'b.markdown'), 'b');
  await writeFile(path.join(root, 'notes', 'deep', 'c.md'), 'c');
  await writeFile(path.join(root, 'image.png'), 'x');
  await writeFile(path.join(root, '.hidden.md'), 'h');
  await writeFile(path.join(outside, 'secret.md'), 'secret');
  trashed = [];
  ws = await Workspace.open(root, async (absolute) => {
    trashed.push(absolute);
    await rm(absolute, { recursive: true });
  });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('name and path validation', () => {
  it.each(['', ' ', '.', '..', ' lead', 'trail ', 'dot.', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b',
    'a|b', 'tab\tname', '.hidden', 'CON', 'con.md', 'Nul.txt', 'COM1', 'lpt9.md', 'COM¹', 'x'.repeat(256)])(
    'rejects new name %j', (name) => {
      expect(syncCode(() => validateNewName(name))).toBe('invalid-name');
    });
  it('accepts and NFC-normalizes ordinary names', () => {
    expect(validateNewName('笔记 2026')).toBe('笔记 2026');
    expect(validateNewName('café.md')).toBe('café.md');
    expect(validateNewName('console.md')).toBe('console.md');
    expect(syncCode(() => validateNewName(42))).toBe('invalid-name');
  });
  it.each(['', '/a.md', 'a.md/', 'a//b.md', './a.md', '../a.md', 'notes/../a.md', 'a\\b.md', 'a\0.md'])(
    'rejects relative path %j', (rel) => {
      expect(syncCode(() => splitRelativePath(rel))).toBe('invalid-path');
    });
  it('accepts the root only when allowed and rejects oversized paths', () => {
    expect(splitRelativePath('', true)).toEqual([]);
    expect(splitRelativePath('notes/deep/c.md')).toEqual(['notes', 'deep', 'c.md']);
    expect(syncCode(() => splitRelativePath('a'.repeat(FILE_LIMITS.pathChars + 1)))).toBe('invalid-path');
    expect(syncCode(() => splitRelativePath(7))).toBe('invalid-path');
  });
});

describe('encoding', () => {
  it('detects line endings and round-trips CRLF and BOM', () => {
    expect(detectLineEnding('a\nb')).toBe('lf');
    expect(detectLineEnding('a\r\nb')).toBe('crlf');
    expect(detectLineEnding('a\r\nb\nc')).toBe('mixed');
    expect(detectLineEnding('a\rb')).toBe('mixed');
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('一\r\n二\r\n')]);
    const decoded = decodeDocument(bytes);
    expect(decoded).toEqual({ content: '一\n二\n', eol: 'crlf', bom: true });
    expect(encodeDocument(decoded.content, decoded.eol, decoded.bom).equals(bytes)).toBe(true);
    expect(encodeDocument('a\r\nb\rc', 'lf', false).toString()).toBe('a\nb\nc');
  });
  it('refuses non-UTF-8 and binary content instead of corrupting it', () => {
    expect(syncCode(() => decodeDocument(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])))).toBe('unsupported-encoding');
    expect(syncCode(() => decodeDocument(Buffer.from('a\0b')))).toBe('unsupported-encoding');
  });
});

describe('Workspace confinement', () => {
  it('lists only visible Markdown entries, folders first', async () => {
    const tree = await ws.tree();
    expect(tree.rootName).toBe('root');
    expect(tree.truncated).toBe(false);
    expect(tree.nodes.map((node) => node.path)).toEqual(['notes', 'a.md']);
    expect(tree.nodes[0]!.children!.map((node) => node.path)).toEqual(['notes/deep', 'notes/b.markdown']);
    expect(JSON.stringify(tree)).not.toContain(base);
  });
  it('rejects symlinks to files and folders outside the root, in reads, writes and listings', async () => {
    await symlink(path.join(outside, 'secret.md'), path.join(root, 'link.md'));
    await symlink(outside, path.join(root, 'escape'), 'dir');
    expect(await code(ws.read('link.md'))).toBe('symlink');
    expect(await code(ws.read('escape/secret.md'))).toBe('symlink');
    expect(await code(ws.save({ path: 'escape/new.md', content: 'x', expectedHash: null, eol: 'lf', bom: false, overwrite: false })))
      .toBe('symlink');
    expect(await code(ws.createFile('escape', 'x'))).toBe('symlink');
    expect(await code(ws.moveToTrash('escape'))).toBe('symlink');
    expect(JSON.stringify(await ws.tree())).not.toMatch(/link\.md|escape/u);
    expect(await readdir(outside)).toEqual(['secret.md']);
    expect(trashed).toEqual([]);
  });
  it('rejects traversal, non-Markdown files and the root itself', async () => {
    expect(await code(ws.read('../outside/secret.md'))).toBe('invalid-path');
    expect(await code(ws.read('image.png'))).toBe('not-markdown');
    expect(await code(ws.read('missing.md'))).toBe('not-found');
    expect(await code(ws.rename('', 'x'))).toBe('invalid-path');
    expect(await code(ws.moveToTrash(''))).toBe('invalid-path');
  });
  it('reports a removed root', async () => {
    await rm(root, { recursive: true });
    expect(await code(ws.tree())).toBe('no-root');
    expect(await code(ws.read('a.md'))).toBe('no-root');
  });
});

describe('Workspace save', () => {
  it('saves with the expected hash and keeps line endings and BOM', async () => {
    await writeFile(path.join(root, 'crlf.md'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\r\ny\r\n')]));
    const opened = await ws.read('crlf.md');
    const version = await ws.save({ path: 'crlf.md', content: `${opened.content}z\n`, expectedHash: opened.version.hash,
      eol: opened.eol, bom: opened.bom, overwrite: false });
    const bytes = await readFile(path.join(root, 'crlf.md'));
    expect(bytes.toString('utf8')).toBe('﻿x\r\ny\r\nz\r\n');
    expect((await ws.stat('crlf.md'))!.hash).toBe(version.hash);
  });
  it('detects external edits and deletions and never overwrites silently', async () => {
    const opened = await ws.read('a.md');
    await writeFile(path.join(root, 'a.md'), 'external');
    const request = { path: 'a.md', content: 'mine', expectedHash: opened.version.hash, eol: 'lf' as const, bom: false, overwrite: false };
    expect(await code(ws.save(request))).toBe('conflict');
    expect(await readFile(path.join(root, 'a.md'), 'utf8')).toBe('external');
    await ws.save({ ...request, overwrite: true });
    expect(await readFile(path.join(root, 'a.md'), 'utf8')).toBe('mine');
    await rm(path.join(root, 'a.md'));
    expect(await code(ws.save(request))).toBe('conflict');
    expect(await ws.stat('a.md')).toBeNull();
    // A recovered draft of a deleted file is saved with expectedHash null and recreates it.
    await ws.save({ ...request, expectedHash: null });
    expect(await readFile(path.join(root, 'a.md'), 'utf8')).toBe('mine');
  });
  it('rejects oversized content without touching the file', async () => {
    const opened = await ws.read('a.md');
    const big = 'x'.repeat(FILE_LIMITS.documentBytes + 1);
    expect(await code(ws.save({ path: 'a.md', content: big, expectedHash: opened.version.hash, eol: 'lf', bom: false, overwrite: false })))
      .toBe('too-large');
    await writeFile(path.join(root, 'big.md'), big);
    expect(await code(ws.read('big.md'))).toBe('too-large');
    expect(await readFile(path.join(root, 'a.md'), 'utf8')).toBe('# A\n');
  });
  it('writes atomically and removes the temporary file when the write fails', async () => {
    const target = path.join(root, 'notes');
    // Renaming a file over a non-empty directory fails after the temp file was written.
    await expect(writeFileAtomic(target, Buffer.from('x'), 0o644)).rejects.toBeTruthy();
    expect((await readdir(root)).filter((name) => name.endsWith('.moye-tmp'))).toEqual([]);
    expect((await stat(target)).isDirectory()).toBe(true);
  });
});

describe('Workspace create, rename, trash', () => {
  it('creates files with .md, folders, and refuses duplicates', async () => {
    expect(await ws.createFile('notes', '新笔记')).toBe('notes/新笔记.md');
    expect(await ws.createFile('', 'keep.markdown')).toBe('keep.markdown');
    expect(await ws.createDirectory('notes', '子目录')).toBe('notes/子目录');
    expect(await code(ws.createFile('notes', '新笔记.md'))).toBe('exists');
    expect(await code(ws.createDirectory('', 'notes'))).toBe('exists');
    expect(await code(ws.createFile('', 'aux'))).toBe('invalid-name');
    expect(await code(ws.createFile('a.md', 'x'))).toBe('invalid-path');
    expect(await readFile(path.join(root, 'notes', '新笔记.md'), 'utf8')).toBe('');
  });
  it('renames files and folders, allows case-only renames, refuses collisions', async () => {
    expect(await ws.rename('notes/b.markdown', 'renamed')).toBe('notes/renamed.md');
    expect(await ws.rename('notes/deep', 'Deeper')).toBe('notes/Deeper');
    expect(await readFile(path.join(root, 'notes', 'Deeper', 'c.md'), 'utf8')).toBe('c');
    expect(await ws.rename('a.md', 'A.md')).toBe('A.md');
    expect(await code(ws.rename('A.md', 'notes'))).toBe('ok'); // File becomes notes.md, no collision.
    expect(await code(ws.rename('notes', 'notes.md'))).toBe('exists');
    expect(await code(ws.rename('notes', 'bad/name'))).toBe('invalid-name');
  });
  it('moves entries to the trash through the injected function only', async () => {
    await ws.moveToTrash('notes');
    expect(trashed).toEqual([path.join(await ws.root, 'notes')]);
    expect(await code(ws.read('notes/b.markdown'))).toBe('not-found');
    expect(await code(ws.moveToTrash('notes'))).toBe('not-found');
  });
});
