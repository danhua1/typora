import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { captureAndCloseDesktop } from '../helpers/desktop-cleanup';

// Real Electron + real temporary folders. Only the native folder picker is replaced,
// because a system dialog cannot be driven by Playwright; every read, write, rename
// and trash goes through the production IPC handlers and the real file system.

let desktop: ElectronApplication;
let page: Page;
let pageErrors: string[] = [];
let cleanup: { desktop?: ElectronApplication; page?: Page } = {};
let docs: string;
let profile: string;

async function launch(): Promise<void> {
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
}

/** Replaces only the native picker; `null` simulates the user pressing Cancel. */
async function pickFolder(folder: string | null): Promise<void> {
  await desktop.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = (async () => ({ canceled: picked === null, filePaths: picked ? [picked] : [] })) as
      typeof dialog.showOpenDialog;
  }, folder);
}

/** Opens the test folder; by default also switches the sidebar to the full tree. */
async function openDocs(view: 'all' | 'recent' = 'all'): Promise<void> {
  await pickFolder(docs);
  await page.getByRole('button', { name: '打开文件夹' }).click();
  await expect(page.getByTestId('root-name')).toHaveText(path.basename(docs));
  if (view === 'all') await page.getByRole('button', { name: '全部文件' }).click();
}

const editor = () => page.getByLabel('Markdown 编辑器');
const node = (rel: string) => page.locator(`[data-path="${rel}"]`);
const dialog = (id: string) => page.getByTestId(id);
const disk = (rel: string) => readFile(path.join(docs, rel), 'utf8');
const listing = async () => (await readdir(docs, { recursive: true })).map(String).sort();

type ViewLabel = '即时' | '编辑' | '分栏' | '预览';

