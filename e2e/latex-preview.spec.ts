import { test, expect, type Page } from '@playwright/test';

/**
 * The compiled-PDF preview in a real browser (#84).
 *
 * The unit tests run in jsdom, which has no layout: they can check the
 * sizes the viewer asks for, but not that a page wider than the pane can
 * actually be scrolled to its left edge, or that there is no blank tail
 * under the last page. Those were the bugs, so they are checked here
 * against real layout.
 *
 * The web build cannot compile (#35), so each test hands the viewer a PDF
 * the way a compile would: through `setCompiledPdf` on the store, with a
 * fixture typeset by pdflatex (test-fixtures/latex-preview). Nothing about
 * the viewer is stubbed.
 */

const PADDING = 32;
const GAP = 16;

async function openLatexView(page: Page) {
  await page.goto('/');
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  // The web app shows nothing but a sign-in screen without a session (#87).
  // This spec is about the viewer, so it is handed a signed-in user rather
  // than driving a Google sign-in; no server is involved in what it checks.
  await page.evaluate(async () => {
    const storeModule = '/src/store/useAppStore.ts';
    const { useAppStore } = await import(/* @vite-ignore */ storeModule);
    useAppStore.setState({
      authResolved: true,
      googleUser: { id: 'e2e', email: 'e2e@example.test', name: 'E2E', picture: '', accessToken: '' },
    });
  });
  await page.getByRole('button', { name: /LaTeX Editor/ }).first().click();
  await expect(page.locator('.latex-preview-pane')).toBeVisible();
  // Preview-only layout with the right sidebar closed. In the default
  // split at this window size the pane is under 300 px wide, where
  // fit-to-width is held at the 50% floor and the page is meant to scroll.
  await page.evaluate(async () => {
    const storeModule = '/src/store/useAppStore.ts';
    const { useAppStore } = await import(/* @vite-ignore */ storeModule);
    useAppStore.setState({ centerMode: 'pdf', rightSidebarOpen: false });
  });
}

async function showFixture(
  page: Page,
  name: string,
  zoom: { mode: 'fit' } | { mode: 'manual'; percent: number },
) {
  await page.evaluate(async ({ name, zoom }) => {
    // The dev server serves the app's modules, so this is the same store
    // instance the page is using.
    const storeModule = '/src/store/useAppStore.ts';
    const { useAppStore } = await import(/* @vite-ignore */ storeModule);
    for (let i = 0; i < 100 && !useAppStore.getState().activeTexProject; i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    const project = useAppStore.getState().activeTexProject;
    if (!project) throw new Error('no active LaTeX project');
    const response = await fetch(`/test-fixtures/latex-preview/${name}.pdf`);
    if (!response.ok) throw new Error(`fixture ${name}: HTTP ${response.status}`);
    const url = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: 'application/pdf' }));
    useAppStore.setState(zoom.mode === 'fit'
      ? { zoomMode: 'fit' }
      : { zoomMode: 'manual', previewZoom: zoom.percent });
    useAppStore.getState().setCompiledPdf(url, project.id, `${name}-${Date.now()}`);
  }, { name, zoom });
  await expect(page.locator('[data-page-number="1"] canvas')).toBeVisible();
}

async function setZoom(page: Page, percent: number) {
  await page.evaluate(async (percent) => {
    const storeModule = '/src/store/useAppStore.ts';
    const { useAppStore } = await import(/* @vite-ignore */ storeModule);
    useAppStore.setState({ zoomMode: 'manual', previewZoom: percent });
  }, percent);
}

