import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const pdf = path.resolve('test-fixtures/latex-preview/letter-two-pages.pdf');
const editor = (page: Page) => page.locator('.cm-content');
const nav = (page: Page, name: string) => page.locator('.sidebar-nav button').filter({ hasText: name }).click();

async function selectPassage(page: Page): Promise<string> {
  const span = page.locator('.pdf-viewer-area .textLayer span').filter({ hasText: /\w{4}/ }).first();
  await expect(span).toBeAttached();
  const text = await span.evaluate(node => {
    node.scrollIntoView({ block: 'center' });
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return node.textContent!.trim();
  });
  await page.locator('.floating-toolbar .cite-btn').click();
  await expect(page.locator('.floating-toolbar')).toHaveCount(0);
  return text;
}

async function collectCitations(page: Page) {
  await page.goto('/');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import a PDF' }).click();
  await (await chooser).setFiles(pdf);
  await page.locator('.doc-card-title button').click();
  await expect(page.locator('.pdf-page-nav')).toHaveText('1 / 2');
  const first = await selectPassage(page);
  await page.locator('.pdf-nav-btn').nth(1).click();
  await expect(page.locator('.pdf-page-nav')).toHaveText('2 / 2');
  await expect(page.locator('.pdfjs-loading-overlay')).toHaveCount(0);
  const second = await selectPassage(page);

  await nav(page, 'LaTeX Editor');
  const cards = page.locator('.cit-card');
  await expect(cards).toHaveCount(2);
  const [secondKey, firstKey] = await cards.locator('.cit-key').allTextContents();
  expect(firstKey).not.toBe(secondKey);
  await expect(editor(page)).toBeVisible();
  const download = page.waitForEvent('download');
  await page.locator('.focus-sidebar').getByRole('button', { name: /Export/ }).click();
  const bib = await readFile((await (await download).path())!, 'utf8');
  return { first, second, firstKey, secondKey, bib };
}

async function replaceEditorText(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
  await expect(editor(page)).toContainText(text.split('\n')[0]);
}

async function fillProject(page: Page, bib: string, keys: string[], withLinks: boolean) {
  await page.getByRole('button', { name: 'references.bib', exact: true }).click();
  await replaceEditorText(page, bib);
  await page.getByRole('button', { name: 'main.tex', exact: true }).click();
  await replaceEditorText(page, [
    '\\documentclass{article}',
    withLinks ? '\\usepackage[hidelinks]{hyperref}' : '',
    '\\begin{document}',
    ...keys.map((key, index) => 'Source ' + (index + 1) + ' \\cite{' + key + '}.\\par'),
    '\\newpage', '\\bibliographystyle{plain}', '\\bibliography{references}', '\\end{document}',
  ].filter(Boolean).join('\n'));
}

async function compile(page: Page) {
  const button = page.getByRole('button', { name: 'Recompile', exact: true });
  await expect(button).toBeEnabled({ timeout: 120_000 });
  await button.click();
  await expect(page.locator('.compile-toast.success')).toBeVisible({ timeout: 120_000 });
  await expect(page.locator('.compiled-pdf-page canvas').first()).toBeVisible();
}