/** Switches the writing area to a view; the app opens in the live (即时) view. */
async function useView(label: ViewLabel): Promise<void> {
  const button = page.getByRole('button', { name: label, exact: true });
  if (await button.getAttribute('aria-pressed') !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

/** Opens a document and, unless `view` is null, shows it in that view (the plain source editor by default). */
async function openAndWait(rel: string, view: ViewLabel | null = '编辑'): Promise<void> {
  await node(rel).click();
  await expect(page.getByTestId('document-path')).toHaveText(rel);
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  if (view) await useView(view);
}

test.beforeEach(async ({}, testInfo: TestInfo) => {
  cleanup = {};
  pageErrors = [];
  profile = testInfo.outputPath('profile');
  docs = testInfo.outputPath('文档库');
  await mkdir(profile, { recursive: true });
  await mkdir(path.join(docs, 'notes'), { recursive: true });
  await writeFile(path.join(docs, 'a.md'), '# 甲\n');
  await writeFile(path.join(docs, 'b.md'), '# 乙\r\n正文\r\n');
  await writeFile(path.join(docs, 'notes', '读书笔记.md'), '读书\n');
  await writeFile(path.join(docs, 'image.png'), 'not markdown');
  await launch();
});

test.afterEach(async ({}, testInfo) => {
  await captureAndCloseDesktop(cleanup.desktop, cleanup.page, testInfo.outputPath('desktop.png'));
  expect(pageErrors).toEqual([]);
});

test('真实目录：打开/取消、文件树、检索、新建、重命名、二次确认移入回收站', async () => {
  // Cancelling the picker changes nothing.
  await pickFolder(null);
  await page.getByRole('button', { name: '打开文件夹' }).click();
  await expect(page.getByText('尚未打开文件夹')).toBeVisible();

  await openDocs();
  await expect(node('a.md')).toBeVisible();
  await expect(node('notes/读书笔记.md')).toBeVisible();
  await expect(node('image.png')).toHaveCount(0); // Non-Markdown files are not listed.
  await expect(page.getByTestId('tree-summary')).toHaveText('3 个 Markdown 文件');

  await page.getByLabel('按文件名搜索').fill('读书');
  await expect(page.getByTestId('tree-summary')).toHaveText('找到 1 个文件');
  await expect(node('a.md')).toHaveCount(0);
  await expect(node('notes/读书笔记.md')).toBeVisible();
  await page.getByLabel('按文件名搜索').fill('');

  const before = await listing();
  // Cancel and an illegal Windows name both leave the disk unchanged.
  await page.getByRole('button', { name: '新建文件', exact: true }).click();
  await dialog('name-dialog').getByLabel('名称').fill('草稿');
  await dialog('name-dialog').getByRole('button', { name: '取消' }).click();
  for (const bad of ['CON', 'a:b', 'tail.']) {
    await page.getByRole('button', { name: '新建文件', exact: true }).click();
    await dialog('name-dialog').getByLabel('名称').fill(bad);
    await dialog('name-dialog').getByRole('button', { name: '创建' }).click();
    await expect(page.getByTestId('notice')).toContainText('创建失败');
  }
  expect(await listing()).toEqual(before);

  // New folder at the root, then a new file inside it (extension added automatically).
  await page.getByRole('button', { name: '新建文件夹' }).click();
  await dialog('name-dialog').getByLabel('名称').fill('日记');
  await dialog('name-dialog').getByRole('button', { name: '创建' }).click();
  await expect(node('日记')).toBeVisible();
  expect((await stat(path.join(docs, '日记'))).isDirectory()).toBe(true);
  await page.getByRole('button', { name: '新建文件', exact: true }).click();
  await dialog('name-dialog').getByLabel('名称').fill('周一');
  await dialog('name-dialog').getByRole('button', { name: '创建' }).click();
  await expect(page.getByTestId('document-path')).toHaveText('日记/周一.md');
  expect(await disk('日记/周一.md')).toBe('');
  // An existing name is refused, not overwritten.
  await node('日记').click();
  await page.getByRole('button', { name: '新建文件', exact: true }).click();
  await dialog('name-dialog').getByLabel('名称').fill('周一.md');
  await dialog('name-dialog').getByRole('button', { name: '创建' }).click();
  await expect(page.getByTestId('notice')).toContainText('同名文件或文件夹已存在');
  expect(await listing()).toContain(path.join('日记', '周一.md'));

  // Selecting the folder above also collapsed it; expand it again to reach the file.
  await expect(node('日记')).toHaveAttribute('aria-expanded', 'false');
  await node('日记').click();
  await expect(node('日记')).toHaveAttribute('aria-expanded', 'true');

  // Rename the open document; the editor follows it.
  await node('日记/周一.md').click();
  await page.getByRole('button', { name: '重命名' }).click();
  await dialog('name-dialog').getByLabel('名称').fill('周二');
  await dialog('name-dialog').getByRole('button', { name: '重命名' }).click();
  await expect(page.getByTestId('document-path')).toHaveText('日记/周二.md');
  expect(await listing()).toContain(path.join('日记', '周二.md'));
  expect(await listing()).not.toContain(path.join('日记', '周一.md'));

  // Trash requires a second confirmation; cancelling keeps the file.
  await node('a.md').click();
  await page.getByRole('button', { name: '删除' }).click();
  await dialog('trash-dialog').getByRole('button', { name: '取消' }).click();
  expect(await disk('a.md')).toBe('# 甲\n');
  await page.getByRole('button', { name: '删除' }).click();
  await dialog('trash-dialog').getByRole('button', { name: '移入回收站' }).click();
  await expect(page.getByTestId('notice')).toContainText('已将 a.md 移入回收站');
  await expect(node('a.md')).toHaveCount(0);
  expect(await listing()).not.toContain('a.md');
  await expect(page.getByTestId('document-path')).toHaveText('未打开文档');
});

test('真实打开文件：选中单个 md 文件即打开，所在文件夹成为授权目录；取消、符号链接与非 Markdown 被拒绝', async () => {
  const openFileButton = page.getByRole('button', { name: '打开文件', exact: true });
  await pickFolder(null);
  await openFileButton.click();
  await expect(page.getByText('尚未打开文件夹')).toBeVisible();

  await pickFolder(path.join(docs, 'notes', '读书笔记.md'));
  await openFileButton.click();
  await expect(page.getByTestId('root-name')).toHaveText('notes');
  await expect(page.getByTestId('document-path')).toHaveText('读书笔记.md');
  await expect(page.getByRole('button', { name: '即时', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await useView('编辑');
  await expect(editor()).toHaveValue('读书\n');
  await expect(page.getByTestId('save-state')).toContainText('已保存');

  // Only the picked file's folder is authorized: the parent is no longer reachable.
  expect(await page.evaluate(async () => (await window.desktop.readFile('../a.md')).ok)).toBe(false);

  await editor().fill('读书\n新增\n');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('notes/读书笔记.md')).toBe('读书\n新增\n');

  await symlink(path.join(docs, 'a.md'), path.join(docs, 'notes', 'link.md'));
  for (const bad of [path.join(docs, 'notes', 'link.md'), path.join(docs, 'image.png')]) {
    await pickFolder(bad);
    await openFileButton.click();
    await expect(page.getByTestId('notice')).toContainText('无法打开文件');
    await expect(page.getByTestId('root-name')).toHaveText('notes'); // The previous folder stays authorized.
    await expect(page.getByTestId('document-path')).toHaveText('读书笔记.md');
  }
});

test('真实边界：符号链接不显示也不可读，越界与非法路径被拒绝', async () => {
  const outside = path.join(path.dirname(docs), 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'secret.md'), 'secret');
  await symlink(path.join(outside, 'secret.md'), path.join(docs, 'link.md'));
  await symlink(outside, path.join(docs, 'linked-dir'), 'dir');
  await openDocs();
  await expect(node('link.md')).toHaveCount(0);
  await expect(node('linked-dir')).toHaveCount(0);

  const results = await page.evaluate(async () => {
    const codes: Record<string, string> = {};
    const record = async (label: string, call: Promise<{ ok: boolean; code?: string }>) => {
      const result = await call;
      codes[label] = result.ok ? 'ok' : result.code!;
    };
    await record('symlink-file', window.desktop.readFile('link.md'));
    await record('symlink-dir', window.desktop.readFile('linked-dir/secret.md'));
    await record('parent', window.desktop.readFile('../outside/secret.md'));
    await record('absolute', window.desktop.readFile('/etc/hosts.md'));
    await record('backslash', window.desktop.readFile('notes\\读书笔记.md'));
    await record('not-markdown', window.desktop.readFile('image.png'));
    await record('write-through-link', window.desktop.saveFile({
      path: 'linked-dir/new.md', content: 'x', expectedHash: null, eol: 'lf', bom: false, overwrite: true,
    }));
    await record('create-reserved', window.desktop.createFile('', 'nul.md'));
    await record('rename-escape', window.desktop.renameEntry('b.md', '../b.md'));
    await record('valid', window.desktop.readFile('notes/读书笔记.md'));
    return codes;
  });
  expect(results).toEqual({
    'symlink-file': 'symlink', 'symlink-dir': 'symlink', parent: 'invalid-path', absolute: 'invalid-path',
    backslash: 'invalid-path', 'not-markdown': 'not-markdown', 'write-through-link': 'symlink',
    'create-reserved': 'invalid-name', 'rename-escape': 'invalid-name', valid: 'ok',
  });
  expect(await readdir(outside)).toEqual(['secret.md']);
});

test('真实保存：手动保存保留换行与编码、外部修改冲突、保存失败保持 dirty 与文本', async () => {
  await openDocs();
  await openAndWait('b.md');
  await expect(page.getByTestId('save-state')).toContainText('CRLF');
  await editor().fill('# 乙\n已修改\n');
  await expect(page.getByTestId('save-state')).toContainText('未保存');
  await editor().press('Control+s');
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('b.md')).toBe('# 乙\r\n已修改\r\n'); // CRLF preserved.

  // External edit while dirty: saving asks instead of silently overwriting.
  await editor().fill('编辑器版本\n');
  await writeFile(path.join(docs, 'b.md'), '外部版本\r\n');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog('conflict-dialog')).toBeVisible();
  await dialog('conflict-dialog').getByRole('button', { name: '取消' }).click();
  expect(await disk('b.md')).toBe('外部版本\r\n');
  await expect(editor()).toHaveValue('编辑器版本\n');
  await expect(page.getByTestId('save-state')).toContainText('未保存');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await dialog('conflict-dialog').getByRole('button', { name: '用编辑器内容覆盖' }).click();
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('b.md')).toBe('编辑器版本\r\n');

  // "Reload" takes the disk version and drops the edits.
  await editor().fill('将被放弃\n');
  await writeFile(path.join(docs, 'b.md'), '再次外部修改\r\n');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await dialog('conflict-dialog').getByRole('button', { name: '载入磁盘版本，放弃修改' }).click();
  await expect(editor()).toHaveValue('再次外部修改\n');
  await expect(page.getByTestId('save-state')).toContainText('已保存');

  // A write failure (read-only folder) keeps the text and the dirty state.
  test.skip(process.platform === 'win32', 'POSIX permissions');
  await openAndWait('notes/读书笔记.md');
  await editor().fill('无法写入的修改\n');
  await chmod(path.join(docs, 'notes'), 0o555);
  try {
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByTestId('notice')).toContainText('保存失败');
    await expect(editor()).toHaveValue('无法写入的修改\n');
    await expect(page.getByTestId('save-state')).toContainText('未保存');
    expect(await disk('notes/读书笔记.md')).toBe('读书\n');
    expect(await readdir(path.join(docs, 'notes'))).toEqual(['读书笔记.md']); // No temp file left behind.
  } finally {
    await chmod(path.join(docs, 'notes'), 0o755);
  }
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('notes/读书笔记.md')).toBe('无法写入的修改\n');
});

