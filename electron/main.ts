import { app, BrowserWindow, dialog, ipcMain, protocol, session, shell } from 'electron';
import type { IpcMainInvokeEvent, Session } from 'electron';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppInfo } from '../src/shared/desktop-api';
import { CHANNELS } from './channels';
import { FileError, Workspace } from './files';
import { assertArity, booleanArgument, parseDraftArguments, parseRecentFiles, parseSaveRequest, parseSettings, stringArgument, toResult } from './ipc';
import {
  APP_INFO_CHANNEL, CONTENT_SECURITY_POLICY, DOCUMENT_URL,
  assertNoArguments, assertTrustedIPC, rendererAssetPath, secureWebPreferences,
} from './security';
import { AppStore } from './store';

protocol.registerSchemesAsPrivileged([{
  scheme: 'moye',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);
app.enableSandbox();
app.setName('墨页');
let mainWindow: BrowserWindow | null = null;

// Main-process state: the single authorized folder, the renderer's dirty flag and
// whether the renderer has already resolved a pending close.
let workspace: Workspace | null = null;
let dirty = false;
let closeConfirmed = false;
// A quit (Cmd+Q, menu) that was paused for unsaved edits resumes as a quit, not a window close.
let quitRequested = false;
let closeQuits = false;

function currentWorkspace(): Workspace {
  if (!workspace) throw new FileError('no-root', '尚未打开文件夹');
  return workspace;
}

function lockSession(desktopSession: Session): void {
  desktopSession.setPermissionCheckHandler(() => false);
  desktopSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  desktopSession.setDevicePermissionHandler(() => false);
  desktopSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  desktopSession.on('will-download', (event) => event.preventDefault());
  desktopSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: rendererAssetPath(details.url) === null });
  });

  desktopSession.protocol.handle('moye', async (request) => {
    const relativePath = rendererAssetPath(request.url);
    if (!relativePath || request.method !== 'GET') return new Response(null, { status: 403 });
    const headers = {
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Type': relativePath.endsWith('.html') ? 'text/html; charset=utf-8' :
        relativePath.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
    };
    try {
      const content = await readFile(path.join(__dirname, '../renderer', relativePath));
      return new Response(new Uint8Array(content), { headers });
    } catch {
      return new Response(null, { status: 404, headers });
    }
  });
}

function createWindow(desktopSession: Session): void {
  const window = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 760,
    minHeight: 520,
    title: '墨页 · Markdown',
    backgroundColor: '#fafbf9',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      ...secureWebPreferences(path.join(__dirname, 'preload.cjs')),
      session: desktopSession,
    },
  });
  mainWindow = window;
  dirty = false;
  closeConfirmed = false;
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // No renderer-driven navigation, including same-origin/frame redirects or drops.
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  // Unsaved edits: keep the window open and let the renderer ask save / discard / cancel.
  window.on('close', (event) => {
    if (!dirty || closeConfirmed || window.webContents.isDestroyed()) return;
    event.preventDefault();
    closeQuits = quitRequested;
    quitRequested = false;
    window.webContents.send(CHANNELS.closeRequest);
  });
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
      dirty = false;
      closeConfirmed = false;
    }
  });
  void window.loadURL(DOCUMENT_URL).catch(() => {
    console.error('无法加载桌面界面');
    app.quit();
  });
}

/**
 * Drafts are keyed by path: renaming or trashing an entry that still has an
 * unresolved draft would orphan the only copy of those edits, so it is refused.
 */
async function assertNoDrafts(store: AppStore, root: string, rel: string): Promise<void> {
  const drafts = await store.listDrafts(root);
  if (drafts.some((draft) => draft.path === rel || draft.path.startsWith(`${rel}/`))) {
    throw new FileError('has-draft', '该位置有尚未处理的恢复草稿，请先打开并保存或丢弃');
  }
}

/** Every desktop channel checks the sender before looking at its arguments. */
function handle(channel: string, handler: (args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    assertTrustedIPC(event, mainWindow);
    return handler(args);
  });
}

