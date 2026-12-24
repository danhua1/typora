import { describe, expect, it, vi } from 'vitest';
import { captureAndCloseDesktop } from '../helpers/desktop-cleanup';

describe('desktop diagnostic teardown', () => {
  it('captures before closing and gives diagnostics a bounded timeout', async () => {
    const order: string[] = [];
    const screenshot = vi.fn(async () => { order.push('capture'); });
    const close = vi.fn(async () => { order.push('close'); });
    await captureAndCloseDesktop({ close }, { isClosed: () => false, screenshot }, 'desktop.png');
    expect(order).toEqual(['capture', 'close']);
    expect(screenshot).toHaveBeenCalledWith({ path: 'desktop.png', timeout: 5_000 });
  });

  it('always closes when screenshot rejects, and does not hide the screenshot error', async () => {
    const failure = new Error('screenshot failed');
    const close = vi.fn(async () => {});
    await expect(captureAndCloseDesktop({ close }, {
      isClosed: () => false,
      screenshot: async () => { throw failure; },
    }, 'desktop.png')).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes after a partially failed setup without a page', async () => {
    const close = vi.fn(async () => {});
    await captureAndCloseDesktop({ close }, undefined, 'desktop.png');
    expect(close).toHaveBeenCalledOnce();
  });

  it('skips capture for an already closed page but still closes the application', async () => {
    const screenshot = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    await captureAndCloseDesktop({ close }, { isClosed: () => true, screenshot }, 'desktop.png');
    expect(screenshot).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('tolerates setup failing before launch and propagates application close errors', async () => {
    await expect(captureAndCloseDesktop(undefined, undefined, 'desktop.png')).resolves.toBeUndefined();
    const failure = new Error('close failed');
    await expect(captureAndCloseDesktop({ close: async () => { throw failure; } }, undefined, 'desktop.png')).rejects.toBe(failure);
  });
});