test('真实自动保存：设置持久化，停止输入后写入磁盘', async () => {
  await openDocs();
  await openAndWait('a.md');
  await page.getByLabel('自动保存').check();
  await expect(page.getByTestId('save-state')).toContainText('自动保存开');
  await editor().fill('# 甲\n自动保存的内容\n');
  await expect.poll(() => disk('a.md'), { timeout: 6_000 }).toBe('# 甲\n自动保存的内容\n');
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  const settings = JSON.parse(await readFile(path.join(profile, 'moye-state', 'settings.json'), 'utf8')) as unknown;
  expect(settings).toEqual({ autosave: true, theme: 'system' });
});

test('真实保护：切换文件与关闭窗口时保存/不保存/取消', async () => {
  await openDocs();
  await openAndWait('a.md');
  await editor().fill('甲的修改\n');

  // Switch: cancel stays put, "don't save" switches and leaves the disk untouched.
  await node('b.md').click();
  await expect(dialog('unsaved-dialog')).toBeVisible();
  await dialog('unsaved-dialog').getByRole('button', { name: '取消' }).click();
  await expect(page.getByTestId('document-path')).toHaveText('a.md');
  await expect(editor()).toHaveValue('甲的修改\n');
  await node('b.md').click();
  await dialog('unsaved-dialog').getByRole('button', { name: '不保存' }).click();
  await expect(page.getByTestId('document-path')).toHaveText('b.md');
  expect(await disk('a.md')).toBe('# 甲\n');

  // Switch with "save" writes first.
  await editor().fill('乙的修改\n');
  await node('a.md').click();
  await dialog('unsaved-dialog').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByTestId('document-path')).toHaveText('a.md');
  expect(await disk('b.md')).toBe('乙的修改\r\n');

  // Switching folders is guarded too; cancelling keeps the current folder and text.
  await editor().fill('甲再次修改\n');
  await pickFolder(docs);
  await page.getByRole('button', { name: '切换文件夹' }).click();
  await dialog('unsaved-dialog').getByRole('button', { name: '取消' }).click();
  await expect(editor()).toHaveValue('甲再次修改\n');

  // Window close: cancel keeps the window, "save" writes and then closes.
  const closeWindow = () => desktop.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.close(); });
  await closeWindow();
  await expect(dialog('unsaved-dialog')).toBeVisible();
  await dialog('unsaved-dialog').getByRole('button', { name: '取消' }).click();
  expect(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  await closeWindow();
  const closed = page.waitForEvent('close');
  await dialog('unsaved-dialog').getByRole('button', { name: '保存', exact: true }).click();
  await closed;
  expect(await disk('a.md')).toBe('甲再次修改\n');
});

