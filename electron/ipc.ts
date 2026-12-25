import { THEMES } from '../src/shared/desktop-api';
import type { FileErrorCode, LineEnding, Result, SaveRequest, Settings, Theme } from '../src/shared/desktop-api';
import { FILE_LIMITS, MAX_RECENT_FILES } from '../src/shared/limits';
import { FileError } from './files';

export { CHANNELS } from './channels';

/** Malformed arguments are a programming error or an attack: the invoke rejects. */
export class ArgumentError extends Error {
  constructor() {
    super('桌面请求参数无效');
    this.name = 'ArgumentError';
  }
}

export function assertArity(args: readonly unknown[], count: number): void {
  if (args.length !== count) throw new ArgumentError();
}

export function stringArgument(value: unknown, maxChars: number = FILE_LIMITS.pathChars): string {
  if (typeof value !== 'string' || value.length > maxChars) throw new ArgumentError();
  return value;
}

export function booleanArgument(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new ArgumentError();
  return value;
}

// UTF-16 length is at most the UTF-8 byte length for every string, so this bound
// is never tighter than the real byte limit enforced later by the file layer.
const contentArgument = (value: unknown): string => stringArgument(value, FILE_LIMITS.documentBytes);

const hashArgument = (value: unknown): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) throw new ArgumentError();
  return value;
};

const EOLS: readonly LineEnding[] = ['lf', 'crlf', 'mixed'];

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) throw new ArgumentError();
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) throw new ArgumentError();
  return value as Record<string, unknown>;
}

export function parseSaveRequest(value: unknown): SaveRequest {
  const raw = exactObject(value, ['path', 'content', 'expectedHash', 'eol', 'bom', 'overwrite']);
  if (!EOLS.includes(raw.eol as LineEnding)) throw new ArgumentError();
  return {
    path: stringArgument(raw.path),
    content: contentArgument(raw.content),
    expectedHash: hashArgument(raw.expectedHash),
    eol: raw.eol as LineEnding,
    bom: booleanArgument(raw.bom),
    overwrite: booleanArgument(raw.overwrite),
  };
}

export function parseSettings(value: unknown): Settings {
  const raw = exactObject(value, ['autosave', 'theme']);
  if (!THEMES.includes(raw.theme as Theme)) throw new ArgumentError();
  return { autosave: booleanArgument(raw.autosave), theme: raw.theme as Theme };
}

/** A plain array of distinct path strings; the store checks each path's shape. */
export function parseRecentFiles(value: unknown): string[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_RECENT_FILES) {
    throw new ArgumentError();
  }
  const paths = Array.from(value, (item: unknown) => stringArgument(item));
  if (new Set(paths).size !== paths.length) throw new ArgumentError();
  return paths;
}

export function parseDraftArguments(args: readonly unknown[]): [string, string, string | null] {
  assertArity(args, 3);
  return [stringArgument(args[0]), contentArgument(args[1]), hashArgument(args[2])];
}

const ERRNO_MESSAGES: Record<string, [FileErrorCode, string]> = {
  EACCES: ['io', '没有权限访问该文件或文件夹'],
  EPERM: ['io', '操作被系统拒绝'],
  ENOSPC: ['io', '磁盘空间不足，未写入'],
  EROFS: ['io', '磁盘为只读，未写入'],
  EBUSY: ['io', '文件正被其他程序占用'],
  ENOENT: ['not-found', '文件或文件夹不存在'],
  ENOTEMPTY: ['exists', '目标位置已有内容'],
  EEXIST: ['exists', '同名文件或文件夹已存在'],
};

/**
 * Converts failures into structured results. Messages never include absolute
 * paths or raw system errors, so nothing outside the root leaks to the renderer.
 */
export async function toResult<T>(operation: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    if (error instanceof ArgumentError) throw error;
    if (error instanceof FileError) return { ok: false, code: error.code, message: error.message };
    const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    const known = typeof code === 'string' ? ERRNO_MESSAGES[code] : undefined;
    return known ? { ok: false, code: known[0], message: known[1] } : { ok: false, code: 'io', message: '文件操作失败' };
  }
}
