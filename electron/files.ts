import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type {
  DocumentVersion, FileErrorCode, LineEnding, LocalImage, OpenedDocument, RelativePath, SaveRequest,
  TreeNode, WorkspaceTree,
} from '../src/shared/desktop-api';
import { FILE_LIMITS } from '../src/shared/limits';

export { FILE_LIMITS };

export class FileError extends Error {
  constructor(readonly code: FileErrorCode, message: string) {
    super(message);
    this.name = 'FileError';
  }
}

const MARKDOWN = /\.(?:md|markdown)$/i;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
// Windows forbids these everywhere; we apply the same rule on every platform so a
// workspace created on macOS stays usable on Windows.
const WINDOWS_INVALID = /[<>:"/\\|?*\u0000-\u001f]/u;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/iu;

export const isMarkdownName = (name: string): boolean => MARKDOWN.test(name);

// SVG is deliberately absent: it is a document format that can carry script and remote references.
const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp)$/iu;
export const isImageName = (name: string): boolean => IMAGE_EXTENSION.test(name);

/** The image type from the file's own signature, never from its name; null when it is not a supported image. */
export function sniffImage(bytes: Uint8Array): string | null {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

/** Strict validation for names the user creates or renames to. */
export function validateNewName(name: unknown): string {
  if (typeof name !== 'string') throw new FileError('invalid-name', '名称无效');
  if (!name.trim() || name === '.' || name === '..') {
    throw new FileError('invalid-name', '名称不能为空，也不能是 . 或 ..');
  }
  if (name.trim() !== name) throw new FileError('invalid-name', '名称首尾不能有空白');
  if (WINDOWS_INVALID.test(name)) throw new FileError('invalid-name', '名称不能包含 < > : " / \\ | ? * 或控制字符');
  if (/[. ]$/u.test(name)) throw new FileError('invalid-name', '名称不能以点或空格结尾');
  if (name.startsWith('.')) throw new FileError('invalid-name', '不支持以点开头的隐藏名称');
  if (WINDOWS_RESERVED.test(name)) throw new FileError('invalid-name', '该名称是 Windows 保留名称');
  if (Buffer.byteLength(name, 'utf8') > FILE_LIMITS.nameBytes) throw new FileError('invalid-name', '名称过长');
  return name.normalize('NFC');
}

/** Light validation for relative paths of entries that already exist on disk. */
export function splitRelativePath(rel: unknown, allowRoot = false): string[] {
  if (typeof rel !== 'string' || rel.length > FILE_LIMITS.pathChars) throw new FileError('invalid-path', '路径无效');
  if (rel === '') {
    if (allowRoot) return [];
    throw new FileError('invalid-path', '不能对文件夹根目录执行此操作');
  }
  const parts = rel.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0')) {
      throw new FileError('invalid-path', '路径无效');
    }
  }
  return parts;
}

export function markdownFileName(name: string): string {
  return isMarkdownName(name) ? name : `${name}.md`;
}

export function versionOf(bytes: Uint8Array, stats: Pick<Stats, 'mtimeMs'>): DocumentVersion {
  return { hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength, mtimeMs: stats.mtimeMs };
}

export function detectLineEnding(text: string): LineEnding {
  const crlf = (text.match(/\r\n/gu) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/gu) ?? []).length;
  const cr = (text.match(/\r(?!\n)/gu) ?? []).length;
  if (cr > 0 || (crlf > 0 && lf > 0)) return 'mixed';
  return crlf > 0 ? 'crlf' : 'lf';
}

export function decodeDocument(bytes: Uint8Array): { content: string; eol: LineEnding; bom: boolean } {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? bytes.subarray(3) : bytes);
  } catch {
    throw new FileError('unsupported-encoding', '仅支持 UTF-8 编码的文本文件，未打开以免损坏内容');
  }
  if (text.includes('\0')) throw new FileError('unsupported-encoding', '文件包含二进制内容，未打开');
  return { content: text.replace(/\r\n?/gu, '\n'), eol: detectLineEnding(text), bom };
}

export function encodeDocument(content: string, eol: LineEnding, bom: boolean): Buffer {
  const normalized = content.replace(/\r\n?/gu, '\n');
  const body = Buffer.from(eol === 'crlf' ? normalized.replace(/\n/gu, '\r\n') : normalized, 'utf8');
  return bom ? Buffer.concat([BOM, body]) : body;
}

const errno = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR') return null;
    throw error;
  }
}

