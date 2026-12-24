interface DesktopCapture {
  isClosed(): boolean;
  screenshot(options: { path: string; timeout: number }): Promise<unknown>;
}

interface DesktopApplication {
  close(): Promise<unknown>;
}

export async function captureAndCloseDesktop(
  desktop: DesktopApplication | undefined,
  page: DesktopCapture | undefined,
  screenshotPath: string,
): Promise<void> {
  try {
    if (page && !page.isClosed()) {
      // Diagnostics must leave time in the teardown budget for application shutdown.
      await page.screenshot({ path: screenshotPath, timeout: 5_000 });
    }
  } finally {
    // Preserve screenshot failures as failures, but never let them skip app.close().
    await desktop?.close();
  }
}
