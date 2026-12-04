/**
 * Every web-build feature against a self-hosted Papyr (#92): the app served
 * by the relay, no accounts, the example PDFs, a local model for the AI.
 * Run with `npm run test:e2e:selfhost`; see scripts/e2e-selfhost.mjs.
 *
 * The suite checks that each feature works end to end. It does not judge
 * the model's answers: a tiny CPU model is enough to prove the plumbing.
 */
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const EXAMPLES = process.env.PAPYR_EXAMPLES || path.resolve('docs/example');
const AI_URL = process.env.PAPYR_LOCAL_AI_URL || '';
const PDFS = existsSync(EXAMPLES)
  ? readdirSync(EXAMPLES).filter(f => f.toLowerCase().endsWith('.pdf')).map(f => path.join(EXAMPLES, f))
  : [];
// CI has no example PDFs (docs/example is not committed). The library tests
// then skip, and everything else (headers, no third parties, the editor,
// secure links, export) still runs against the install (#99).
const NO_PDFS = 'no example PDFs: set PAPYR_EXAMPLES to a folder of PDFs';
const needsPdfs = () => test.skip(PDFS.length === 0, NO_PDFS);
const READ_DOC = /FFT-RDNet/;

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let owner: Page;
let editInvite = '';
let viewInvite = '';
const extraContexts: BrowserContext[] = [];

// A self-hosted install must not contact anyone but itself and the model
// server the user configured (#99), and its own CSP must not block it.
const thirdParty: string[] = [];
const cspViolations: string[] = [];
function allowedHost(host: string, base: string): boolean {
  const own = new URL(base).host;
  const ai = AI_URL ? new URL(AI_URL).host : '';
  return host === own || (ai !== '' && host === ai);
}
function watch(ctx: BrowserContext, base: string) {
  ctx.on('request', r => {
    const u = new URL(r.url());
    if (!/^(https?|wss?):$/.test(u.protocol)) return;
    if (!allowedHost(u.host, base)) thirdParty.push(r.url());
  });
  ctx.on('page', p => p.on('console', m => {
    if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text());
  }));
}

async function newPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, ignoreHTTPSErrors: true });
  watch(ctx, test.info().project.use.baseURL!);
  extraContexts.push(ctx);
  return ctx.newPage();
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

/** Selects one line of the PDF's text layer the way a reader would. */
async function selectLine(page: Page, index: number) {
  // A Range over one span of the text layer, as a drag would make. The
  // viewer listens for selectionchange, which this fires. A pointer drag is
  // at the mercy of whatever overlaps the page at the window's size.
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

test.beforeAll(async ({ browser }, info) => {
  ownerCtx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1600, height: 1000 }, ignoreHTTPSErrors: true });
  watch(ownerCtx, info.project.use.baseURL!);
  owner = await ownerCtx.newPage();
  owner.on('pageerror', e => console.log('[owner pageerror]', e.message));
});

test.afterAll(async () => {
  for (const c of extraContexts) await c.close();
  await ownerCtx.close();
});

test('opens without an account, with security headers', async () => {
  const res = await owner.goto('/');
  const csp = res!.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("default-src 'self'");
  expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  await expect(owner.locator('.app-shell')).toBeVisible();
  await expect(owner.getByTestId('sign-in-gate')).toHaveCount(0);
  await expect(owner.getByRole('button', { name: /Sign in/ })).toHaveCount(0);
  // The bundled icon and text fonts load (#99): without them icons are
  // drawn as their names ("library_books").
  // document.fonts.check() is also true when no such face exists at all, so
  // require a face of each family that actually loaded.
  await expect.poll(() => owner.evaluate(async () => {
    await document.fonts.ready;
    const loaded = new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/"/g, '')));
    return ['Material Symbols Outlined', 'Inter Variable', 'Manrope Variable'].filter(f => !loaded.has(f));
  })).toEqual([]);
});

test('imports every example PDF into the library', async () => {
  needsPdfs();
  expect(PDFS.length).toBeGreaterThan(0);
  await nav(owner, 'Library');
  const chooser = owner.waitForEvent('filechooser');
  await owner.getByRole('button', { name: 'Upload Document' }).first().click();
  await (await chooser).setFiles(PDFS);
  await expect(owner.locator('.doc-card-title')).toHaveCount(PDFS.length, { timeout: 60_000 });
});