/**
 * Writes a sibling temporary file, flushes it, then atomically replaces the target,
 * so a crash or full disk never leaves a half-written file behind.
 */
export async function writeFileAtomic(target: string, bytes: Uint8Array, mode: number): Promise<void> {
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString('hex')}.moye-tmp`);
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export type TrashFunction = (absolutePath: string) => Promise<void>;

/**
 * Every operation is confined to one folder the user picked. Relative paths are
 * resolved component by component with lstat so symbolic links (and Windows
 * junctions, which Node reports as links) can never redirect a read or write.
 */
export class Workspace {
  private constructor(readonly root: string, private readonly trash: TrashFunction) {}

  static async open(folder: string, trash: TrashFunction): Promise<Workspace> {
    const root = await realpath(folder);
    const stats = await lstat(root);
    if (!stats.isDirectory()) throw new FileError('invalid-path', '所选位置不是文件夹');
    return new Workspace(root, trash);
  }

  get name(): string {
    return path.basename(this.root) || this.root;
  }

  private async checkRoot(): Promise<void> {
    const stats = await lstatOrNull(this.root);
    if (!stats || !stats.isDirectory()) throw new FileError('no-root', '已授权的文件夹不存在或已被移动，请重新打开');
  }

  /** Resolves an existing (or, with `missingLeaf`, not-yet-existing last) entry. */
  private async resolve(parts: readonly string[], missingLeaf = false): Promise<{ absolute: string; stats: Stats | null }> {
    await this.checkRoot();
    let current = this.root;
    let stats: Stats | null = null;
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]!);
      stats = await lstatOrNull(current);
      const leaf = index === parts.length - 1;
      if (!stats) {
        if (leaf && missingLeaf) break;
        throw new FileError('not-found', '文件或文件夹不存在');
      }
      if (stats.isSymbolicLink()) throw new FileError('symlink', '出于安全原因不跟随符号链接');
      if (!leaf && !stats.isDirectory()) throw new FileError('invalid-path', '路径无效');
    }
    const relative = path.relative(this.root, current);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new FileError('outside-root', '路径超出已授权文件夹');
    return { absolute: current, stats };
  }

  private async directory(rel: RelativePath): Promise<{ absolute: string; parts: string[] }> {
    const parts = splitRelativePath(rel, true);
    const { absolute, stats } = await this.resolve(parts);
    if (parts.length > 0 && !stats?.isDirectory()) throw new FileError('invalid-path', '目标不是文件夹');
    return { absolute, parts };
  }

  async tree(): Promise<WorkspaceTree> {
    await this.checkRoot();
    let entries = 0;
    let truncated = false;
    const walk = async (absolute: string, prefix: string, depth: number): Promise<TreeNode[]> => {
      if (depth > FILE_LIMITS.treeDepth) { truncated = true; return []; }
      let dirents;
      try {
        dirents = await readdir(absolute, { withFileTypes: true });
      } catch (error) {
        if (depth === 0) throw error;
        return []; // An unreadable sub-folder is skipped, not fatal.
      }
      dirents.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, 'zh-CN'));
      const nodes: TreeNode[] = [];
      for (const dirent of dirents) {
        // Hidden entries, symbolic links and non-Markdown files are not shown.
        if (dirent.name.startsWith('.') || dirent.isSymbolicLink()) continue;
        if (!dirent.isDirectory() && !(dirent.isFile() && isMarkdownName(dirent.name))) continue;
        if (entries >= FILE_LIMITS.treeEntries) { truncated = true; break; }
        entries++;
        const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
        nodes.push(dirent.isDirectory()
          ? { name: dirent.name, path: rel, kind: 'directory', children: await walk(path.join(absolute, dirent.name), rel, depth + 1) }
          : { name: dirent.name, path: rel, kind: 'file' });
      }
      return nodes;
    };
    const nodes = await walk(this.root, '', 0);
    return { rootName: this.name, nodes, entries, truncated };
  }

  private async markdownFile(rel: RelativePath, missing = false) {
    const parts = splitRelativePath(rel);
    if (!isMarkdownName(parts.at(-1)!)) throw new FileError('not-markdown', '只能打开 .md 或 .markdown 文件');
    const resolved = await this.resolve(parts, missing);
    if (resolved.stats && !resolved.stats.isFile()) throw new FileError('invalid-path', '目标不是文件');
    return resolved;
  }

  async read(rel: RelativePath): Promise<OpenedDocument> {
    const { absolute, stats } = await this.markdownFile(rel);
    if (stats!.size > FILE_LIMITS.documentBytes) throw new FileError('too-large', '文件超过 5 MB，暂不支持打开');
    const bytes = await readFile(absolute);
    if (bytes.byteLength > FILE_LIMITS.documentBytes) throw new FileError('too-large', '文件超过 5 MB，暂不支持打开');
    return { path: rel, ...decodeDocument(bytes), version: versionOf(bytes, stats!) };
  }

  async readImage(rel: RelativePath): Promise<LocalImage> {
    const parts = splitRelativePath(rel);
    if (!isImageName(parts.at(-1)!)) throw new FileError('not-image', '只显示 png、jpg、gif、webp 图片');
    const { absolute, stats } = await this.resolve(parts);
    if (!stats!.isFile()) throw new FileError('invalid-path', '目标不是文件');
    if (stats!.size > FILE_LIMITS.imageBytes) throw new FileError('too-large', '图片超过 10 MB，未显示');
    const bytes = await readFile(absolute);
    if (bytes.byteLength > FILE_LIMITS.imageBytes) throw new FileError('too-large', '图片超过 10 MB，未显示');
    const mime = sniffImage(bytes);
    if (!mime) throw new FileError('not-image', '文件内容不是受支持的图片');
    return { mime, data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  }

  async stat(rel: RelativePath): Promise<DocumentVersion | null> {
    const { absolute, stats } = await this.markdownFile(rel, true);
    if (!stats) return null;
    if (stats.size > FILE_LIMITS.documentBytes) return { hash: '', size: stats.size, mtimeMs: stats.mtimeMs };
    return versionOf(await readFile(absolute), stats);
  }

  async save(request: SaveRequest): Promise<DocumentVersion> {
    const { absolute, stats } = await this.markdownFile(request.path, true);
    const bytes = encodeDocument(request.content, request.eol, request.bom);
    if (bytes.byteLength > FILE_LIMITS.documentBytes) throw new FileError('too-large', '内容超过 5 MB，未保存');
    if (!request.overwrite) {
      const current = stats ? versionOf(await readFile(absolute), stats).hash : null;
      if (current !== request.expectedHash) {
        throw new FileError('conflict', current === null ? '磁盘上的文件已被删除或移动' : '磁盘上的文件已被其他程序修改');
      }
    }
    await writeFileAtomic(absolute, bytes, stats ? stats.mode & 0o777 : 0o644);
    const written = await lstat(absolute);
    return versionOf(bytes, written);
  }

  async createFile(parent: RelativePath, rawName: string): Promise<RelativePath> {
    const name = markdownFileName(validateNewName(rawName));
    validateNewName(name);
    const { absolute, parts } = await this.directory(parent);
    try {
      const handle = await open(path.join(absolute, name), 'wx', 0o644);
      await handle.close();
    } catch (error) {
      if (errno(error) === 'EEXIST') throw new FileError('exists', '同名文件或文件夹已存在');
      throw error;
    }
    return [...parts, name].join('/');
  }

  async createDirectory(parent: RelativePath, rawName: string): Promise<RelativePath> {
    const name = validateNewName(rawName);
    const { absolute, parts } = await this.directory(parent);
    try {
      await mkdir(path.join(absolute, name));
    } catch (error) {
      if (errno(error) === 'EEXIST') throw new FileError('exists', '同名文件或文件夹已存在');
      throw error;
    }
    return [...parts, name].join('/');
  }

  async rename(rel: RelativePath, rawName: string): Promise<RelativePath> {
    const parts = splitRelativePath(rel);
    const { absolute, stats } = await this.resolve(parts);
    let name = validateNewName(rawName);
    if (stats!.isFile()) name = markdownFileName(name);
    validateNewName(name);
    const target = path.join(path.dirname(absolute), name);
    const existing = await lstatOrNull(target);
    // A case-only rename on a case-insensitive disk reports the same inode: allowed.
    if (existing && !(existing.ino === stats!.ino && existing.dev === stats!.dev)) {
      throw new FileError('exists', '同名文件或文件夹已存在');
    }
    await rename(absolute, target);
    return [...parts.slice(0, -1), name].join('/');
  }

  async moveToTrash(rel: RelativePath): Promise<void> {
    const { absolute } = await this.resolve(splitRelativePath(rel));
    await this.trash(absolute);
  }
}
