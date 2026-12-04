/**
 * The desktop app (Tauri + WebView2) end to end. Run with
 * `node scripts/e2e-desktop.mjs`, which starts from empty app data and puts
 * the real data back afterwards.
 *
 * The spec launches the built papyr-app.exe and attaches to its WebView2
 * over CDP. Everything behind the window is the real thing: the Rust
 * commands, SQLite, the files under the app data folder, pdflatex, and the
 * AI calls made from Rust. The native file dialogs are answered through
 * Windows UI Automation (file-dialog.ps1), since Playwright cannot reach
 * them.
 */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const EXE = process.env.PAPYR_DESKTOP_EXE || '';
const EXAMPLES = process.env.PAPYR_EXAMPLES || path.resolve('docs/example');
const AI_URL = process.env.PAPYR_LOCAL_AI_URL || '';
const RELAY = process.env.PAPYR_RELAY_URL || 'ws://localhost:8899';
const APPDATA = process.env.PAPYR_APPDATA_DIR || '';
const OUT = path.resolve(process.env.PAPYR_E2E_DIR || 'test-results/selfhost', 'desktop');
const PDFS = readdirSync(EXAMPLES).filter(f => f.toLowerCase().endsWith('.pdf')).map(f => path.join(EXAMPLES, f));
const READ_DOC = /FFT-RDNet/;
const CDP_PORT = 9333;

const MAIN_TEX = [
  '\\documentclass{article}',
  '\\begin{document}',
  'Desktop start.',
  '% guest edits go below',
  '\\immediate\\write18{echo pwned > pwned.txt}',
  '\\end{document}',
  '',
].join('\n');

test.describe.configure({ mode: 'serial' });

let proc: ChildProcess | null = null;
let cdp: Browser | null = null;
let app: Page;
let web: Browser | null = null;
let editLink = '';

async function launch(): Promise<Page> {
  proc = spawn(EXE, [], {
    stdio: 'ignore',
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}` },
  });
  const end = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok) break; } catch { /* starting */ }
    if (Date.now() > end) throw new Error('WebView2 never opened its debugging port');
    await new Promise(r => setTimeout(r, 300));
  }
  cdp = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const ctx = cdp.contexts()[0];
  await expect.poll(() => ctx.pages().filter(p => !p.url().startsWith('about:')).length, { timeout: 30_000 }).toBeGreaterThan(0);
  const page = ctx.pages().find(p => !p.url().startsWith('about:'))!;
  page.on('pageerror', e => console.log('[desktop pageerror]', e.message));
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.log(`[desktop ${m.type()}]`, m.text()); });
  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 30_000 });
  return page;
}

/**
 * Answers the native file dialog the app opens, through Windows UI
 * Automation (file-dialog.ps1): it types the paths into "File name" and
 * presses Open or Save, as a person would.
 */
async function answerFileDialog(paths: string[]) {
  const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.resolve('e2e-desktop/file-dialog.ps1'), '-ProcessId', String(proc!.pid), '-Paths', paths.join('|')],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  ps.stderr.on('data', d => { err += d; });
  ps.stdout.on('data', d => { err += d; });
  const code = await new Promise<number>(r => ps.on('exit', c => r(c ?? 1)));
  expect(code, `file dialog: ${err.trim()}`).toBe(0);
}

/** Quits the way a person does, by closing the window (WM_CLOSE), so
 * WebView2 flushes its storage; forces only if the app hangs. */
async function quit() {
  await cdp?.close().catch(() => {});
  cdp = null;
  const p = proc;
  proc = null;
  if (!p?.pid || p.exitCode !== null) return;
  const exited = new Promise<boolean>(r => p.once('exit', () => r(true)));
  spawnSync('taskkill', ['/PID', String(p.pid)], { stdio: 'ignore' });
  const clean = await Promise.race([exited, new Promise<boolean>(r => setTimeout(() => r(false), 15_000))]);
  if (!clean) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 1000));
}

async function nav(page: Page, label: string) {
  await page.locator('.nav-item', { hasText: label }).first().click();
}

async function openSettings(page: Page) {
  await page.locator('header button', { has: page.locator('span', { hasText: /^settings$/ }) }).first().click();
  await expect(page.locator('.modal-title', { hasText: 'Settings' })).toBeVisible();
}

const editorText = (page: Page) => page.locator('.cm-content').innerText();

async function typeAtEnd(page: Page, text: string) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

async function selectLine(page: Page, index: number) {
  const selected = await page.evaluate((i) => {
    const spans = Array.from(document.querySelectorAll('.pdf-viewer-area .textLayer span'))
      .filter(s => /\w{4,}/.test(s.textContent ?? ''));
    const span = spans[i];
    if (!span) return null;
    span.scrollIntoView({ block: 'center' });
    const range = document.createRange();
    range.selectNodeContents(span);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    span.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return span.textContent;
  }, index);
  expect(selected, `text layer has a span #${index}`).toBeTruthy();
  await expect(page.locator('.floating-toolbar')).toBeVisible();
}

/** Every file under dir, recursively. */
function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(n => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** The text of the newest compiled PDF in the app's LaTeX projects. */
async function compiledPdfText(): Promise<string> {
  const pdfs = walk(path.join(APPDATA, 'tex')).filter(f => f.endsWith('.pdf'))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  expect(pdfs.length, 'a compiled PDF in the project folder').toBeGreaterThan(0);
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(pdfs[0])) }).promise;
  const page = await doc.getPage(1);
  const content = await page.getTextContent();
  return content.items.map((i: any) => i.str).join(' ');
}