function registerDesktopHandlers(store: AppStore): void {
  handle(CHANNELS.openWorkspace, (args) => {
    assertArity(args, 0);
    return toResult(async () => {
      const options = { title: '选择 Markdown 文件夹', properties: ['openDirectory', 'createDirectory'] as const };
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, { ...options, properties: [...options.properties] })
        : await dialog.showOpenDialog({ ...options, properties: [...options.properties] });
      const folder = picked.filePaths[0];
      if (picked.canceled || !folder) return null;
      const opened = await Workspace.open(folder, (target) => shell.trashItem(target));
      const tree = await opened.tree();
      workspace = opened; // Only switch once the new folder is known to be readable.
      return tree;
    });
  });
  handle(CHANNELS.openMarkdownFile, (args) => {
    assertArity(args, 0);
    return toResult(async () => {
      const options = {
        title: '选择 Markdown 文件',
        properties: ['openFile'] as const,
        filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
      };
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, { ...options, properties: [...options.properties] })
        : await dialog.showOpenDialog({ ...options, properties: [...options.properties] });
      const file = picked.filePaths[0];
      if (picked.canceled || !file) return null;
      const name = path.basename(file).normalize('NFC');
      if (name.startsWith('.')) throw new FileError('invalid-path', '不支持打开隐藏文件');
      // The file's folder becomes the authorized root; the usual confinement checks
      // (symlink, Markdown extension, size, encoding) then run on the file itself.
      const opened = await Workspace.open(path.dirname(file), (target) => shell.trashItem(target));
      await opened.read(name);
      const tree = await opened.tree();
      workspace = opened; // Only switch once the folder and the file are known to be readable.
      return { tree, path: name };
    });
  });
  handle(CHANNELS.readTree, (args) => {
    assertArity(args, 0);
    return toResult(() => currentWorkspace().tree());
  });
  handle(CHANNELS.readFile, (args) => {
    assertArity(args, 1);
    const rel = stringArgument(args[0]);
    return toResult(() => currentWorkspace().read(rel));
  });
  handle(CHANNELS.statFile, (args) => {
    assertArity(args, 1);
    const rel = stringArgument(args[0]);
    return toResult(() => currentWorkspace().stat(rel));
  });
  handle(CHANNELS.readImage, (args) => {
    assertArity(args, 1);
    const rel = stringArgument(args[0]);
    return toResult(() => currentWorkspace().readImage(rel));
  });
  handle(CHANNELS.saveFile, (args) => {
    assertArity(args, 1);
    const request = parseSaveRequest(args[0]);
    return toResult(() => currentWorkspace().save(request));
  });
  handle(CHANNELS.createFile, (args) => {
    assertArity(args, 2);
    const [parent, name] = [stringArgument(args[0]), stringArgument(args[1])];
    return toResult(() => currentWorkspace().createFile(parent, name));
  });
  handle(CHANNELS.createDirectory, (args) => {
    assertArity(args, 2);
    const [parent, name] = [stringArgument(args[0]), stringArgument(args[1])];
    return toResult(() => currentWorkspace().createDirectory(parent, name));
  });
  handle(CHANNELS.renameEntry, (args) => {
    assertArity(args, 2);
    const [rel, name] = [stringArgument(args[0]), stringArgument(args[1])];
    return toResult(async () => {
      const current = currentWorkspace();
      await assertNoDrafts(store, current.root, rel);
      return current.rename(rel, name);
    });
  });
  handle(CHANNELS.trashEntry, (args) => {
    assertArity(args, 1);
    const rel = stringArgument(args[0]);
    return toResult(async () => {
      const current = currentWorkspace();
      await assertNoDrafts(store, current.root, rel);
      await current.moveToTrash(rel);
      return null;
    });
  });
  handle(CHANNELS.saveDraft, (args) => {
    const [rel, content, baseHash] = parseDraftArguments(args);
    return toResult(async () => {
      await store.saveDraft(currentWorkspace().root, rel, content, baseHash);
      return null;
    });
  });
  handle(CHANNELS.readDraft, (args) => {
    assertArity(args, 1);
    const rel = stringArgument(args[0]);
    return toResult(() => store.readDraft(currentWorkspace().root, rel));
  });
  handle(CHANNELS.discardDraft, (args) => {
    assertArity(args, 1);
    const rel = stringArgument(args[0]);
    return toResult(async () => {
      await store.discardDraft(currentWorkspace().root, rel);
      return null;
    });
  });
  handle(CHANNELS.listDrafts, (args) => {
    assertArity(args, 0);
    return toResult(() => store.listDrafts(currentWorkspace().root));
  });
  handle(CHANNELS.getRecentFiles, (args) => {
    assertArity(args, 0);
    return toResult(() => store.getRecentFiles(currentWorkspace().root));
  });
  handle(CHANNELS.setRecentFiles, (args) => {
    assertArity(args, 1);
    const paths = parseRecentFiles(args[0]);
    return toResult(() => store.setRecentFiles(currentWorkspace().root, paths));
  });
  handle(CHANNELS.getSettings, (args) => {
    assertArity(args, 0);
    return toResult(() => store.getSettings());
  });
  handle(CHANNELS.setSettings, (args) => {
    assertArity(args, 1);
    const settings = parseSettings(args[0]);
    return toResult(() => store.setSettings(settings));
  });
  handle(CHANNELS.setDirty, (args) => {
    assertArity(args, 1);
    dirty = booleanArgument(args[0]);
  });
  handle(CHANNELS.confirmClose, (args) => {
    assertArity(args, 0);
    const window = mainWindow;
    if (!window || window.isDestroyed()) return;
    closeConfirmed = true;
    const quit = closeQuits;
    closeQuits = false;
    // Defer so the invoke reply is delivered before the renderer is torn down.
    setImmediate(() => {
      if (quit) app.quit();
      else if (!window.isDestroyed()) window.close();
    });
  });
}

app.whenReady().then(() => {
  // No persistent cookies/cache partition and no arbitrary development server URL.
  const desktopSession = session.fromPartition('moye-shell');
  lockSession(desktopSession);
  ipcMain.handle(APP_INFO_CHANNEL, (event, ...args: unknown[]): AppInfo => {
    assertTrustedIPC(event, mainWindow);
    assertNoArguments(args);
    return {
      name: app.getName(), version: app.getVersion(),
      electron: process.versions.electron, platform: process.platform,
    };
  });
  // Drafts and settings stay in the private profile folder, never in the user's documents.
  registerDesktopHandlers(new AppStore(path.join(app.getPath('userData'), 'moye-state')));
  createWindow(desktopSession);
  app.on('activate', () => { if (!mainWindow) createWindow(desktopSession); });
}).catch(() => {
  console.error('桌面应用初始化失败');
  app.exit(1);
});

app.on('before-quit', () => { quitRequested = true; });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