test('真实恢复：进程意外退出后从私有目录恢复草稿，草稿不写入文档目录', async () => {
  await openDocs();
  await openAndWait('a.md');
  const before = await listing();
  await editor().fill('# 甲\n崩溃前未保存的内容\n');
  await expect(node('a.md').locator('.draft-badge')).toBeVisible();
  expect(await listing()).toEqual(before); // Nothing is written next to the user's files.
  const draftRoots = await readdir(path.join(profile, 'moye-state', 'drafts'));
  expect(draftRoots).toHaveLength(1);

  // Simulate a crash: no close handlers, no save.
  const exited = new Promise((resolve) => desktop.process().once('exit', resolve));
  desktop.process().kill('SIGKILL');
  await exited;
  cleanup = {};
  expect(await disk('a.md')).toBe('# 甲\n');

  await launch();
  await openDocs();
  await expect(page.getByRole('region', { name: '恢复草稿' })).toContainText('a.md');
  // Discard is offered but cancel first: nothing changes.
  await node('a.md').click();
  await dialog('draft-dialog').getByRole('button', { name: '取消' }).click();
  await expect(page.getByTestId('document-path')).toHaveText('未打开文档');
  await node('a.md').click();
  await dialog('draft-dialog').getByRole('button', { name: '恢复草稿' }).click();
  await useView('编辑');
  await expect(editor()).toHaveValue('# 甲\n崩溃前未保存的内容\n');
  await expect(page.getByTestId('save-state')).toContainText('未保存');
  await editor().press('Control+s');
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('a.md')).toBe('# 甲\n崩溃前未保存的内容\n');
  await expect(page.getByRole('region', { name: '恢复草稿' })).toHaveCount(0);
});

