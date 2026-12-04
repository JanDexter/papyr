import { test, expect } from '@playwright/test';

/**
 * End-to-end tests for Papyr - BPM in Healthcare research workflow.
 * Topic: Business Process Management in Health Care
 * Ref: https://www.dovepress.com/business-process-management-in-health-care-current-challenges-and-futu-peer-reviewed-fulltext-article-IEH
 */

test.describe('Papyr E2E - BPM in Healthcare Research Workflow', () => {

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.reload();
    await page.waitForLoadState('networkidle');
  });

  test('app loads and shows the dashboard', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible();
    await expect(page.locator('#root')).toBeVisible();
  });

  test('can seed and read notes related to BPM healthcare research', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.evaluate(() => {
      const doc = {
        id: 'doc-bpm-1',
        title: 'Business Process Management in Health Care',
        author: 'Rebuge, A. and Ferreira, D.R.',
        year: 2012,
        filePath: 'bpm-healthcare.pdf',
        indexedAt: new Date().toISOString(),
        contentHash: '',
        blobSyncedAt: null,
      };
      localStorage.setItem('papyr:documents', JSON.stringify([doc]));

      const notes = [
        {
          id: 'note-1', highlightId: '', docId: 'doc-bpm-1',
          content: 'BPM adoption in healthcare faces unique challenges due to regulatory compliance requirements (HIPAA, GDPR).',
          aiGenerated: false, sourceText: 'Healthcare regulatory landscape.', createdAt: new Date().toISOString(),
        },
        {
          id: 'note-2', highlightId: '', docId: 'doc-bpm-1',
          content: 'Process mining techniques reveal bottlenecks in patient pathways, particularly in ED triage.',
          aiGenerated: false, sourceText: 'Process mining in hospitals.', createdAt: new Date().toISOString(),
        },
        {
          id: 'note-3', highlightId: '', docId: 'doc-bpm-1',
          content: 'Future directions include AI-augmented process optimization and real-time monitoring dashboards.',
          aiGenerated: false, sourceText: 'ML integration with BPM.', createdAt: new Date().toISOString(),
        },
      ];
      localStorage.setItem('papyr:notes', JSON.stringify(notes));
    });

    await page.reload();
    await page.waitForLoadState('networkidle');

    const noteCount = await page.evaluate(() => {
      const raw = localStorage.getItem('papyr:notes');
      return raw ? JSON.parse(raw).length : 0;
    });
    expect(noteCount).toBe(3);
  });

  test('can seed and read BPM healthcare citations', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.evaluate(() => {
      const citations = [
        {
          id: 'cite-1', docId: 'doc-1', highlightId: '', bibtexKey: 'rebuge2012',
          author: 'Rebuge, Alvaro and Ferreira, Diogo R.',
          title: 'Business process analysis in healthcare environments',
          year: 2012, format: 'bibtex',
          rawBibtex: '@article{rebuge2012,\n  author = {Rebuge, Alvaro and Ferreira, Diogo R.},\n  title = {Business process analysis in healthcare environments},\n  journal = {Information Systems},\n  year = {2012}\n}',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'cite-2', docId: 'doc-1', highlightId: '', bibtexKey: 'mans2013',
          author: 'Mans, R.S. and van der Aalst, W.M.P.',
          title: 'Process Mining in Healthcare: Data Challenges',
          year: 2013, format: 'bibtex',
          rawBibtex: '@inproceedings{mans2013,\n  author = {Mans, R.S. and van der Aalst, W.M.P.},\n  title = {Process Mining in Healthcare},\n  year = {2013}\n}',
          createdAt: new Date().toISOString(),
        },
      ];
      localStorage.setItem('papyr:citations', JSON.stringify(citations));
    });

    await page.reload();
    const citations = await page.evaluate(() => JSON.parse(localStorage.getItem('papyr:citations') || '[]'));
    expect(citations).toHaveLength(2);
    expect(citations[0].bibtexKey).toBe('rebuge2012');
    expect(citations[1].author).toContain('van der Aalst');
  });

  test('can seed a LaTeX project with BPM content', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.evaluate(() => {
      const project = {
        id: 'proj-bpm', name: 'BPM Healthcare Review',
        rootFile: 'main.tex', bibFile: 'references.bib',
        createdAt: new Date().toISOString(),
      };
      localStorage.setItem('papyr:texProjects', JSON.stringify([project]));

      const texContent = [
        '\\documentclass{article}',
        '\\usepackage[utf8]{inputenc}',
        '\\usepackage{natbib}',
        '',
        '\\title{BPM in Health Care: Current Challenges and Future Directions}',
        '\\author{Research Notes}',
        '\\date{\\today}',
        '',
        '\\begin{document}',
        '\\maketitle',
        '',
        '\\section{Introduction}',
        'Healthcare organizations face increasing pressure to improve efficiency \\citep{rebuge2012}.',
        '',
        '\\section{Process Mining}',
        'Process mining reveals variations in patient pathways \\citep{mans2013}.',
        '',
        '\\section{Challenges}',
        '\\subsection{Regulatory Compliance}',
        'HIPAA, GDPR, and other frameworks constrain patient data flows.',
        '',
        '\\subsection{Clinical Workflow Complexity}',
        'Clinical workflows involve high variability and emergency exceptions.',
        '',
        '\\bibliographystyle{plainnat}',
        '\\bibliography{references}',
        '\\end{document}',
      ].join('\n');

      const bibContent = [
        '@article{rebuge2012,',
        '  author = {Rebuge, A. and Ferreira, D.R.},',
        '  title = {Business process analysis in healthcare environments},',
        '  journal = {Information Systems},',
        '  year = {2012}',
        '}',
        '',
        '@inproceedings{mans2013,',
        '  author = {Mans, R.S. and van der Aalst, W.M.P.},',
        '  title = {Process Mining in Healthcare},',
        '  year = {2013}',
        '}',
      ].join('\n');

      const files = { 'main.tex': texContent, 'references.bib': bibContent };
      localStorage.setItem('papyr:texFiles:proj-bpm', JSON.stringify(files));
    });

    await page.reload();
    const projects = await page.evaluate(() => JSON.parse(localStorage.getItem('papyr:texProjects') || '[]'));
    expect(projects).toHaveLength(1);
    expect(projects[0].name).toBe('BPM Healthcare Review');

    // Project files seeded the old way are moved into IndexedDB on load,
    // and the localStorage key is removed once the copy is verified (#109).
    const readIdb = () => page.evaluate(() => new Promise<Record<string, string>>((resolve, reject) => {
      const open = indexedDB.open('papyr-tex', 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains('files')) { db.close(); resolve({}); return; }
        const req = db.transaction('files').objectStore('files')
          .getAll(IDBKeyRange.bound(['proj-bpm'], ['proj-bpm', []]));
        req.onsuccess = () => {
          db.close();
          resolve(Object.fromEntries(req.result.map((r: { filename: string; content: string }) => [r.filename, r.content])));
        };
        req.onerror = () => reject(req.error);
      };
    }));
    await expect.poll(() => page.evaluate(() => localStorage.getItem('papyr:texFiles:proj-bpm'))).toBeNull();
    const files = await readIdb();
    expect(Object.keys(files)).toContain('main.tex');
    expect(Object.keys(files)).toContain('references.bib');
    expect(files['main.tex']).toContain('BPM in Health Care');
    expect(files['references.bib']).toContain('rebuge2012');
  });

  test('navigation between views works without crashes', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    const navButtons = page.locator('nav button, [role="tablist"] button, aside button');
    const count = await navButtons.count();
    expect(count).toBeGreaterThanOrEqual(1);

    for (let i = 0; i < Math.min(count, 4); i++) {
      const btn = navButtons.nth(i);
      if (await btn.isVisible()) {
        await btn.click();
        await page.waitForTimeout(300);
        const errorOverlay = page.locator('[data-testid="error-boundary"], .error-overlay');
        await expect(errorOverlay).toHaveCount(0);
      }
    }
  });

  test('can fetch the Dovepress BPM article page (online access)', async ({ page }) => {
    const response = await page.goto(
      'https://www.dovepress.com/business-process-management-in-health-care-current-challenges-and-futu-peer-reviewed-fulltext-article-IEH',
      { waitUntil: 'domcontentloaded', timeout: 30000 }
    );
    expect(response).not.toBeNull();
    expect(response!.status()).toBeLessThan(400);
    const body = await page.textContent('body');
    expect(body).toContain('Business Process Management');
  });

  test('BibTeX export produces valid output for BPM citations', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.evaluate(() => {
      const citations = [{
        id: 'cite-1', docId: 'doc-1', highlightId: '', bibtexKey: 'rebuge2012',
        author: 'Rebuge, Alvaro and Ferreira, Diogo R.',
        title: 'Business process analysis in healthcare environments',
        year: 2012, format: 'bibtex',
        rawBibtex: '@article{rebuge2012,\n  author = {Rebuge, Alvaro and Ferreira, Diogo R.},\n  title = {Business process analysis in healthcare environments},\n  journal = {Information Systems},\n  year = {2012}\n}',
        createdAt: '2024-01-01T00:00:00Z',
      }];
      localStorage.setItem('papyr:citations', JSON.stringify(citations));
    });

    await page.reload();
    const bibtex = await page.evaluate(() => {
      const citations = JSON.parse(localStorage.getItem('papyr:citations') || '[]');
      return citations.map((c: any) => c.rawBibtex).join('\n\n');
    });
    expect(bibtex).toContain('@article{rebuge2012');
    expect(bibtex).toContain('Rebuge, Alvaro');
    expect(bibtex).toContain('healthcare');
  });

  test('document list renders seeded BPM papers', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.evaluate(() => {
      const docs = [
        { id: 'doc-1', title: 'Business Process Management in Health Care', author: 'Rebuge, A.', year: 2012, filePath: 'bpm.pdf', indexedAt: new Date().toISOString(), contentHash: '', blobSyncedAt: null },
        { id: 'doc-2', title: 'Process Mining in Healthcare: Data Challenges', author: 'Mans, R.S.', year: 2013, filePath: 'pm.pdf', indexedAt: new Date().toISOString(), contentHash: '', blobSyncedAt: null },
      ];
      localStorage.setItem('papyr:documents', JSON.stringify(docs));
    });

    await page.reload();
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(1000);

    const pageContent = await page.textContent('body');
    expect(pageContent).toBeTruthy();
    // App should render without crashing
    expect(pageContent!.length).toBeGreaterThan(0);
  });
});