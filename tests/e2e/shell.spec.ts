import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { captureAndCloseDesktop } from '../helpers/desktop-cleanup';

let desktop: ElectronApplication;
let page: Page;
let pageErrors: string[] = [];
let cleanup: { desktop?: ElectronApplication; page?: Page } = {};

test.beforeEach(async ({}, testInfo) => {
  cleanup = {};
  pageErrors = [];
  const profile = testInfo.outputPath('profile');
  await mkdir(profile, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    args: [path.resolve('.'), `--user-data-dir=${profile}`],
    env,
    chromiumSandbox: true,
  });
  cleanup.desktop = desktop;
  page = await desktop.firstWindow();
  cleanup.page = page;
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await expect(page.getByTestId('desktop-status')).toHaveText('桌面外壳已就绪');
});

test.afterEach(async ({}, testInfo) => {
  await captureAndCloseDesktop(cleanup.desktop, cleanup.page, testInfo.outputPath('desktop.png'));
  expect(pageErrors).toEqual([]);
});

test('真实窗口：中文布局、固定运行时与最小 bridge', async () => {
  await expect(page).toHaveTitle('墨页 · Markdown');
  await expect(page.getByRole('complementary', { name: '文件侧边栏' })).toBeVisible();
  await expect(page.getByRole('banner', { name: '文档工具栏' })).toBeVisible();
  await expect(page.getByRole('main', { name: '编辑区' })).toBeVisible();
  await expect(page.getByRole('contentinfo', { name: '状态栏' })).toBeVisible();
  await expect(page.getByRole('button', { name: '打开文件夹' })).toBeEnabled();
  await expect(page.getByText('尚未打开文件夹')).toBeVisible();
  await expect(page.getByTestId('save-state')).toContainText('尚无文档');
  // No document is editable before a folder is authorized and a file is opened.
  await expect(page.locator('[contenteditable="true"], textarea')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存' })).toBeDisabled();

  const state = await desktop.evaluate(({ BrowserWindow, app }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    const getPreferences = Reflect.get(window.webContents, 'getLastWebPreferences');
    if (typeof getPreferences !== 'function') throw new Error('无法核对实际窗口偏好');
    const prefs = Reflect.apply(getPreferences, window.webContents, []) as Record<string, unknown>;
    window.webContents.openDevTools();
    return {
      version: process.versions.electron, visible: window.isVisible(),
      osSandbox: app.getAppMetrics().find((metric) => metric.pid === window.webContents.getOSProcessId())?.sandboxed,
      sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation,
      nodeIntegration: prefs.nodeIntegration, webSecurity: prefs.webSecurity,
      webviewTag: prefs.webviewTag, devToolsOpened: window.webContents.isDevToolsOpened(),
      insecureContent: prefs.allowRunningInsecureContent,
      switches: ['no-sandbox', 'disable-web-security', 'disable-site-isolation-trials'].filter((name) => app.commandLine.hasSwitch(name)),
    };
  });
  expect(state).toEqual({
    version: '43.8.3', visible: true, osSandbox: true, sandbox: true, contextIsolation: true,
    nodeIntegration: false, webSecurity: true, webviewTag: false, devToolsOpened: false,
    insecureContent: false, switches: [],
  });

  const bridge = await page.evaluate(async () => ({
    node: ['require', 'process', 'Buffer', 'ipcRenderer'].map((name) => typeof Reflect.get(window, name)),
    methods: Object.keys(window.desktop),
    frozen: Object.isFrozen(window.desktop),
    info: await window.desktop.getAppInfo(),
  }));
  expect(bridge.node).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  // Exactly the typed contract, in declaration order: no generic invoke or raw IPC.
  expect(bridge.methods).toEqual([
    'getAppInfo', 'openWorkspace', 'openMarkdownFile', 'readTree', 'readFile', 'statFile', 'readImage', 'saveFile', 'createFile',
    'createDirectory', 'renameEntry', 'trashEntry', 'saveDraft', 'readDraft', 'discardDraft',
    'listDrafts', 'getRecentFiles', 'setRecentFiles', 'getSettings', 'setSettings', 'setDirty', 'confirmClose', 'onCloseRequest',
  ]);
  expect(bridge.frozen).toBe(true);
  expect(bridge.info).toMatchObject({ name: '墨页', version: '0.1.0', electron: '43.8.3' });
});

test('真实 IPC：拒绝 preload 多余参数、主进程非法参数与其他窗口来源', async () => {
  const badBridge = await page.evaluate(async () => {
    try {
      await Reflect.apply(window.desktop.getAppInfo, window.desktop, [{ path: '/tmp' }]);
      return 'allowed';
    } catch { return 'rejected'; }
  });
  expect(badBridge).toBe('rejected');

  const foreignHandle = await desktop.evaluateHandle(({ BrowserWindow }, preload) => {
    const main = BrowserWindow.getAllWindows()[0]!;
    return new BrowserWindow({ show: false, webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload, session: main.webContents.session,
    } });
  }, path.resolve('dist/electron/preload.cjs'));
  try {
    // Playwright reports a page/window only after the initial empty page commits
    // its first navigation. Waiting for "window" before loadURL deadlocks that load.
    // Register first, then load concurrently; map the resulting page back to this
    // exact BrowserWindow instead of relying on visibility or stale window events.
    const [foreignPage] = await Promise.all([
      desktop.waitForEvent('window'),
      foreignHandle.evaluate((window) => window.loadURL('moye://editor/index.html')),
    ]);
    const mappedWindow = await desktop.browserWindow(foreignPage);
    try {
      expect(await mappedWindow.evaluate((window) => window.id)).toBe(
        await foreignHandle.evaluate((window) => window.id),
      );
    } finally {
      await mappedWindow.dispose();
    }
    expect(foreignPage).not.toBe(page);
    expect(foreignPage.url()).toBe('moye://editor/index.html');
    await expect(foreignPage.getByTestId('desktop-status')).toHaveText('桌面连接失败');
    const foreignResult = await foreignPage.evaluate(async () => {
      try {
        await window.desktop.getAppInfo();
        return { allowed: true, error: '' };
      } catch (error) {
        return { allowed: false, error: String(error) };
      }
    });
    expect(foreignResult.allowed).toBe(false);
    expect(foreignResult.error).toContain('拒绝不可信的桌面请求');
    // The authorized window continues to work after the same-URL foreign request.
    expect(await page.evaluate(() => window.desktop.getAppInfo())).toMatchObject({ electron: '43.8.3' });

    // Dispatch to the real registered handler for malformed payload/frame cases.
    // No production test-only endpoint and no fabricated handler implementation.
    const result = await desktop.evaluate(async ({ BrowserWindow, ipcMain }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.isVisible())!;
      const foreign = BrowserWindow.getAllWindows().find((candidate) => !candidate.isVisible())!;
      const invoke = Reflect.get(ipcMain, '_invokeHandlers') as Map<string, (event: unknown, ...args: unknown[]) => unknown>;
      const handler = invoke.get('desktop:app-info');
      if (!handler) throw new Error('缺少真实 IPC handler');
      const trusted = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
      const rejected: string[] = [];
      const attempts = [
        ['parameter', trusted, [null]],
        ['foreign-window', { sender: foreign.webContents, senderFrame: foreign.webContents.mainFrame }, []],
        ['missing-frame', { ...trusted, senderFrame: null }, []],
      ] as const;
      for (const [label, source, args] of attempts) {
        try { await handler(source, ...args); } catch { rejected.push(label); }
      }
      return { rejected, valid: await handler(trusted) };
    });
    expect(result.rejected).toEqual(['parameter', 'foreign-window', 'missing-frame']);
    expect(result.valid).toMatchObject({ electron: '43.8.3' });
  } finally {
    try {
      await foreignHandle.evaluate((window) => { if (!window.isDestroyed()) window.destroy(); });
    } finally {
      await foreignHandle.dispose();
    }
  }
});

