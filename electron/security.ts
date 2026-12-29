export const DOCUMENT_URL = 'moye://editor/index.html';
export const APP_INFO_CHANNEL = 'desktop:app-info';

// HTTP headers, not a permissive development-only policy. No inline/eval scripts,
// remote connections, frames, forms, workers, objects, or remote image/font loads.
// `blob:` images are the renderer's own copies of local images the main process
// read from inside the authorized folder; nothing remote can become a blob URL.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function rendererAssetPath(rawURL: string): string | null {
  // Accept only canonical build assets, never generic file paths or URL-decoded paths.
  if (rawURL === DOCUMENT_URL) return 'index.html';
  const match = /^moye:\/\/editor\/(assets\/[A-Za-z0-9_-]+\.(?:js|css))$/.exec(rawURL);
  return match?.[1] ?? null;
}

export function assertNoArguments(args: readonly unknown[]): void {
  if (args.length !== 0) throw new Error('此接口不接受参数');
}

export interface IPCSource {
  sender: unknown;
  senderFrame: unknown;
}

export interface TrustedWindow {
  isDestroyed: () => boolean;
  webContents: {
    isDestroyed: () => boolean;
    mainFrame: { url: string };
  };
}

export function assertTrustedIPC(source: IPCSource, window: TrustedWindow | null): void {
  if (
    !window || window.isDestroyed() || window.webContents.isDestroyed() ||
    source.sender !== window.webContents ||
    source.senderFrame !== window.webContents.mainFrame ||
    window.webContents.mainFrame.url !== DOCUMENT_URL
  ) {
    throw new Error('拒绝不可信的桌面请求');
  }
}

export function secureWebPreferences(preload: string) {
  return {
    preload,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    safeDialogs: true,
    devTools: false,
  } as const;
}