test('真实预览：分栏即时渲染、切换视图、恶意 HTML 与危险链接不执行、保存后重开原文不变', async () => {
  const hostile = [
    '# 标题一',
    '',
    '**粗体** *斜体* ~~删除~~ `代码` [跳到第二节](#第二节)',
    '',
    '- [x] 完成',
    '- [ ] 待办',
    '',
    '| 名称 | 数量 |',
    '| :--- | ---: |',
    '| 甲 | 1 |',
    '',
    '<script>window.__pwned = 1</script>',
    '',
    '<img src=x onerror="window.__pwned = 2">',
    '',
    '[恶意](javascript:window.__pwned=3) [外链](https://example.com) ![远程图](https://tracker.example/p.gif)',
    '',
    '## 第二节',
    '',
    '```js',
    'alert(1)',
    '```',
    '',
  ].join('\n');
  await writeFile(path.join(docs, 'preview.md'), hostile);
  await openDocs();
  await openAndWait('preview.md', '分栏');

  // Split view: source and preview side by side.
  const preview = page.getByTestId('preview');
  await expect(editor()).toBeVisible();
  await expect(preview).toBeVisible();
  await expect(preview.locator('h1')).toHaveText('标题一');
  await expect(preview.locator('h2')).toHaveText('第二节');
  await expect(preview.locator('strong')).toHaveText('粗体');
  await expect(preview.locator('em')).toHaveText('斜体');
  await expect(preview.locator('del')).toHaveText('删除');
  await expect(preview.locator('.inline-code')).toHaveText('代码');
  await expect(preview.locator('input[type="checkbox"]')).toHaveCount(2);
  await expect(preview.locator('input[type="checkbox"]').first()).toBeChecked();
  await expect(preview.locator('th')).toHaveText(['名称', '数量']);
  await expect(preview.locator('pre code')).toHaveText('alert(1)');

  // Raw HTML is shown literally and never runs; no remote image is requested.
  await expect(preview).toContainText('<script>window.__pwned = 1</script>');
  await expect(preview).toContainText('<img src=x onerror="window.__pwned = 2">');
  await expect(preview.locator('script, img, iframe, object, embed')).toHaveCount(0);
  await expect(preview.locator('.image-placeholder')).toContainText('远程图');

  // Links never navigate: dangerous ones are blocked, external ones only explain themselves.
  await preview.getByText('恶意').click();
  await expect(page.getByTestId('notice')).toContainText('已拦截不安全的链接');
  await preview.getByText('外链').click();
  await expect(page.getByTestId('notice')).toContainText('外部链接不会在应用内打开');
  await preview.getByText('跳到第二节').click();
  expect(await page.evaluate(() => ({
    pwned: (window as unknown as { __pwned?: number }).__pwned,
    url: location.href,
    hrefs: Array.from(document.querySelectorAll('.markdown-body a[href]'), (a) => a.getAttribute('href')),
  }))).toEqual({ pwned: undefined, url: 'moye://editor/index.html', hrefs: ['#第二节'] });

  // Typing updates the preview live.
  await editor().fill(`${hostile}\n### 新增小节\n`);
  await expect(preview.locator('h3')).toHaveText('新增小节');
  await expect(page.getByTestId('save-state')).toContainText('未保存');

  // Preview-only hides the editor; edit-only hides the preview; Ctrl+/ cycles the modes.
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(editor()).toBeHidden(); // Kept mounted so caret and undo history survive the switch.
  await expect(preview).toBeVisible();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(preview).toHaveCount(0);
  await expect(editor()).toHaveValue(`${hostile}\n### 新增小节\n`);
  await editor().press('Control+/');
  await expect(page.getByRole('button', { name: '分栏' })).toHaveAttribute('aria-pressed', 'true');
  await expect(preview).toBeVisible();

  // Save and reopen: the source on disk is exactly what was typed, unchanged by rendering.
  await editor().press('Control+s');
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('preview.md')).toBe(`${hostile}\n### 新增小节\n`);
  await openAndWait('a.md', null);
  await openAndWait('preview.md', null);
  await expect(editor()).toHaveValue(`${hostile}\n### 新增小节\n`);
  await expect(preview.locator('h3')).toHaveText('新增小节');
});