/** Layout facts about the scroll container and its pages, in CSS px. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="pdf-scroll"]') as HTMLElement;
    const box = scroll.getBoundingClientRect();
    const pages = Array.from(document.querySelectorAll<HTMLElement>('[data-page-number]')).map(el => {
      const r = el.getBoundingClientRect();
      const canvas = el.querySelector('canvas');
      return {
        left: r.left - box.left, right: r.right - box.left,
        top: r.top - box.top + scroll.scrollTop, bottom: r.bottom - box.top + scroll.scrollTop,
        width: r.width, height: r.height,
        canvasWidth: canvas ? canvas.width : null,
      };
    });
    return {
      clientWidth: scroll.clientWidth, clientHeight: scroll.clientHeight,
      scrollWidth: scroll.scrollWidth, scrollHeight: scroll.scrollHeight,
      scrollLeft: scroll.scrollLeft, scrollTop: scroll.scrollTop,
      pages,
      canvases: document.querySelectorAll('[data-page-number] canvas').length,
      dpr: window.devicePixelRatio,
    };
  });
}

async function scrollTo(page: Page, left: number, top: number) {
  await page.evaluate(({ left, top }) => {
    const scroll = document.querySelector('[data-testid="pdf-scroll"]') as HTMLElement;
    scroll.scrollLeft = left;
    scroll.scrollTop = top;
  }, { left, top });
}

const readout = (page: Page) => page.locator('.latex-toolbar-right');

test.describe('compiled PDF preview sizing (#84)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await openLatexView(page);
  });

  test('fit-to-width fits a letter page to the pane, not 1.5x wider', async ({ page }) => {
    await showFixture(page, 'letter-two-pages', { mode: 'fit' });
    const m = await measure(page);

    expect(m.pages).toHaveLength(2);
    expect(Math.abs(m.pages[0].width - (m.clientWidth - 2 * PADDING))).toBeLessThanOrEqual(1);
    // A fitted page needs no horizontal scrolling.
    expect(m.scrollWidth).toBeLessThanOrEqual(m.clientWidth);
    // Letter is 8.5 x 11.
    expect(m.pages[0].height / m.pages[0].width).toBeCloseTo(11 / 8.5, 2);
    expect(m.pages[0].left).toBeCloseTo(PADDING, 0);
  });

  test('fits a landscape A4 page whose size is set by geometry', async ({ page }) => {
    await showFixture(page, 'geometry-a4-landscape', { mode: 'fit' });
    const m = await measure(page);

    expect(Math.abs(m.pages[0].width - (m.clientWidth - 2 * PADDING))).toBeLessThanOrEqual(1);
    expect(m.pages[0].width / m.pages[0].height).toBeCloseTo(297 / 210, 2);
    expect(m.scrollWidth).toBeLessThanOrEqual(m.clientWidth);
  });

  test('sizes the page from the PDF when the source says something else', async ({ page }) => {
    // \documentclass[letterpaper]{article}, typeset as A4.
    await showFixture(page, 'letterpaper-option-only', { mode: 'fit' });
    const m = await measure(page);
    expect(m.pages[0].height / m.pages[0].width).toBeCloseTo(297 / 210, 2);
  });

  test('100% is physical size: a letter page is 816 CSS px wide', async ({ page }) => {
    await showFixture(page, 'letter-two-pages', { mode: 'manual', percent: 100 });
    const m = await measure(page);
    expect(m.pages[0].width).toBe(816);
    expect(m.pages[0].height).toBe(1056);
    await expect(readout(page)).toContainText('100%');
  });

  test('at 300% every edge of the page can be scrolled to', async ({ page }) => {
    await showFixture(page, 'letter-two-pages', { mode: 'manual', percent: 300 });
    await expect.poll(async () => (await measure(page)).pages[0].width).toBe(2448);

    let m = await measure(page);
    expect(m.scrollWidth).toBe(2448 + 2 * PADDING);
    expect(m.scrollWidth).toBeGreaterThan(m.clientWidth);

    // Left edge: at the scroll origin the page starts one padding in. With
    // the old centred transform it started off-screen to the left, at a
    // negative offset no scrollLeft could reach.
    await scrollTo(page, 0, 0);
    m = await measure(page);
    expect(m.scrollLeft).toBe(0);
    expect(m.pages[0].left).toBeCloseTo(PADDING, 0);

    // Right edge.
    await scrollTo(page, 1e6, 0);
    m = await measure(page);
    // The whole right edge is inside the scrollport, with the padding
    // beyond it. Chromium takes the reserved scrollbar gutter out of that
    // padding when the content also scrolls sideways, hence the allowance.
    expect(m.pages[0].right).toBeLessThanOrEqual(m.clientWidth);
    expect(m.clientWidth - m.pages[0].right).toBeGreaterThanOrEqual(PADDING - 20);
    expect(m.clientWidth - m.pages[0].right).toBeLessThanOrEqual(PADDING + 1);

    // Bottom edge of the last page.
    await scrollTo(page, 0, 1e7);
    m = await measure(page);
    const last = m.pages[m.pages.length - 1];
    expect(last.bottom).toBeCloseTo(m.scrollHeight - PADDING, 0);
    expect(m.scrollTop + m.clientHeight).toBeCloseTo(m.scrollHeight, 0);
  });

  test('at 50% there is no blank tail under the last page', async ({ page }) => {
    await showFixture(page, 'letter-two-pages', { mode: 'manual', percent: 50 });
    await expect.poll(async () => (await measure(page)).pages[0].width).toBe(408);

    const m = await measure(page);
    expect(m.pages[1].height).toBe(528);
    // Two pages, one gap, padding top and bottom, and nothing else. If the
    // pane is taller than that, the scroll height is just the pane.
    const content = 2 * PADDING + 2 * 528 + GAP;
    expect(m.scrollHeight).toBe(Math.max(content, m.clientHeight));
    expect(m.pages[1].bottom).toBeCloseTo(content - PADDING, 0);
  });

  test('renders sharply: the canvas backing store is CSS size x devicePixelRatio', async ({ page }) => {
    await showFixture(page, 'letter-two-pages', { mode: 'manual', percent: 150 });
    await expect.poll(async () => (await measure(page)).pages[0].canvasWidth).toBe(1224);
    const m = await measure(page);
    expect(m.pages[0].width).toBe(1224);
    expect(m.pages[0].canvasWidth).toBe(Math.floor(1224 * m.dpr));
  });

  test('refits when the window is resized in fit mode', async ({ page }) => {
    await showFixture(page, 'letter-two-pages', { mode: 'fit' });
    const before = await measure(page);

    await page.setViewportSize({ width: 1100, height: 900 });
    await expect.poll(async () => (await measure(page)).clientWidth).toBeLessThan(before.clientWidth);
    await expect.poll(async () => {
      const m = await measure(page);
      return Math.abs(m.pages[0].width - (m.clientWidth - 2 * PADDING));
    }).toBeLessThanOrEqual(1);
  });

  test('Ctrl+wheel and Ctrl+= over the pane zoom the preview and the readout follows', async ({ page }) => {
    await showFixture(page, 'letter-two-pages', { mode: 'manual', percent: 100 });
    const scroll = page.getByTestId('pdf-scroll');
    await scroll.hover();

    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await expect(readout(page)).toContainText('110%');
    await expect.poll(async () => (await measure(page)).pages[0].width).toBe(898);

    await page.keyboard.press('Control+=');
    await expect(readout(page)).toContainText('120%');
    await page.keyboard.press('Control+-');
    await page.keyboard.press('Control+-');
    await expect(readout(page)).toContainText('100%');
    await page.keyboard.press('Control+=');
    await page.keyboard.press('Control+0');
    await expect(readout(page)).toContainText('100%');
  });

  test('keeps the same page in view across a zoom change', async ({ page }) => {
    await showFixture(page, 'sixty-pages', { mode: 'manual', percent: 100 });
    const m = await measure(page);
    // A quarter of the way down page 20.
    await scrollTo(page, 0, m.pages[19].top + 0.25 * m.pages[19].height);
    await expect(page.getByText('20 / 60')).toBeVisible();

    await setZoom(page, 200);
    await expect.poll(async () => (await measure(page)).pages[0].width).toBe(1632);
    const after = await measure(page);
    expect(after.scrollTop).toBeCloseTo(after.pages[19].top + 0.25 * after.pages[19].height, 0);
    await expect(page.getByText('20 / 60')).toBeVisible();
  });

  test('renders only the pages near the viewport of a long document', async ({ page }) => {
    await showFixture(page, 'sixty-pages', { mode: 'fit' });
    await page.waitForTimeout(500);
    let m = await measure(page);

    expect(m.pages).toHaveLength(60);
    // Every page has its real box, so the scrollbar is honest...
    expect(m.pages[59].height).toBeGreaterThan(100);
    expect(m.scrollHeight).toBeGreaterThan(59 * m.pages[0].height);
    // ...but only the first few have been drawn.
    expect(m.canvases).toBeGreaterThan(0);
    expect(m.canvases).toBeLessThan(12);
    expect(m.pages[59].canvasWidth).toBeNull();

    await scrollTo(page, 0, 1e7);
    await expect(page.locator('[data-page-number="60"] canvas')).toBeVisible();
    await expect(page.locator('[data-page-number="1"] canvas')).toHaveCount(0);
    m = await measure(page);
    expect(m.canvases).toBeLessThan(12);
    await expect(page.getByText('60 / 60')).toBeVisible();
  });
});