test('真实权限：通知、位置、摄像头与麦克风被拒绝', async () => {
  const permissions = await page.evaluate(async () => {
    const notification = await Notification.requestPermission();
    const location = await new Promise<number>((resolve) => {
      navigator.geolocation.getCurrentPosition(() => resolve(0), (error) => resolve(error.code), { timeout: 3000 });
    });
    const camera = await navigator.permissions.query({ name: 'camera' as PermissionName });
    const microphone = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    return { notification, location, camera: camera.state, microphone: microphone.state };
  });
  expect(permissions).toEqual({ notification: 'denied', location: 1, camera: 'denied', microphone: 'denied' });
});

test('真实 CSP：inline/eval、远程内容、嵌套框架与外部连接受阻', async () => {
  const response = await page.reload();
  expect(response).not.toBeNull();
  const csp = response!.headers()['content-security-policy'];
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("frame-src 'none'");
  expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
  await expect(page.getByTestId('desktop-status')).toHaveText('桌面外壳已就绪');

  const blocked = await page.evaluate(async () => {
    const events: string[] = [];
    const listener = (event: SecurityPolicyViolationEvent) => { events.push(event.effectiveDirective); };
    document.addEventListener('securitypolicyviolation', listener);
    const script = document.createElement('script');
    script.textContent = 'window.__inlineExecuted = true';
    document.body.append(script);
    let networkBlocked = false;
    try { await fetch('https://example.com/private'); } catch { networkBlocked = true; }
    const image = new Image();
    const imageBlocked = new Promise<boolean>((resolve) => { image.onerror = () => resolve(true); image.onload = () => resolve(false); });
    image.src = 'https://example.com/tracker.png';
    document.body.append(image);
    const frame = document.createElement('iframe');
    frame.src = 'moye://editor/index.html';
    const frameBlocked = new Promise<void>((resolve) => {
      const onViolation = (event: SecurityPolicyViolationEvent) => {
        if (event.effectiveDirective === 'frame-src') {
          document.removeEventListener('securitypolicyviolation', onViolation);
          resolve();
        }
      };
      document.addEventListener('securitypolicyviolation', onViolation);
    });
    document.body.append(frame);
    const imageDenied = await imageBlocked;
    await frameBlocked;
    script.remove(); image.remove(); frame.remove();
    document.removeEventListener('securitypolicyviolation', listener);
    return {
      networkBlocked, imageDenied, events,
      inlineExecuted: Reflect.get(window, '__inlineExecuted') === true,
    };
  });
  expect(blocked).toMatchObject({ networkBlocked: true, imageDenied: true, inlineExecuted: false });
  expect(blocked.events).toEqual(expect.arrayContaining(['script-src-elem', 'connect-src', 'img-src', 'frame-src']));

  // Playwright page.evaluate intentionally bypasses unsafe-eval CSP through CDP.
  // Disable that CDP exemption explicitly when verifying the real page policy.
  const cdp = await page.context().newCDPSession(page);
  const evaluation = await cdp.send('Runtime.evaluate', {
    expression: `eval('window.__evalExecuted = true')`,
    allowUnsafeEvalBlockedByCSP: false,
  });
  expect(evaluation.exceptionDetails).toBeDefined();
  expect(await page.evaluate(() => Reflect.get(window, '__evalExecuted') === true)).toBe(false);
  await cdp.detach();
});