test('侧边栏：默认只列出打开/编辑过的文件，可收起展开，列表按文件夹持久保存', async () => {
  await openDocs('recent');
  const sidebar = page.getByTestId('sidebar');
  const recentNav = page.getByRole('navigation', { name: '最近文件' });
  await expect(recentNav).toContainText('还没有打开或编辑过的文件');
  await expect(node('a.md')).toHaveCount(0);
  await expect(page.getByTestId('tree-summary')).toHaveText('最近 0 个文件 · 共 3 个');

  // Files appear in the list once they are opened, most recent first.
  await page.getByRole('button', { name: '全部文件' }).click();
  await openAndWait('a.md');
  await openAndWait('notes/读书笔记.md');
  await page.getByRole('button', { name: '最近文件' }).click();
  await expect(recentNav.locator('[data-path]')).toHaveCount(2);
  expect(await recentNav.locator('[data-path]').evaluateAll((items) => items.map((item) => item.getAttribute('data-path'))))
    .toEqual(['notes/读书笔记.md', 'a.md']);
  await expect(node('b.md')).toHaveCount(0); // Never touched, so not listed.
  await expect(page.getByTestId('tree-summary')).toHaveText('最近 2 个文件 · 共 3 个');

  // Search filters within the recent list.
  await page.getByLabel('按文件名搜索').fill('读书');
  await expect(page.getByTestId('tree-summary')).toHaveText('找到 1 个文件');
  await expect(node('a.md')).toHaveCount(0);
  await page.getByLabel('按文件名搜索').fill('');

  // Collapse with the button, expand with the keyboard shortcut.
  await page.getByRole('button', { name: '收起侧边栏' }).click();
  await expect(sidebar).toHaveClass(/collapsed/u);
  await expect(page.getByLabel('按文件名搜索')).toHaveCount(0);
  await expect(page.getByTestId('document-path')).toHaveText('notes/读书笔记.md'); // The document stays open.
  await editor().click();
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(sidebar).not.toHaveClass(/collapsed/u);
  await expect(page.getByRole('button', { name: '收起侧边栏' })).toHaveAttribute('aria-expanded', 'true');

  // The list survives a restart of the app, per authorized folder.
  await desktop.close();
  cleanup = {};
  await launch();
  await openDocs('recent');
  await expect(page.getByRole('navigation', { name: '最近文件' }).locator('[data-path]')).toHaveCount(2);
  await expect(page.getByTestId('tree-summary')).toHaveText('最近 2 个文件 · 共 3 个');
});

test('写作工具：格式快捷键、撤销重做、查找替换、大纲跳转与明暗主题', async () => {
  await writeFile(path.join(docs, 'write.md'), '# 开头\n\n猫和猫\n\n## 第二节\n\n结尾\n');
  await openDocs();
  await openAndWait('write.md');
  const source = () => editor().inputValue();

  // Bold wraps the selection; undo restores it through the native history, redo reapplies.
  await editor().click();
  await editor().evaluate((area: HTMLTextAreaElement) => { area.setSelectionRange(6, 9); });
  await page.keyboard.press('ControlOrMeta+b');
  expect(await source()).toBe('# 开头\n\n**猫和猫**\n\n## 第二节\n\n结尾\n');
  await page.getByRole('button', { name: '撤销' }).click();
  expect(await source()).toBe('# 开头\n\n猫和猫\n\n## 第二节\n\n结尾\n');
  await page.getByRole('button', { name: '重做' }).click();
  expect(await source()).toBe('# 开头\n\n**猫和猫**\n\n## 第二节\n\n结尾\n');
  await page.keyboard.press('ControlOrMeta+z');
  expect(await source()).toBe('# 开头\n\n猫和猫\n\n## 第二节\n\n结尾\n');

  // Heading shortcut on the caret line.
  await editor().evaluate((area: HTMLTextAreaElement) => { area.setSelectionRange(19, 19); });
  await page.keyboard.press('ControlOrMeta+3');
  expect(await source()).toBe('# 开头\n\n猫和猫\n\n## 第二节\n\n### 结尾\n');
  await expect(page.getByTestId('save-state')).toContainText('未保存');

  // Find counts and steps through matches; replace-all is a single undo step.
  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-bar');
  await expect(bar).toBeVisible();
  await bar.getByLabel('查找', { exact: true }).fill('猫');
  await expect(page.getByTestId('find-count')).toHaveText('1/2');
  await bar.getByLabel('查找', { exact: true }).press('Enter');
  await expect(page.getByTestId('find-count')).toHaveText('2/2');
  await bar.getByRole('button', { name: '替换', exact: true }).click();
  await bar.getByLabel('替换为').fill('狗');
  await bar.getByRole('button', { name: '全部替换' }).click();
  expect(await source()).toBe('# 开头\n\n狗和狗\n\n## 第二节\n\n### 结尾\n');
  await expect(page.getByTestId('find-count')).toHaveText('无结果');
  await page.getByRole('button', { name: '撤销' }).click();
  expect(await source()).toBe('# 开头\n\n猫和猫\n\n## 第二节\n\n### 结尾\n');
  await bar.getByLabel('查找', { exact: true }).press('Escape');
  await expect(bar).toHaveCount(0);

  // Outline lists the headings and jumps the caret to one.
  await page.keyboard.press('ControlOrMeta+Shift+o');
  const outline = page.getByTestId('outline');
  await expect(outline.getByRole('button')).toHaveText(['开头', '第二节', '结尾']);
  await outline.getByRole('button', { name: '第二节' }).click();
  expect(await editor().evaluate((area: HTMLTextAreaElement) => area.selectionStart)).toBe(11);
  await expect(outline.getByRole('button', { name: '第二节' })).toHaveAttribute('aria-current', 'location');

  // Save writes exactly the source text.
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('write.md')).toBe('# 开头\n\n猫和猫\n\n## 第二节\n\n### 结尾\n');

  // Theme follows the setting and survives a restart.
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  await page.getByLabel('主题').selectOption('dark');
  expect(await theme()).toBe('dark');
  await page.getByLabel('主题').selectOption('light');
  expect(await theme()).toBe('light');
  await page.getByLabel('主题').selectOption('dark');
  await expect.poll(async () => readFile(path.join(profile, 'moye-state', 'settings.json'), 'utf8')
    .then((raw) => JSON.parse(raw) as unknown, () => null))
    .toEqual({ autosave: false, theme: 'dark' });
  await desktop.close();
  cleanup = {};
  await launch();
  await expect(page.getByLabel('主题')).toHaveValue('dark');
  expect(await theme()).toBe('dark');
});

