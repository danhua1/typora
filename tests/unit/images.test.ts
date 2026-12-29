import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileError, Workspace, isImageName, sniffImage } from '../../electron/files';
import { FILE_LIMITS } from '../../src/shared/limits';
import { resolveDocumentPath } from '../../src/workspace-model';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = new TextEncoder().encode('GIF89a\u0001\u0000');
const WEBP = new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ');

describe('resolveDocumentPath', () => {
  it('resolves relative targets against the document folder', () => {
    expect(resolveDocumentPath('a.md', 'img/x.png')).toBe('img/x.png');
    expect(resolveDocumentPath('notes/b.md', 'x.png')).toBe('notes/x.png');
    expect(resolveDocumentPath('notes/b.md', './pics/./x.png')).toBe('notes/pics/x.png');
    expect(resolveDocumentPath('notes/deep/b.md', '../x.png')).toBe('notes/x.png');
    expect(resolveDocumentPath('notes/b.md', '../x.png')).toBe('x.png');
  });
  it('decodes percent-escapes and drops query and fragment', () => {
    expect(resolveDocumentPath('a.md', '%E5%9B%BE%20%E7%89%87.png')).toBe('图 片.png');
    expect(resolveDocumentPath('a.md', 'x.png?v=2#top')).toBe('x.png');
  });
  it.each(['', '   ', '/etc/passwd.png', 'C:/x.png', 'c:x.png', 'a\\b.png', '../x.png', 'notes/../../x.png', '%2E%2E/x.png',
    '%zz.png', 'x%00.png', '.', './'])('refuses %j from a root document', (target) => {
    expect(resolveDocumentPath('a.md', target)).toBeNull();
  });
});

describe('image signatures', () => {
  it('recognizes png, jpeg, gif and webp from content only', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(JPEG)).toBe('image/jpeg');
    expect(sniffImage(GIF)).toBe('image/gif');
    expect(sniffImage(WEBP)).toBe('image/webp');
  });
  it('refuses text, svg, html and truncated signatures', () => {
    for (const text of ['not an image', '<svg xmlns="http://www.w3.org/2000/svg"/>', '<html>', 'GIF8', 'RIFF0000WAVE']) {
      expect(sniffImage(new TextEncoder().encode(text))).toBeNull();
    }
    expect(sniffImage(PNG.slice(0, 4))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
  it('accepts only raster extensions, never svg', () => {
    for (const name of ['a.png', 'b.JPG', 'c.jpeg', 'd.gif', 'e.webp']) expect(isImageName(name)).toBe(true);
    for (const name of ['a.svg', 'b.md', 'c.png.exe', 'png', 'd.bmp']) expect(isImageName(name)).toBe(false);
  });
});

describe('Workspace.readImage', () => {
  let base: string;
  let root: string;
  let ws: Workspace;
  const code = async (promise: Promise<unknown>): Promise<string> => {
    try { await promise; return 'ok'; } catch (error) { return error instanceof FileError ? error.code : `raw:${String(error)}`; }
  };

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), 'moye-images-'));
    root = path.join(base, 'root');
    await mkdir(path.join(root, 'pics'), { recursive: true });
    await mkdir(path.join(base, 'outside'));
    await writeFile(path.join(root, 'pics', '图.png'), PNG);
    await writeFile(path.join(root, 'pics', 'photo.webp'), WEBP);
    await writeFile(path.join(root, 'fake.png'), '<svg onload="alert(1)"/>');
    await writeFile(path.join(root, 'vector.svg'), '<svg/>');
    await writeFile(path.join(root, 'huge.png'), Buffer.concat([Buffer.from(PNG), Buffer.alloc(FILE_LIMITS.imageBytes)]));
    await writeFile(path.join(base, 'outside', 'secret.png'), PNG);
    await symlink(path.join(base, 'outside', 'secret.png'), path.join(root, 'link.png'));
    await symlink(path.join(base, 'outside'), path.join(root, 'linked'), 'dir');
    ws = await Workspace.open(root, async () => undefined);
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  it('returns the bytes and the sniffed type', async () => {
    const image = await ws.readImage('pics/图.png');
    expect(image.mime).toBe('image/png');
    expect(Array.from(image.data)).toEqual(Array.from(PNG));
    expect((await ws.readImage('pics/photo.webp')).mime).toBe('image/webp');
  });
  it('refuses disguised files, svg, oversized images, symlinks, traversal and missing files', async () => {
    expect(await code(ws.readImage('fake.png'))).toBe('not-image');
    expect(await code(ws.readImage('vector.svg'))).toBe('not-image');
    expect(await code(ws.readImage('huge.png'))).toBe('too-large');
    expect(await code(ws.readImage('link.png'))).toBe('symlink');
    expect(await code(ws.readImage('linked/secret.png'))).toBe('symlink');
    expect(await code(ws.readImage('../outside/secret.png'))).toBe('invalid-path');
    expect(await code(ws.readImage('pics/missing.png'))).toBe('not-found');
    expect(await code(ws.readImage('pics'))).toBe('not-image');
  });
});