test('真实导航/窗口/协议：阻止跳转、新窗口、远程请求和非构建资源', async () => {
  expect(await page.evaluate(() => window.open('https://example.com/') === null)).toBe(true);
  expect(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);

  await desktop.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    contents.once('will-frame-navigate', (event) => {
      Reflect.set(contents, '__navigationDenied', event.defaultPrevented);
    });
  });
  await page.evaluate(() => { window.location.href = 'https://example.com/'; });
  await expect.poll(() => desktop.evaluate(({ BrowserWindow }) =>
    Reflect.get(BrowserWindow.getAllWindows()[0]!.webContents, '__navigationDenied'),
  )).toBe(true);
  expect(page.url()).toBe('moye://editor/index.html');

  const requests = await desktop.evaluate(async ({ BrowserWindow }) => {
    const session = BrowserWindow.getAllWindows()[0]!.webContents.session;
    const denied: boolean[] = [];
    for (const url of ['https://example.com/', 'file:///etc/passwd', 'moye://editor/package.json', 'moye://editor/assets/%2e%2e/package.json']) {
      try {
        const response = await session.fetch(url);
        denied.push(!response.ok);
      } catch { denied.push(true); }
    }
    return denied;
  });
  expect(requests).toEqual([true, true, true, true]);
});


test('真实应用清理：截图异常仍关闭 Electron 进程', async ({}, testInfo) => {
  // Keep the ChildProcess before close disposes Playwright's channel owner.
  const process = desktop.process();
  const closed = desktop.waitForEvent('close');
  const failure = new Error('injected screenshot failure');
  // Only the diagnostic capture failure is injected. The close operation and
  // Electron process below are real, independent of the IPC security test.
  await expect(captureAndCloseDesktop(desktop, {
    isClosed: () => false,
    screenshot: async () => { throw failure; },
  }, testInfo.outputPath('injected.png'))).rejects.toBe(failure);
  await closed;
  expect(page.isClosed()).toBe(true);
  await expect.poll(() => process.exitCode).toBe(0);
});