test('reads a PDF: renders, pages, zooms', async () => {
  needsPdfs();
  await owner.locator('.doc-card-title', { hasText: READ_DOC }).first().click();
  await expect(owner.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await expect(owner.locator('.textLayer span').first()).toBeAttached({ timeout: 30_000 });
  await expect(owner.locator('.pdf-page-nav')).toHaveText('1 / 21');
  await owner.locator('.pdf-nav-btn').nth(1).click(); // next page
  await expect(owner.locator('.pdf-page-nav')).toHaveText('2 / 21');
  await owner.locator('.pdf-nav-btn').nth(0).click(); // previous page
  await owner.getByTitle('Zoom in').click();
  await owner.getByTitle('Zoom out').click();
  await expect(owner.locator('.textLayer span').first()).toBeAttached();
});

test('highlights, notes and citations from a selection', async () => {
  needsPdfs();
  await selectLine(owner, 0);
  await owner.locator('.float-btn.hl-btn').click();

  // Five notes: the dashboard synthesis needs at least that many.
  for (let i = 1; i <= 5; i++) {
    await selectLine(owner, i * 3);
    await owner.locator('.float-btn.note-btn').click();
    await expect(owner.locator('.floating-toolbar')).toHaveCount(0);
  }

  await selectLine(owner, 20);
  await owner.locator('.float-btn.cite-btn').click();
  await expect(owner.locator('aside').getByText(/@article\{|xiang|unknown/i).first()).toBeVisible();
});

test('notes view lists the notes', async () => {
  needsPdfs();
  await nav(owner, 'Notes');
  await expect(owner.locator('.note-card-content')).toHaveCount(5);
});

test('global search filters the library', async () => {
  needsPdfs();
  await nav(owner, 'Library');
  const back = owner.getByRole('button', { name: /Back to Library/ });
  if (await back.isVisible()) await back.click();
  await owner.getByPlaceholder(/Search/).fill('FFT-RDNet');
  await expect(owner.locator('.doc-card-title')).toHaveCount(1);
  await owner.getByPlaceholder(/Search/).fill('');
  await expect(owner.locator('.doc-card-title')).toHaveCount(PDFS.length);
});

test('knowledge graph draws the library', async () => {
  needsPdfs();
  await nav(owner, 'Knowledge Graph');
  await expect(owner.locator('.graph-svg')).toBeVisible();
});

test.describe('local AI (llama.cpp, CPU)', () => {
  test.skip(!AI_URL, 'no local AI server: set PAPYR_LLAMA_SERVER and PAPYR_LLAMA_MODEL, or PAPYR_LOCAL_AI_URL');

  test('settings point local AI at the model server', async () => {
    await openSettings(owner);
    await owner.getByRole('button', { name: /Local \(Private\)/ }).click();
    await owner.getByLabel('Local AI server').fill(AI_URL);
    await owner.getByLabel('Local AI model').fill('qwen2.5-0.5b-instruct');
    await owner.getByRole('button', { name: 'Save Settings' }).click();
    await expect(owner.locator('.modal-title', { hasText: 'Settings' })).toHaveCount(0);
  });

  test('chat in the sidebar gets an answer', async () => {
    // "AI Insights" opens the editor, whose sidebar carries the AI tab.
    await nav(owner, 'AI Insights');
    await owner.locator('aside.focus-sidebar').getByRole('button', { name: 'AI', exact: true }).click();
    const bubbles = owner.locator('.ai-message-bubble.assistant');
    const before = await bubbles.count();
    await owner.getByPlaceholder(/Ask AI/).fill('Reply with one short sentence about sound.');
    await owner.getByRole('button', { name: 'Send' }).click();
    await expect(bubbles).toHaveCount(before + 1, { timeout: 150_000 });
    const answer = await bubbles.last().innerText();
    expect(answer).not.toMatch(/Error/);
    expect(answer.trim().length).toBeGreaterThan(0);
  });

  test('AI Expand adds to a note', async () => {
    needsPdfs();
    await nav(owner, 'Notes');
    const first = owner.locator('.note-card-content').first();
    await owner.getByRole('button', { name: 'AI Expand' }).first().click();
    await expect(first).toContainText('---', { timeout: 150_000 });
  });

  test('dashboard synthesis runs over the notes', async () => {
    needsPdfs();
    await nav(owner, 'Dashboard');
    await owner.getByRole('button', { name: 'Generate Synthesis' }).click();
    await expect(owner.getByText(/From 5 notes/)).toBeVisible({ timeout: 170_000 });
    await expect(owner.getByText(/Synthesis failed/)).toHaveCount(0);
  });
});

test('LaTeX editor: edit, add a file, honest about compiling', async () => {
  await nav(owner, 'LaTeX Editor');
  await expect(owner.locator('.cm-content')).toBeVisible();
  await typeAtEnd(owner, '\nOwner paragraph before sharing.');
  await expect.poll(() => editorText(owner)).toContain('Owner paragraph before sharing.');

  // A second file.
  await owner.getByTitle('New file').click();
  await owner.getByPlaceholder('chapter2.tex').fill('chapter1.tex');
  await owner.keyboard.press('Enter');
  await expect(owner.locator('.latex-file-tab', { hasText: 'chapter1.tex' })).toBeVisible();
  await typeAtEnd(owner, 'Chapter one text.');
  await owner.locator('.latex-file-tab', { hasText: 'main.tex' }).click();
  await expect.poll(() => editorText(owner)).toContain('Owner paragraph before sharing.');

  // The web build compiles in the browser (#35). It no longer claims
  // otherwise, and Recompile is offered only once the engine has loaded.
  await expect(owner.getByText('Compiling needs the desktop app')).toHaveCount(0);
  await expect(owner.getByRole('button', { name: 'Recompile' })).toBeEnabled({ timeout: 120_000 });
});

// Secure links are per-person invites into a member-access room (#107). The
// owner invites Edie (editor) and Vivian (viewer), each with a link of their
// own, then removes Edie: she must stop receiving edits and not get back in.
let editorPage: Page;
let viewerPage: Page;

async function createInvite(page: Page, who: string, role: 'Can edit' | 'Can view'): Promise<string> {
  await page.getByLabel('Invite for').fill(who);
  await page.getByLabel('Invite role').selectOption({ label: role });
  await page.getByRole('button', { name: 'Create invite' }).click();
  const row = page.getByTestId('secure-invite').filter({ hasText: `Invite for ${who}` });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row.locator('.share-link-url')).toHaveText(/\/s#c=i2\./, { timeout: 20_000 });
  return (await row.locator('.share-link-url').innerText()).trim();
}

test('secure link: start sharing and invite two people', async () => {
  await owner.getByRole('button', { name: 'Secure link' }).click();
  // The relay that served the page: ws://localhost:<port>, or wss://<host>
  // behind the HTTPS proxy.
  const page = new URL(test.info().project.use.baseURL!);
  await expect(owner.getByLabel('Relay address').first())
    .toHaveValue(`${page.protocol === 'https:' ? 'wss' : 'ws'}://${page.host}`);
  await owner.getByRole('button', { name: 'Start sharing' }).click();
  await expect(owner.getByRole('heading', { name: 'People with access' })).toBeVisible({ timeout: 30_000 });

  editInvite = await createInvite(owner, 'Edie', 'Can edit');
  viewInvite = await createInvite(owner, 'Vivian', 'Can view');
  expect(editInvite).not.toEqual(viewInvite);
  // The invites carry no content key: the keys are in the owner's signed
  // member list, wrapped for each person.
  expect(editInvite).toMatch(/\/s#c=i2\./);
  await owner.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(owner.getByTestId('secure-sync-status')).toContainText('Synced');
});

test('secure link: an editor joins with her own invite, and edits flow both ways, files included', async ({ browser }) => {
  editorPage = await newPage(browser);
  await editorPage.goto(editInvite);
  await expect(editorPage).toHaveURL(/\/s$/); // key removed from the address bar
  await expect(editorPage.getByText('You have been invited to a document')).toBeVisible();
  await editorPage.getByRole('button', { name: 'Open document' }).click();
  await expect.poll(() => editorText(editorPage), { timeout: 30_000 }).toContain('Owner paragraph before sharing.');
  await expect(editorPage.locator('.latex-file-tab', { hasText: 'chapter1.tex' })).toBeVisible();

  await typeAtEnd(editorPage, '\nEdie paragraph.');
  await expect.poll(() => editorText(owner)).toContain('Edie paragraph.');
  await typeAtEnd(owner, '\nOwner reply.');
  await expect.poll(() => editorText(editorPage)).toContain('Owner reply.');

  await editorPage.locator('.latex-file-tab', { hasText: 'chapter1.tex' }).click();
  await expect.poll(() => editorText(editorPage)).toContain('Chapter one text.');

  // The member sees her role, and the owner sees her under the name given.
  await editorPage.getByRole('button', { name: 'Secure link' }).click();
  await expect(editorPage.getByTestId('secure-role')).toContainText('Can edit');
  await editorPage.getByRole('button', { name: 'Close', exact: true }).click();
  await owner.getByRole('button', { name: 'Secure link' }).click();
  const edie = owner.getByTestId('secure-member').filter({ hasText: 'Edie' });
  await expect(edie).toContainText('Can edit');
  await owner.getByRole('button', { name: 'Close', exact: true }).click();

  // After a reload she still has everything.
  await editorPage.reload();
  await nav(editorPage, 'LaTeX Editor');
  await expect.poll(() => editorText(editorPage), { timeout: 30_000 }).toContain('Owner reply.');
});

test('secure link: a viewer follows along and cannot type', async ({ browser }) => {
  viewerPage = await newPage(browser);
  await viewerPage.goto(viewInvite);
  await viewerPage.getByRole('button', { name: 'Open document' }).click();
  await expect.poll(() => editorText(viewerPage), { timeout: 30_000 }).toContain('Owner reply.');
  await expect(viewerPage.locator('.cm-content')).toHaveAttribute('contenteditable', 'false');
  await expect(viewerPage.getByTestId('secure-sync-status')).toContainText('View only');

  await typeAtEnd(owner, '\nLive for the viewer.');
  await expect.poll(() => editorText(viewerPage)).toContain('Live for the viewer.');
  await viewerPage.getByRole('button', { name: 'Secure link' }).click();
  await expect(viewerPage.getByTestId('secure-role')).toContainText('Can view');
  await viewerPage.getByRole('button', { name: 'Close', exact: true }).click();
});

test('secure link: an invite that was used cannot be used again', async ({ browser }) => {
  const second = await newPage(browser);
  await second.goto(editInvite);
  await second.getByRole('button', { name: 'Open document' }).click();
  // The landing page refuses it and says why; no editor opens.
  await expect(second.getByRole('heading', { name: "This link can't be opened" })).toBeVisible({ timeout: 30_000 });
  await expect(second.getByText('This invite has already been used')).toBeVisible();
  await expect(second.locator('.cm-content')).toHaveCount(0);
});

test('secure link: removing a member cuts her off at once and for good', async ({ browser }) => {
  await owner.getByRole('button', { name: 'Secure link' }).click();
  const edie = owner.getByTestId('secure-member').filter({ hasText: 'Edie' });
  await edie.getByRole('button', { name: /Remove/ }).click();
  // The dialog says what removal does and does not do.
  const confirm = owner.getByRole('alertdialog', { name: 'Remove Edie' });
  await expect(confirm).toContainText('cannot take back what they already have');
  await confirm.getByRole('button', { name: 'Remove Edie' }).click();
  await expect(edie).toHaveCount(0, { timeout: 20_000 });
  await owner.getByRole('button', { name: 'Close', exact: true }).click();

  // She is disconnected now.
  await expect(editorPage.getByTestId('secure-sync-status')).toContainText('No access', { timeout: 20_000 });

  // What is written afterwards reaches Vivian (she got the new key) and
  // never Edie.
  await typeAtEnd(owner, '\nAfter removal.');
  await expect.poll(() => editorText(viewerPage), { timeout: 20_000 }).toContain('After removal.');
  await editorPage.waitForTimeout(3000);
  expect(await editorText(editorPage)).not.toContain('After removal.');
  // What she already had stays on her screen: removal cannot take it back.
  expect(await editorText(editorPage)).toContain('Edie paragraph.');

  // A reload reconnects with her key, and the relay refuses her again. Her
  // own edits go nowhere.
  await editorPage.reload();
  await nav(editorPage, 'LaTeX Editor');
  await expect(editorPage.getByTestId('secure-sync-status')).toContainText('No access', { timeout: 30_000 });
  await typeAtEnd(editorPage, '\nEdie after removal.');
  await editorPage.waitForTimeout(3000);
  expect(await editorText(owner)).not.toContain('Edie after removal.');
  expect(await editorText(editorPage)).not.toContain('After removal.');
});

// Real compiling, in the real browser, under the install's CSP (#35): the
// engine runs in Web Workers with no eval, loads the LaTeX format and the
// TeX files from this origin, runs pdfLaTeX and BibTeX, and the PDF is
// checked by reading its text, not by looking for a canvas.
const COMPILE_DOC = String.raw`\documentclass{article}\usepackage{amsmath}\usepackage{graphicx}\usepackage{hyperref}`
  + String.raw`\title{Browser compile check}\author{Papyr}\begin{document}\maketitle`
  + String.raw`\section{Method}\label{sec:m}Compiled by the in-browser engine PAPYRMARKER. `
  + String.raw`See Section~\ref{sec:m} and \cite{knuth84}. `
  + String.raw`\begin{equation}\sum_{n=1}^{\infty}\frac{1}{n^2}=\frac{\pi^2}{6}\end{equation}`
  + String.raw`\bibliographystyle{plain}\bibliography{references}\end{document}`;
const COMPILE_BIB = '@book{knuth84,author={Donald E. Knuth},title={The TeXbook},publisher={Addison-Wesley},year={1984}}';

async function replaceEditorText(page: Page, text: string) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+A');
  // insertText dispatches one input event: typing would let the editor's
  // bracket pairing and completion popups rewrite a TeX source.
  await page.keyboard.insertText(text);
}

async function pdfTextOf(file: string): Promise<string> {
  // This runs pdf.js in the test runner, not the browser. pdfjs-dist 6 calls
  // Promise.withResolvers, which CI's Node 20 lacks (as in
  // src/__tests__/setup.ts); the app's browsers all have it.
  if (typeof (Promise as { withResolvers?: unknown }).withResolvers !== 'function') {
    Object.defineProperty(Promise, 'withResolvers', {
      configurable: true,
      writable: true,
      value<T>() {
        let resolve!: (value: T | PromiseLike<T>) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
      },
    });
  }
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(readFileSync(file));
  const doc = await pdfjs.getDocument({ data }).promise;
  let out = '';
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    out += content.items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
  }
  return out;
}

test('LaTeX compile: pdfLaTeX and BibTeX run in the browser and produce a real PDF', async () => {
  await nav(owner, 'LaTeX Editor');
  await owner.locator('.latex-file-tab', { hasText: 'references.bib' }).click();
  await replaceEditorText(owner, COMPILE_BIB);
  await owner.locator('.latex-file-tab', { hasText: 'main.tex' }).click();
  await replaceEditorText(owner, COMPILE_DOC);

  const compileStart = Date.now();
  const recompile = owner.getByRole('button', { name: 'Recompile' });
  await expect(recompile).toBeEnabled({ timeout: 120_000 });
  await recompile.click();
  // The engine is done when the toast says so and the PDF can be saved.
  await expect(owner.locator('.compile-toast.success')).toBeVisible({ timeout: 150_000 });
  console.log(`[compile] first compile ${((Date.now() - compileStart) / 1000).toFixed(1)}s (page open, engine loaded)`);
  const download = owner.waitForEvent('download');
  await owner.getByTitle('Download the compiled PDF').click();
  const saved = await download;
  const file = test.info().outputPath('compiled.pdf');
  await saved.saveAs(file);
  expect(readFileSync(file).subarray(0, 5).toString()).toBe('%PDF-');

  const text = await pdfTextOf(file);
  expect(text).toContain('Browser compile check');
  expect(text).toContain('PAPYRMARKER');
  expect(text).toMatch(/Section\s+1/);          // \ref resolved by a later pass
  expect(text).toContain('Knuth');              // BibTeX ran and its .bbl was typeset
  expect(text).toContain('Addison-Wesley');
  expect(text).not.toContain('[?]');            // no unresolved citation

  // A second compile reuses the warm engine and the cached TeX files.
  const again = Date.now();
  await recompile.click();
  await expect(recompile).toBeEnabled({ timeout: 150_000 });
  console.log(`[compile] second compile ${((Date.now() - again) / 1000).toFixed(1)}s`);
});

test('LaTeX compile: an error is reported with the engine log, not as success', async () => {
  await nav(owner, 'LaTeX Editor');
  await owner.locator('.latex-file-tab', { hasText: 'main.tex' }).click();
  await replaceEditorText(owner, String.raw`\documentclass{article}\begin{document}\undefinedmacroxyz\end{document}`);
  await owner.getByRole('button', { name: 'Recompile' }).click();
  await expect(owner.locator('.compile-toast.success')).toHaveCount(0);
  await expect(owner.getByText(/Undefined control sequence/).first()).toBeVisible({ timeout: 150_000 });
  await expect(owner.locator('.compile-toast.success')).toHaveCount(0);
});

test('export downloads the workspace', async () => {
  await openSettings(owner);
  const download = owner.waitForEvent('download');
  await owner.getByRole('button', { name: /Export Workspace/ }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.(json|zip)$/);
  await owner.keyboard.press('Escape');
});

test('everything is still there after a reload', async () => {
  await owner.reload();
  await nav(owner, 'Library');
  await expect(owner.locator('.doc-card-title')).toHaveCount(PDFS.length);
  await nav(owner, 'Notes');
  await expect(owner.locator('.note-card-content')).toHaveCount(PDFS.length ? 5 : 0);
});

test('contacted no third party and broke no CSP rule along the way', async () => {
  expect(thirdParty, 'requests to hosts other than this install and the model server').toEqual([]);
  expect(cspViolations, 'CSP violations reported by the page').toEqual([]);
});