test('opens each exact passage from the citation and bibliography, preserving the draft', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { first, second, firstKey, secondKey, bib } = await collectCitations(page);
  expect(first).not.toBe(second);
  await fillProject(page, bib, [firstKey, secondKey], true);
  await compile(page);
  await page.getByTitle('Preview only', { exact: true }).click();

  const secondCitation = page.getByRole('button', { name: 'Open citation source: letter-two-pages, page 2', exact: true });
  const firstReference = page.getByRole('button', { name: 'Open reference source: letter-two-pages, page 1', exact: true });
  const dialog = page.getByRole('dialog', { name: 'letter-two-pages' });
  await expect(secondCitation).toBeVisible();
  await secondCitation.click();
  await expect(dialog.getByText('Page 2 of 2')).toBeVisible();
  await expect(dialog.locator('.citation-source-quote')).toContainText(second);
  await expect(dialog.locator('.citation-source-passage')).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(dialog.locator('.citation-source-passage')).toBeInViewport();
  await page.setViewportSize({ width: 1500, height: 1000 });
  await dialog.getByRole('button', { name: 'Previous page' }).click();
  await expect(dialog.getByText('Page 1 of 2')).toBeVisible();
  await expect(dialog.locator('.citation-source-passage')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(secondCitation).toBeFocused();

  await firstReference.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByText('Page 1 of 2')).toBeVisible();
  await expect(dialog.locator('.citation-source-quote')).toContainText(first);
  await dialog.getByRole('button', { name: 'Back to draft' }).click();
  await expect(firstReference).toBeFocused();

  await nav(page, 'Library');
  await nav(page, 'LaTeX Editor');
  await expect(page.getByRole('button', { name: 'Open reference source: letter-two-pages, page 2', exact: true })).toBeAttached();

  await page.reload();
  await nav(page, 'LaTeX Editor');
  await expect(editor(page)).toContainText(secondKey);
  await compile(page);
  await expect(secondCitation).toBeVisible();
  await secondCitation.click();
  await expect(dialog.locator('.citation-source-quote')).toContainText(second);
  await dialog.getByRole('button', { name: 'Find this passage in the draft' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(editor(page)).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('\\cite{' + secondKey + '}');
});

test('enables links in a legacy root and declines a key reused for a different reference', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  const { secondKey, bib } = await collectCitations(page);
  await fillProject(page, bib, [secondKey], false);
  await compile(page);

  const hotspot = page.getByRole('button', { name: 'Open citation source: letter-two-pages, page 2', exact: true });
  await expect(hotspot).toHaveCount(0);
  await page.getByRole('button', { name: 'Enable citation links' }).click();
  await expect(editor(page)).toContainText('hyperref');
  await expect(hotspot).toBeVisible();
  await hotspot.click();
  await expect(page.getByRole('dialog').getByText('Page 2 of 2')).toBeVisible();
  await page.getByRole('button', { name: 'Back to draft' }).click();

  await fillProject(page, '@article{' + secondKey + ', title={A different paper}, author={Someone Else}, year={2001}}', [secondKey], true);
  const correctSource = await editor(page).innerText();
  await replaceEditorText(page, correctSource.replace('\\begin{document}', '\\begin{document}\n\\invalidPapyrTestCommand'));
  await page.getByRole('button', { name: 'Recompile', exact: true }).click();
  await expect(page.locator('.compile-toast.error')).toContainText('Undefined control sequence');
  await expect(hotspot).toBeVisible();
  await hotspot.click();
  await expect(page.getByRole('dialog').getByText('Page 2 of 2')).toBeVisible();
  await page.getByRole('button', { name: 'Back to draft' }).click();

  await replaceEditorText(page, correctSource);
  await compile(page);
  await expect(page.getByRole('button', { name: /Open (citation|reference) source/ })).toHaveCount(0);
});

test('jumps from a library highlight to the chosen citation in another TeX file', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const { second, secondKey, bib } = await collectCitations(page);
  await fillProject(page, bib, [secondKey], true);
  await page.getByTitle('New file', { exact: true }).click();
  await page.getByPlaceholder('chapter2.tex').fill('chapter.tex');
  await page.getByPlaceholder('chapter2.tex').press('Enter');
  await expect(page.locator('.latex-file-tab.active')).toHaveText('chapter.tex');
  const command = '\\cite{' + secondKey + '}';
  await replaceEditorText(page, '\\section{Method}\nSource in the chapter ' + command + '.');
  await page.getByRole('button', { name: 'main.tex', exact: true }).click();

  await nav(page, 'Library');
  await expect(page.locator('.pdf-page-nav')).toHaveText('1 / 2');
  await page.locator('.pdf-nav-btn').nth(1).click();
  await expect(page.locator('.pdf-page-nav')).toHaveText('2 / 2');
  await page.getByRole('button', { name: 'Find citation in drafts: ' + second }).click();
  const picker = page.getByRole('dialog', { name: 'Citations in your drafts' });
  await expect(picker.locator('.citation-draft-result')).toHaveCount(2);
  await picker.getByRole('button', { name: /chapter\.tex:2/ }).click();
  await expect(page.locator('.latex-file-tab.active')).toHaveText('chapter.tex');
  await expect(editor(page)).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(command);
});
