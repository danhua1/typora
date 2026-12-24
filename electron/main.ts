import { app, BrowserWindow, ipcMain, protocol, session } from 'electron';
import type { Session } from 'electron';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppInfo } from '../src/shared/desktop-api';
import {
  APP_INFO_CHANNEL, CONTENT_SECURITY_POLICY, DOCUMENT_URL,
  assertNoArguments, assertTrustedIPC, rendererAssetPath, secureWebPreferences,
} from './security';

protocol.registerSchemesAsPrivileged([{
  scheme: 'moye',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);
app.enableSandbox();
app.setName('墨页');
let mainWindow: BrowserWindow | null = null;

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
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // No renderer-driven navigation, including same-origin/frame redirects or drops.
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => { if (mainWindow === window) mainWindow = null; });
  void window.loadURL(DOCUMENT_URL).catch(() => {
    console.error('无法加载桌面界面');
    app.quit();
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
  createWindow(desktopSession);
  app.on('activate', () => { if (!mainWindow) createWindow(desktopSession); });
}).catch(() => {
  console.error('桌面应用初始化失败');
  app.exit(1);
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