async function recompile(page: Page) {
  const btn = page.getByRole('button', { name: 'Recompile' });
  await expect(btn).toBeEnabled({ timeout: 30_000 });
  await btn.click();
  await expect(page.getByRole('button', { name: 'Recompile' })).toBeEnabled({ timeout: 120_000 });
}

test.beforeAll(async () => {
  expect(EXE, 'PAPYR_DESKTOP_EXE (run through scripts/e2e-desktop.mjs)').toBeTruthy();
  expect(APPDATA, 'PAPYR_APPDATA_DIR (run through scripts/e2e-desktop.mjs)').toBeTruthy();
  app = await launch();
});

// The desktop window is not a Playwright-launched page, so Playwright's own
// screenshot-on-failure does not cover it.
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus && app && !app.isClosed()) {
    await info.attach('desktop window', { body: await app.screenshot().catch(() => Buffer.alloc(0)), contentType: 'image/png' });
  }
});

test.afterAll(async () => {
  await web?.close().catch(() => {});
  await quit();
});

test('starts as the desktop app, without the sign-in gate', async () => {
  expect(await app.evaluate(() => '__TAURI_INTERNALS__' in window)).toBe(true);
  await expect(app.getByTestId('sign-in-gate')).toHaveCount(0);
  // The browser-only notice must not show on desktop.
  await expect(app.getByText('Compiling needs the desktop app')).toHaveCount(0);
  // The bundled icon and text fonts load (#99): without them icons are
  // drawn as their names ("library_books").
  // document.fonts.check() is also true when no such face exists at all, so
  // require a face of each family that actually loaded.
  await expect.poll(() => app.evaluate(async () => {
    await document.fonts.ready;
    const loaded = new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/"/g, '')));
    return ['Material Symbols Outlined', 'Inter Variable', 'Manrope Variable'].filter(f => !loaded.has(f));
  })).toEqual([]);
});

test('imports every example PDF through the native import', async () => {
  expect(PDFS.length).toBeGreaterThan(0);
  await nav(app, 'Library');
  await app.locator('.library-view').getByRole('button', { name: 'Upload Document' }).click();
  await answerFileDialog(PDFS);
  await expect(app.locator('.doc-card-title')).toHaveCount(PDFS.length, { timeout: 60_000 });
  // import_pdf copies each file into the app's own folder.
  expect(walk(path.join(APPDATA, 'documents')).filter(f => f.endsWith('.pdf')).length).toBe(PDFS.length);
});