test('本地图片：授权目录内的图片显示，越界、符号链接、伪装文件与远程图片不加载', async () => {
  // A real 1×1 PNG, so the <img> has to decode for naturalWidth to be non-zero.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/1j7PZwAAAABJRU5ErkJggg==', 'base64');
  const outside = path.join(path.dirname(docs), 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'secret.png'), png);
  await mkdir(path.join(docs, 'notes', 'img'), { recursive: true });
  await writeFile(path.join(docs, 'notes', 'img', '图 1.png'), png);
  await writeFile(path.join(docs, 'pic.png'), png);
  await writeFile(path.join(docs, 'fake.png'), '<svg onload="window.__pwned=1"></svg>');
  await symlink(path.join(outside, 'secret.png'), path.join(docs, 'notes', 'link.png'));
  await writeFile(path.join(docs, 'notes', 'pics.md'), [
    '![相对](img/%E5%9B%BE%201.png)',
    '![上级](../pic.png)',
    '![越界](../../outside/secret.png)',
    '![链接](link.png)',
    '![伪装](../fake.png)',
    '![远程](https://tracker.example/p.gif)',
    '',
  ].join('\n'));
  await openDocs();
  await openAndWait('notes/pics.md', '分栏');

  const preview = page.getByTestId('preview');
  const shown = preview.locator('img.local-image');
  await expect(shown).toHaveCount(2);
  await expect(shown.nth(0)).toHaveAttribute('data-path', 'notes/img/图 1.png');
  await expect(shown.nth(1)).toHaveAttribute('data-path', 'pic.png');
  for (const index of [0, 1]) {
    await expect.poll(() => shown.nth(index).evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1);
    expect(await shown.nth(index).getAttribute('src')).toMatch(/^blob:moye:\/\//u);
  }
  const placeholders = preview.locator('.image-placeholder');
  await expect(placeholders).toHaveCount(4);
  await expect(placeholders.nth(0)).toContainText('越界');
  await expect(placeholders.nth(1)).toContainText('链接');
  await expect(placeholders.nth(2)).toContainText('伪装');
  await expect(placeholders.nth(3)).toContainText('远程');

  // The bridge itself refuses everything outside the folder, whatever the renderer asks for.
  const codes = await page.evaluate(async () => {
    const out: Record<string, string> = {};
    for (const [label, rel] of [['parent', '../outside/secret.png'], ['absolute', '/etc/x.png'], ['link', 'notes/link.png'],
      ['fake', 'fake.png'], ['markdown', 'notes/pics.md'], ['ok', 'pic.png']] as const) {
      const result = await window.desktop.readImage(rel);
      out[label] = result.ok ? 'ok' : result.code;
    }
    return out;
  });
  expect(codes).toEqual({ parent: 'invalid-path', absolute: 'invalid-path', link: 'symlink', fake: 'not-image', markdown: 'not-image', ok: 'ok' });
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(await disk('notes/pics.md')).toContain('![相对](img/%E5%9B%BE%201.png)');
});

