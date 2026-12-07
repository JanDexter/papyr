import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { PDFJSViewer } from '../PDFJSViewer';
import type { CitationSource } from './citationSources';

export function CitationSourceDialog({ source, onDismiss, onOpenDraft }: {
  source: CitationSource;
  onDismiss: () => void;
  onOpenDraft: () => void;
}) {
  const { document, highlight } = source;
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const passageRef = useRef<HTMLButtonElement>(null);
  const revealPassage = useRef(true);
  const [page, setPage] = useState(highlight?.page ?? 1);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [pageWidth, setPageWidth] = useState(0);
  const passageAvailable = highlight !== null && (pageCount === null || highlight.page <= pageCount);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const scroller = scrollRef.current!;
    dialog.showModal();
    const observer = new ResizeObserver(([entry]) => setPageWidth(Math.floor(entry.contentRect.width)));
    observer.observe(scroller);
    return () => {
      observer.disconnect();
      dialog.close();
    };
  }, []);

  const handlePageCount = useCallback((count: number) => {
    setPageCount(count);
    setPage(current => current <= count ? current : 1);
  }, []);

  const handlePageRendered = useCallback(() => {
    const passage = passageRef.current;
    if (revealPassage.current && passage) {
      revealPassage.current = false;
      passage.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }, []);

  const changePage = (nextPage: number) => {
    revealPassage.current = nextPage === highlight?.page;
    scrollRef.current?.scrollTo(0, 0);
    setPage(nextPage);
  };

  const close = () => {
    dialogRef.current?.close();
    onDismiss();
  };

  return (
    <dialog ref={dialogRef} className="citation-source-dialog" aria-labelledby={titleId} onCancel={event => {
      event.preventDefault();
      close();
    }}>
      <header className="citation-source-header">
        <div>
          <h2 id={titleId}>{document.title}</h2>
          <p>{document.author} · {document.year}</p>
        </div>
        <button type="button" className="btn btn-ghost" onClick={close}>Back to draft</button>
      </header>
      {passageAvailable && highlight ? (
        <blockquote className="citation-source-quote">
          <span>Cited passage · Page {highlight.page}</span>
          <p>{highlight.text}</p>
        </blockquote>
      ) : (
        <p className="citation-source-quote">{highlight
          ? 'The saved page is unavailable in this copy of the PDF.'
          : 'This citation has no saved passage.'}</p>
      )}
      <div className="citation-source-pages">
        <button type="button" className="pdf-nav-btn" disabled={page <= 1} aria-label="Previous page" onClick={() => changePage(page - 1)}>
          <span className="material-symbols-outlined" aria-hidden="true">chevron_left</span>
        </button>
        <span aria-live="polite">Page {page}{pageCount === null ? '' : ` of ${pageCount}`}</span>
        <button type="button" className="pdf-nav-btn" disabled={pageCount === null || page >= pageCount} aria-label="Next page" onClick={() => changePage(page + 1)}>
          <span className="material-symbols-outlined" aria-hidden="true">chevron_right</span>
        </button>
      </div>
      <div className="citation-source-scroll" ref={scrollRef} role="region" aria-label="Source PDF" tabIndex={0}>
        {pageWidth > 0 && (
          <PDFJSViewer docId={document.id} page={page} maxPageWidth={pageWidth} onNumPages={handlePageCount} onPageRendered={handlePageRendered}>
            {passageAvailable && highlight?.page === page && (
              <button type="button" ref={passageRef} className="citation-source-passage citation-passage-link"
                aria-label="Find this passage in the draft" title="Find this passage in the draft" onClick={onOpenDraft} style={{
                left: `${highlight.x * 100}%`, top: `${highlight.y * 100}%`,
                width: `${highlight.w * 100}%`, height: `${highlight.h * 100}%`,
              }} />
            )}
          </PDFJSViewer>
        )}
      </div>
    </dialog>
  );
}