test('reads a PDF from disk: renders, pages, zooms', async () => {
  await app.locator('.doc-card-title', { hasText: READ_DOC }).first().click();
  await expect(app.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await expect(app.locator('.textLayer span').first()).toBeAttached({ timeout: 30_000 });
  await expect(app.locator('.pdf-page-nav')).toHaveText('1 / 21');
  await app.locator('.pdf-nav-btn').nth(1).click();
  await expect(app.locator('.pdf-page-nav')).toHaveText('2 / 21');
  await app.locator('.pdf-nav-btn').nth(0).click();
  await app.getByTitle('Zoom in').click();
  await app.getByTitle('Zoom out').click();
  await expect(app.locator('.textLayer span').first()).toBeAttached();
});

test('highlights, notes and a citation go to SQLite', async () => {
  await selectLine(app, 0);
  await app.locator('.float-btn.hl-btn').click();
  // No wait here on purpose: the next selection can come before the save
  // returns, and must keep its toolbar (#96).
  for (let i = 1; i <= 5; i++) {
    await selectLine(app, i * 3);
    await app.locator('.float-btn.note-btn').click();
    await expect(app.locator('.floating-toolbar')).toHaveCount(0);
  }
  await selectLine(app, 20);
  await app.locator('.float-btn.cite-btn').click();
  await expect(app.locator('aside').getByText(/@article\{|xiang|unknown/i).first()).toBeVisible();
  await nav(app, 'Notes');
  await expect(app.locator('.note-card-content')).toHaveCount(5);
});

test('global search and the knowledge graph', async () => {
  await nav(app, 'Library');
  const back = app.getByRole('button', { name: /Back to Library/ });
  if (await back.isVisible()) await back.click();
  await app.getByPlaceholder(/Search/).fill('FFT-RDNet');
  await expect(app.locator('.doc-card-title')).toHaveCount(1);
  await app.getByPlaceholder(/Search/).fill('');
  await expect(app.locator('.doc-card-title')).toHaveCount(PDFS.length);
  await nav(app, 'Knowledge Graph');
  await expect(app.locator('.graph-svg')).toBeVisible();
});

test.describe('local AI through the Rust backend (llama.cpp, CPU)', () => {
  test.skip(!AI_URL, 'no local AI server: set PAPYR_LLAMA_SERVER and PAPYR_LLAMA_MODEL, or PAPYR_LOCAL_AI_URL');

  test('settings point local AI at the model server', async () => {
    await openSettings(app);
    await app.getByRole('button', { name: /Local \(Private\)/ }).click();
    await app.getByLabel('Local AI server').fill(AI_URL);
    await app.getByLabel('Local AI model').fill('qwen2.5-0.5b-instruct');
    await app.getByRole('button', { name: 'Save Settings' }).click();
    await expect(app.locator('.modal-title', { hasText: 'Settings' })).toHaveCount(0);
  });

  test('sidebar chat gets an answer', async () => {
    await nav(app, 'AI Insights');
    await app.locator('aside.focus-sidebar').getByRole('button', { name: 'AI', exact: true }).click();
    const bubbles = app.locator('.ai-message-bubble.assistant');
    const before = await bubbles.count();
    await app.getByPlaceholder(/Ask AI/).fill('Reply with one short sentence about sound.');
    await app.getByRole('button', { name: 'Send' }).click();
    await expect(bubbles).toHaveCount(before + 1, { timeout: 150_000 });
    const answer = await bubbles.last().innerText();
    expect(answer).not.toMatch(/Error/);
    expect(answer.trim().length).toBeGreaterThan(0);
  });

  test('AI Expand and dashboard synthesis', async () => {
    await nav(app, 'Notes');
    await app.getByRole('button', { name: 'AI Expand' }).first().click();
    await expect(app.locator('.note-card-content').first()).toContainText('---', { timeout: 150_000 });
    await nav(app, 'Dashboard');
    await app.getByRole('button', { name: 'Generate Synthesis' }).click();
    await expect(app.getByText(/From 5 notes/)).toBeVisible({ timeout: 170_000 });
    await expect(app.getByText(/Synthesis failed/)).toHaveCount(0);
  });
});

test('LaTeX: native pdflatex compiles and the preview shows the PDF', async () => {
  await nav(app, 'LaTeX Editor');
  await expect(app.locator('.cm-content')).toBeVisible();
  await app.locator('.cm-content').click();
  await app.keyboard.press('Control+A');
  await app.keyboard.insertText(MAIN_TEX);
  await expect.poll(() => editorText(app)).toContain('Desktop start.');

  await recompile(app);
  await expect(app.getByText('Not compiled yet')).toHaveCount(0);
  await expect(app.locator('[data-testid="pdf-pages"] canvas').first()).toBeVisible({ timeout: 30_000 });
  expect(await compiledPdfText()).toContain('Desktop start.');
});

test('LaTeX: shell escape is off, so a document cannot run programs', async () => {
  const project = walk(path.join(APPDATA, 'tex'));
  expect(project.some(f => f.endsWith('.tex'))).toBe(true);
  expect(project.filter(f => path.basename(f) === 'pwned.txt')).toEqual([]);
});

test('LaTeX: a broken document opens the log and keeps the last PDF', async () => {
  await typeAtEnd(app, '\n'); // after \end{document}: harmless
  await app.locator('.cm-content').click();
  await app.keyboard.press('Control+A');
  await app.keyboard.insertText(MAIN_TEX.replace('Desktop start.', 'Desktop start. \\undefinedmacro'));
  await recompile(app);
  await expect(app.getByText(/Undefined control sequence/).first()).toBeVisible({ timeout: 30_000 });
  // Put the good document back.
  await app.locator('.cm-content').click();
  await app.keyboard.press('Control+A');
  await app.keyboard.insertText(MAIN_TEX);
  await recompile(app);
  await expect(app.locator('[data-testid="pdf-pages"] canvas').first()).toBeVisible();
});

test('secure link from the desktop: invite someone on a relay', async () => {
  await app.getByRole('button', { name: 'Secure link' }).click();
  const relay = app.getByLabel('Relay address').first();
  await relay.fill(RELAY);
  await app.getByRole('button', { name: 'Start sharing' }).click();
  // Member access (#107): one invite per person.
  await app.getByLabel('Invite for').fill('Guest');
  await app.getByLabel('Invite role').selectOption({ label: 'Can edit' });
  await app.getByRole('button', { name: 'Create invite' }).click();
  const url = app.getByTestId('secure-invite').locator('.share-link-url');
  await expect(url).toHaveText(/\/s#c=i2\./, { timeout: 20_000 });
  editLink = (await url.innerText()).trim();
  // The desktop has no web address, so links point at the relay's origin.
  expect(editLink).toMatch(/^http:\/\/localhost:8899\/s#c=i2\./);
  await app.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(app.getByTestId('secure-sync-status')).toContainText('Synced');
});

test('secure link: a browser collaborator edits, and the desktop compiles the edit', async () => {
  web = await chromium.launch(); // the guest is a helper; the desktop window is the subject
  const guest = await (await web.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  await guest.goto(editLink);
  await guest.getByRole('button', { name: 'Open document' }).click();
  await expect.poll(() => editorText(guest), { timeout: 30_000 }).toContain('Desktop start.');

  // The guest writes inside the body, below the marker comment.
  await guest.locator('.cm-line', { hasText: '% guest edits go below' }).click();
  await guest.keyboard.press('End');
  await guest.keyboard.insertText('\nGuest wrote this line.');
  await expect.poll(() => editorText(app), { timeout: 20_000 }).toContain('Guest wrote this line.');

  // The desktop compiles from its local copy, which the session mirrors.
  await recompile(app);
  await expect.poll(compiledPdfText, { timeout: 30_000 }).toContain('Guest wrote this line.');

  // And back the other way.
  await typeAtEnd(app, '\n% desktop reply');
  await expect.poll(() => editorText(guest)).toContain('% desktop reply');
});

test('export writes the workspace to the chosen file', async () => {
  const target = path.join(OUT, `export-${Date.now()}.zip`);
  await openSettings(app);
  await app.getByRole('button', { name: /Export Workspace/ }).click();
  await answerFileDialog([target]);
  await expect.poll(() => existsSync(target), { timeout: 20_000 }).toBe(true);
  expect(statSync(target).size).toBeGreaterThan(100);
  await app.keyboard.press('Escape');
});

test('everything is still there after quitting and relaunching', async () => {
  await quit();
  app = await launch();
  await nav(app, 'Library');
  await expect(app.locator('.doc-card-title')).toHaveCount(PDFS.length);
  await nav(app, 'Notes');
  await expect(app.locator('.note-card-content')).toHaveCount(5);
  await nav(app, 'LaTeX Editor');
  await expect.poll(() => editorText(app), { timeout: 30_000 }).toContain('Guest wrote this line.');
  await expect(app.getByTestId('secure-sync-status')).toContainText('Synced', { timeout: 30_000 });
});