test('即时排版：默认单栏渲染，光标所在块显示源码，输入法/撤销/方向键/切换源码，保存原文不变', async () => {
  const original = [
    '# 标题',
    '',
    '第一段 **粗体** 文字',
    '',
    '- [ ] 任务',
    '- 项目',
    '',
    '> 引用',
    '',
    '```js',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
    '',
    '| 甲 | 乙 |',
    '| - | - |',
    '| 1 | 2 |',
    '',
    '[链接](#标题) ![图](pic.png)',
    '',
  ].join('\n');
  await writeFile(path.join(docs, 'live.md'), original);
  await writeFile(path.join(docs, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
  await openDocs();
  await openAndWait('live.md', null);

  // The live view is the default: everything rendered, no source shown, the plain editor hidden.
  await expect(page.getByRole('button', { name: '即时', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const live = page.getByTestId('live-view');
  const source = page.getByLabel('当前段落源码');
  await expect(editor()).toBeHidden();
  await expect(source).toHaveCount(0);
  await expect(live.locator('h1')).toHaveText('标题');
  await expect(live.locator('strong')).toHaveText('粗体');
  await expect(live.locator('input[type="checkbox"]')).toHaveCount(1);
  await expect(live.locator('blockquote')).toHaveText('引用');
  await expect(live.locator('pre code')).toHaveText('const a = 1;\n\nconst b = 2;'); // One block despite the blank line.
  await expect(live.locator('th')).toHaveText(['甲', '乙']);
  await expect(live.locator('a.md-link')).toHaveText('链接');
  await expect(live.locator('img.local-image')).toHaveAttribute('data-path', 'pic.png');

  // Clicking rendered text opens just that block as source; the others stay rendered.
  await live.locator('strong').click();
  await expect(source).toHaveValue('第一段 **粗体** 文字');
  await expect(live.locator('strong')).toHaveCount(0);
  await expect(live.locator('h1')).toHaveText('标题');
  await page.keyboard.press('End');
  await page.keyboard.insertText('，继续');
  await expect(source).toHaveValue('第一段 **粗体** 文字，继续');
  await expect(page.getByTestId('save-state')).toContainText('未保存');

  // A real IME composition (pinyin, then commit) lands as typed and is its own undo step.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  await expect(source).toHaveValue('第一段 **粗体** 文字，继续zhong');
  await cdp.send('Input.insertText', { text: '中' });
  await cdp.detach();
  await expect(source).toHaveValue('第一段 **粗体** 文字，继续中');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(source).toHaveValue('第一段 **粗体** 文字，继续');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(source).toHaveValue('第一段 **粗体** 文字，继续中');

  // Leaving the block renders it again.
  await page.keyboard.press('Escape');
  await expect(source).toHaveCount(0);
  await expect(live.locator('strong')).toHaveText('粗体');
  await expect(live).toContainText('文字，继续中');

  // Arrow keys move between blocks at their first/last line.
  await live.locator('h1').click();
  await expect(source).toHaveValue('# 标题');
  await page.keyboard.press('ArrowDown');
  await expect(source).toHaveValue('第一段 **粗体** 文字，继续中');
  await page.keyboard.press('ArrowUp');
  await expect(source).toHaveValue('# 标题');
  await expect(live.locator('strong')).toHaveText('粗体');

  // The fenced block opens whole, blank line included.
  await live.locator('pre code').click();
  await expect(source).toHaveValue('```js\nconst a = 1;\n\nconst b = 2;\n```');
  await page.keyboard.press('Escape');

  // Ctrl/Cmd+/ switches to the source view: exactly the original text plus what was typed.
  const expected = original.replace('第一段 **粗体** 文字', '第一段 **粗体** 文字，继续中');
  await page.keyboard.press('ControlOrMeta+/');
  await expect(page.getByRole('button', { name: '编辑', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor()).toBeVisible();
  await expect(editor()).toHaveValue(expected);
  await useView('即时');
  await expect(live.locator('h1')).toHaveText('标题');

  // Saving writes the source byte for byte; rendering never rewrites it.
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('save-state')).toContainText('已保存');
  expect(await disk('live.md')).toBe(expected);
});
