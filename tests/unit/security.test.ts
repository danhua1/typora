import { describe, expect, it } from 'vitest';
import {
  APP_INFO_CHANNEL, CONTENT_SECURITY_POLICY, DOCUMENT_URL,
  assertNoArguments, assertTrustedIPC, rendererAssetPath, secureWebPreferences,
} from '../../electron/security';

function sourceFixture() {
  const mainFrame = { url: DOCUMENT_URL };
  const webContents = { mainFrame, isDestroyed: () => false };
  const window = { webContents, isDestroyed: () => false };
  return { window, source: { sender: webContents, senderFrame: mainFrame } };
}

describe('IPC trust boundary', () => {
  it('allows the current live window main frame at the exact document URL', () => {
    const { window, source } = sourceFixture();
    expect(() => assertTrustedIPC(source, window)).not.toThrow();
    expect(APP_INFO_CHANNEL).toBe('desktop:app-info');
  });
  it('rejects absent/destroyed windows, foreign webContents and subframes', () => {
    const { window, source } = sourceFixture();
    expect(() => assertTrustedIPC(source, null)).toThrow('不可信');
    expect(() => assertTrustedIPC(source, { ...window, isDestroyed: () => true })).toThrow('不可信');
    expect(() => assertTrustedIPC(source, {
      ...window, webContents: { ...window.webContents, isDestroyed: () => true },
    })).toThrow('不可信');
    expect(() => assertTrustedIPC({ ...source, sender: {} }, window)).toThrow('不可信');
    expect(() => assertTrustedIPC({ ...source, senderFrame: { url: DOCUMENT_URL } }, window)).toThrow('不可信');
    expect(() => assertTrustedIPC({ ...source, senderFrame: null }, window)).toThrow('不可信');
  });
  it.each(['https://example.com/', 'file:///index.html', 'moye://editor.evil/index.html',
    'moye://editor/index.html?x=1', 'moye://editor/index.html#frame', 'about:blank'])('rejects URL %s', (url) => {
    const { window, source } = sourceFixture();
    window.webContents.mainFrame.url = url;
    expect(() => assertTrustedIPC(source, window)).toThrow('不可信');
  });
  it('accepts zero arguments and rejects every supplied argument, even undefined', () => {
    expect(() => assertNoArguments([])).not.toThrow();
    for (const arg of [undefined, null, 1, 'path', { channel: 'fs' }, []]) {
      expect(() => assertNoArguments([arg])).toThrow('不接受参数');
    }
  });
});

describe('renderer asset allowlist', () => {
  it.each([
    [DOCUMENT_URL, 'index.html'],
    ['moye://editor/assets/index-A_12-z.js', 'assets/index-A_12-z.js'],
    ['moye://editor/assets/index-C4.css', 'assets/index-C4.css'],
  ])('allows %s', (url, expected) => { expect(rendererAssetPath(url)).toBe(expected); });
  it.each([
    'https://example.com/a.js', 'file:///etc/passwd', 'moye://other/index.html',
    'moye://editor:80/index.html', 'moye://user@editor/index.html',
    'moye://editor/../package.json', 'moye://editor/assets/../../package.json',
    'moye://editor/assets/%2e%2e/main.js', 'moye://editor/assets/%2fsecret.js',
    'moye://editor/assets/..\\secret.js', 'moye://editor/assets/foo.js?x=1',
    'moye://editor/assets/foo.js#x', 'moye://editor/index.html?x=1',
    'moye://editor/assets/foo.svg', 'moye://editor/assets/foo.js/map', '',
  ])('denies %s', (url) => { expect(rendererAssetPath(url)).toBeNull(); });
});

describe('hardened renderer configuration', () => {
  it('enforces isolation and disables Node, webviews and insecure content', () => {
    expect(secureWebPreferences('/app/preload.cjs')).toEqual({
      preload: '/app/preload.cjs', sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      navigateOnDragDrop: false, safeDialogs: true, devTools: false,
    });
  });
  it('denies inline/eval scripts, remote connections, frames and objects by CSP', () => {
    for (const directive of ["default-src 'none'", "script-src 'self'", "style-src 'self'",
      "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'",
      "form-action 'none'", "frame-ancestors 'none'", "worker-src 'none'"]) {
      expect(CONTENT_SECURITY_POLICY.split('; ')).toContain(directive);
    }
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-inline|unsafe-eval|https?:|\*/);
  });
});
