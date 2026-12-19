import React, { Suspense, useEffect, useState, type DragEvent, type MouseEvent } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { matchesQuery } from '../../lib/search';
import { importBrowserPdfFiles, pickAndImportPdfs } from '../../lib/pickPdfs';
import { isTauri, type Document } from '../../api';
import type { PdfSelectionInfo } from '../PDFJSViewer';
import { CitationDraftPicker } from '../latex/CitationDraftPicker';
import { findCitationDrafts, type CitationDraftLocation } from '../latex/citationDrafts';

const PDFJSViewer = React.lazy(() =>
  import('../PDFJSViewer').then(m => ({ default: m.PDFJSViewer }))
);

export function LibraryView({ onOpenCitationDraft }: { onOpenCitationDraft?: (target: CitationDraftLocation) => void }) {
  const { activeDocument, setActiveDocument, documents, importPdf, highlights, citations, texProjects, collabToken, uploadDocumentBlob, parseDocumentMetadata, updateDocumentMetadata, searchQuery } = useAppStore();
  const [draftLookup, setDraftLookup] = useState<{ docId: string; keys: ReadonlySet<string> } | null>(null);
  const [pdfSelection, setPdfSelection] = useState<PdfSelectionInfo | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [numPages, setNumPages] = useState(1);
  const [syncingDocId, setSyncingDocId] = useState<string | null>(null);
  const [parsingDocId, setParsingDocId] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [pdfZoom, setPdfZoom] = useState(100);
  const [editingMetaDocId, setEditingMetaDocId] = useState<string | null>(null);
  const [metaTitle, setMetaTitle] = useState('');
  const [metaAuthor, setMetaAuthor] = useState('');
  const [metaYear, setMetaYear] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);

  const beginEditMeta = (doc: Document) => {
    setEditingMetaDocId(doc.id);
    setMetaTitle(doc.title);
    setMetaAuthor(doc.author);
    setMetaYear(String(doc.year || ''));
  };

  const cancelEditMeta = () => {
    setEditingMetaDocId(null);
  };

  const saveEditMeta = async (docId: string) => {
    setSavingMeta(true);
    try {
      const parsedYear = Number.parseInt(metaYear.trim(), 10);
      await updateDocumentMetadata(docId, {
        title: metaTitle,
        author: metaAuthor,
        year: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : undefined,
      });
      setEditingMetaDocId(null);
    } catch (err) {
      console.error('Update metadata failed:', err);
    } finally {
      setSavingMeta(false);
    }
  };

  // Reset to page 1 and drop any pending selection when switching documents
  // — otherwise a doc with fewer pages than the last one could be left on
  // an out-of-range page.
  useEffect(() => {
    setCurrentPage(1);
    setNumPages(1);
    setPdfSelection(null);
  }, [activeDocument?.id]);

  const handleSyncDoc = async (e: MouseEvent, docId: string) => {
    e.stopPropagation();
    setSyncingDocId(docId);
    try {
      await uploadDocumentBlob(docId);
    } catch (err) {
      console.error('Blob upload failed:', err);
    } finally {
      setSyncingDocId(null);
    }
  };

  const handleParseDoc = async (e: MouseEvent, docId: string) => {
    e.stopPropagation();
    setParsingDocId(docId);
    setParseError(null);
    try {
      await parseDocumentMetadata(docId);
    } catch (err) {
      console.error('Metadata parse failed:', err);
      setParseError(String(err));
    } finally {
      setParsingDocId(null);
    }
  };

  const openFilePicker = () => pickAndImportPdfs(importPdf);
  const [libraryDragging, setLibraryDragging] = useState(false);

  const onLibraryDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (isTauri) return;
    e.preventDefault();
    if (!libraryDragging) setLibraryDragging(true);
  };

  const onLibraryDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (isTauri) return;
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setLibraryDragging(false);
    }
  };

  const onLibraryDrop = (e: DragEvent<HTMLDivElement>) => {
    if (isTauri) return;
    e.preventDefault();
    e.stopPropagation();
    setLibraryDragging(false);
    if (e.dataTransfer?.files?.length) {
      void importBrowserPdfFiles(Array.from(e.dataTransfer.files), importPdf);
    }
  };

  const docs = documents.filter(d => matchesQuery(searchQuery, d.title, d.author, d.year));

  const pageHighlights = highlights.filter(
    h => h.docId === (activeDocument as any)?.id && h.page === currentPage
  );

  if (!activeDocument) {
    return (
      <div className="canvas-content" style={{ flexDirection: 'row', overflow: 'hidden' }}>
        <div
          className="library-view"
          style={{
            flex: 1,
            overflowY: 'auto',
            outline: libraryDragging ? '2px dashed var(--accent-strong)' : undefined,
            outlineOffset: -8,
          }}
          onDragEnter={onLibraryDragOver}
          onDragOver={onLibraryDragOver}
          onDragLeave={onLibraryDragLeave}
          onDrop={onLibraryDrop}
        >
          <header style={{ marginBottom: 40 }}>
            <h1 className="page-title" style={{ fontSize: '2.5rem' }}>Library Archive</h1>
            <p className="page-subtitle" style={{ fontSize: 16 }}>Upload PDF documents to start building your research library.</p>
          </header>

          {docs.length === 0 ? (
            <div className="empty-state" style={{ paddingTop: 64 }}>
              <span className="material-symbols-outlined" style={{ fontSize: 48, color: 'var(--secondary)' }}>
                {documents.length > 0 ? 'search_off' : 'library_books'}
              </span>
              <div className="empty-state-title">
                {documents.length > 0 ? 'No matching documents' : 'No documents yet'}
              </div>
              <div className="empty-state-desc">
                {documents.length > 0
                  ? `None of your ${documents.length} documents match "${searchQuery}"`
                  : isTauri ? 'Choose a PDF or drop it into the sidebar.' : 'Choose a PDF to add your first source.'}
              </div>
              <button
                onClick={openFilePicker}
                style={{
                  marginTop: 16,
                  // Hidden when the library is non-empty and search merely
                  // filtered everything out — "upload" isn't the fix then.
                  display: documents.length > 0 ? 'none' : 'flex',
                  alignItems: 'center', gap: 8,
                  padding: '10px 20px', background: 'var(--primary)', color: 'white',
                  borderRadius: 'var(--r-full)', fontFamily: 'var(--font-headline)',
                  fontSize: 13, fontWeight: 700, cursor: 'pointer', border: 'none',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>upload_file</span>
                Upload Document
              </button>
            </div>
          ) : (
            <>
            {parseError && (
              <div style={{
                marginBottom: 16, padding: '10px 14px', borderRadius: 'var(--r-lg)',
                background: 'var(--surface-container-low)', border: 'var(--ghost-border)',
                fontSize: 12, color: 'var(--error, #b3261e)',
              }}>
                Metadata parse failed: {parseError}
              </div>
            )}
            <div className="doc-grid">
              {docs.map(doc => (
                <div key={doc.id} className="doc-card">
                  <div className="doc-card-type" style={{ justifyContent: 'space-between' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span className="material-symbols-outlined" style={{ fontSize: 14, color: 'var(--accent)' }}>picture_as_pdf</span>
                      PDF Document
                    </span>
                    <button
                      type="button"
                      className="icon-action"
                      aria-label="Edit metadata"
                      title="Edit metadata"
                      onClick={(e) => { e.stopPropagation(); beginEditMeta(doc); }}
                      style={{ padding: 2 }}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 14 }}>edit</span>
                    </button>
                  </div>
                  {editingMetaDocId === doc.id ? (
                    <form
                      onSubmit={(e) => { e.preventDefault(); void saveEditMeta(doc.id); }}
                      style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}
                    >
                      <input
                        type="text"
                        aria-label="Document title"
                        placeholder="Title"
                        value={metaTitle}
                        onChange={e => setMetaTitle(e.target.value)}
                        style={{
                          padding: '5px 8px', borderRadius: 'var(--r-sm)', border: 'var(--ghost-border)',
                          background: 'var(--surface-container-lowest)', color: 'var(--on-surface)', fontSize: 12,
                        }}
                      />
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="text"
                          aria-label="Document author"
                          placeholder="Author"
                          value={metaAuthor}
                          onChange={e => setMetaAuthor(e.target.value)}
                          style={{
                            flex: 1, minWidth: 0, padding: '5px 8px', borderRadius: 'var(--r-sm)', border: 'var(--ghost-border)',
                            background: 'var(--surface-container-lowest)', color: 'var(--on-surface)', fontSize: 12,
                          }}
                        />
                        <input
                          type="number"
                          aria-label="Document year"
                          placeholder="Year"
                          value={metaYear}
                          onChange={e => setMetaYear(e.target.value)}
                          style={{
                            width: 72, padding: '5px 8px', borderRadius: 'var(--r-sm)', border: 'var(--ghost-border)',
                            background: 'var(--surface-container-lowest)', color: 'var(--on-surface)', fontSize: 12,
                          }}
                        />
                      </div>
                      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                        <button type="button" className="small-btn ghost-btn" onClick={cancelEditMeta} disabled={savingMeta}>
                          Cancel
                        </button>
                        <button type="submit" className="small-btn primary-btn" disabled={savingMeta}>
                          {savingMeta ? 'Saving…' : 'Save'}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <h3 className="doc-card-title">
                        <button className="doc-card-open" onClick={() => setActiveDocument(doc)}>{doc.title}</button>
                      </h3>
                      <p className="doc-card-desc" style={{ fontFamily: 'var(--font-body)', fontSize: 13, color: 'var(--on-surface-variant)', lineHeight: 1.6 }}>
                        {doc.author}{doc.year ? ` · ${doc.year}` : ''}
                      </p>
                    </>
                  )}
                  <div className="doc-card-footer" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span className="doc-date">Added {new Date(doc.indexedAt).toLocaleDateString()}</span>
                    {collabToken && (
                      <button
                        onClick={(e) => handleParseDoc(e, doc.id)}
                        disabled={parsingDocId === doc.id}
                        title="Extract title, author and year from the PDF using Amazon Nova"
                        style={{
                          display: 'flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--secondary)',
                          background: 'transparent', border: 'none', cursor: 'pointer', padding: 0,
                          opacity: parsingDocId === doc.id ? 0.6 : 1,
                        }}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: 13 }}>auto_awesome</span>
                        {parsingDocId === doc.id ? 'Parsing…' : 'Parse'}
                      </button>
                    )}
                    {collabToken && (
                      doc.blobSyncedAt ? (
                        <span
                          title={`Synced ${new Date(doc.blobSyncedAt).toLocaleString()}`}
                          style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--tertiary)' }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 13 }}>cloud_done</span>
                          Synced
                        </span>
                      ) : (
                        <button
                          onClick={(e) => handleSyncDoc(e, doc.id)}
                          disabled={syncingDocId === doc.id}
                          title="Upload this PDF to the shared workspace"
                          style={{
                            display: 'flex', alignItems: 'center', gap: 3, fontSize: 11, color: 'var(--secondary)',
                            background: 'transparent', border: 'none', cursor: 'pointer', padding: 0,
                            opacity: syncingDocId === doc.id ? 0.6 : 1,
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 13 }}>
                            {syncingDocId === doc.id ? 'sync' : 'cloud_upload'}
                          </span>
                          {syncingDocId === doc.id ? 'Syncing…' : 'Sync'}
                        </button>
                      )
                    )}
                  </div>
                </div>
              ))}
            </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // PDF viewer mode
  return (
    <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
      {/* Small doc list */}
      <div style={{ width: 240, borderRight: 'var(--ghost-border)', overflowY: 'auto', padding: 12, background: 'var(--surface-container-low)', flexShrink: 0 }}>
        <button
          onClick={() => setActiveDocument(null)}
          style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 12, fontFamily: 'var(--font-label)', fontSize: 12, color: 'var(--on-surface-variant)', padding: '4px 8px', borderRadius: 'var(--r-md)', border: 'var(--ghost-border)', background: 'transparent', cursor: 'pointer' }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>arrow_back</span>
          Back to Library
        </button>
        {docs.map(d => (
          <button key={d.id} className={`doc-card reader-doc-card ${activeDocument?.id === d.id ? 'active' : ''}`} aria-current={activeDocument?.id === d.id ? 'true' : undefined} onClick={() => setActiveDocument(d)}>
            <span className="doc-card-type" style={{ marginBottom: 4 }}>
              <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 12, color: 'var(--primary-fixed)' }}>picture_as_pdf</span>
              PDF
            </span>
            <span style={{ display: 'block', fontFamily: 'var(--font-headline)', fontSize: 13, fontWeight: 600, color: 'var(--on-surface)', lineHeight: 1.3 }}>{d.title}</span>
          </button>
        ))}
      </div>

      {/* PDF pane */}
      <div className="pdf-viewer-area">
        {/* Toolbar */}
        <div className="pdf-toolbar">
          <div className="pdf-toolbar-left">
            <button className="pdf-nav-btn" onClick={() => setCurrentPage(p => Math.max(1, p - 1))} disabled={currentPage <= 1}>
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>chevron_left</span>
            </button>
            <span className="pdf-page-nav">{currentPage} / {numPages}</span>
            <button className="pdf-nav-btn" onClick={() => setCurrentPage(p => Math.min(numPages, p + 1))} disabled={currentPage >= numPages}>
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>chevron_right</span>
            </button>
          </div>
          <div className="pdf-toolbar-right">
            <span style={{ fontFamily: 'var(--font-label)', fontSize: 12, color: 'var(--on-surface-variant)', marginRight: 6 }}>
              {activeDocument.title}
            </span>
            <button
              type="button"
              className="pdf-nav-btn"
              aria-label="Edit metadata"
              title="Edit metadata"
              onClick={() => editingMetaDocId === activeDocument.id ? cancelEditMeta() : beginEditMeta(activeDocument)}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 15 }}>edit</span>
            </button>
            <button className="pdf-nav-btn" onClick={() => setPdfZoom(z => Math.max(50, z - 10))} title="Zoom out">
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>zoom_out</span>
            </button>
            <span style={{ fontFamily: 'var(--font-label)', fontSize: 11, color: 'var(--on-surface-variant)' }}>{pdfZoom}%</span>
            <button className="pdf-nav-btn" onClick={() => setPdfZoom(z => Math.min(200, z + 10))} title="Zoom in">
              <span className="material-symbols-outlined" style={{ fontSize: 16 }}>zoom_in</span>
            </button>
          </div>
        </div>
        {editingMetaDocId === activeDocument.id && (
          <form
            onSubmit={(e) => { e.preventDefault(); void saveEditMeta(activeDocument.id); }}
            style={{
              display: 'flex', alignItems: 'center', gap: 8, padding: '8px 16px',
              background: 'var(--surface-container-low)', borderBottom: 'var(--ghost-border)',
            }}
          >
            <input
              type="text"
              aria-label="Document title"
              placeholder="Title"
              value={metaTitle}
              onChange={e => setMetaTitle(e.target.value)}
              style={{
                flex: 2, minWidth: 0, padding: '4px 8px', borderRadius: 'var(--r-sm)', border: 'var(--ghost-border)',
                background: 'var(--surface-container-lowest)', color: 'var(--on-surface)', fontSize: 12,
              }}
            />
            <input
              type="text"
              aria-label="Document author"
              placeholder="Author"
              value={metaAuthor}
              onChange={e => setMetaAuthor(e.target.value)}
              style={{
                flex: 1, minWidth: 0, padding: '4px 8px', borderRadius: 'var(--r-sm)', border: 'var(--ghost-border)',
                background: 'var(--surface-container-lowest)', color: 'var(--on-surface)', fontSize: 12,
              }}
            />
            <input
              type="number"
              aria-label="Document year"
              placeholder="Year"
              value={metaYear}
              onChange={e => setMetaYear(e.target.value)}
              style={{
                width: 72, padding: '4px 8px', borderRadius: 'var(--r-sm)', border: 'var(--ghost-border)',
                background: 'var(--surface-container-lowest)', color: 'var(--on-surface)', fontSize: 12,
              }}
            />
            <button type="button" className="small-btn ghost-btn" onClick={cancelEditMeta} disabled={savingMeta}>Cancel</button>
            <button type="submit" className="small-btn primary-btn" disabled={savingMeta}>{savingMeta ? 'Saving…' : 'Save'}</button>
          </form>
        )}

        {/* Page */}
        <div className="pdf-canvas-wrapper" onClick={() => setPdfSelection(null)}>
          <Suspense fallback={<div className="view-loader"><div className="spinner" /></div>}>
          <PDFJSViewer
            docId={(activeDocument as any).id}
            page={currentPage}
            zoom={pdfZoom}
            onNumPages={setNumPages}
            onSelection={setPdfSelection}
          >
            {pageHighlights.map(h => {
              const keys = new Set(citations.filter(citation => citation.highlightId === h.id && citation.docId === h.docId
                && citations.filter(other => other.bibtexKey.toLowerCase() === citation.bibtexKey.toLowerCase()).length === 1)
                .map(citation => citation.bibtexKey));
              const style = {
                  position: 'absolute',
                  top: `${h.y * 100}%`,
                  left: `${h.x * 100}%`,
                  width: `${h.w * 100}%`,
                  height: `${h.h * 100}%`,
                  background: h.color === 'yellow' ? 'rgba(255,220,0,0.35)' : 'rgba(100,149,237,0.35)',
                  borderRadius: 2,
              } satisfies React.CSSProperties;
              return onOpenCitationDraft && keys.size > 0 ? (
                <button key={h.id} type="button" className="citation-passage-link" style={style}
                  aria-label={`Find citation in drafts: ${h.text}`} title="Find this passage in your drafts"
                  onClick={event => {
                    event.stopPropagation();
                    setDraftLookup({ docId: h.docId, keys });
                  }} />
              ) : <div key={h.id} style={{ ...style, pointerEvents: 'none' }} />;
            })}
          </PDFJSViewer>
          </Suspense>
        </div>

        {/* Floating toolbar */}
        {pdfSelection && (
          <AnnotationToolbar
            selection={pdfSelection}
            doc={activeDocument}
            // Dismiss only the selection the action was taken on. The save
            // runs first and can be slow (IPC to SQLite on desktop); by the
            // time it returns the reader may have selected something else,
            // whose toolbar must stay (#96).
            onDismiss={done => setPdfSelection(cur => (cur === done ? null : cur))}
          />
        )}
        {onOpenCitationDraft && draftLookup?.docId === activeDocument.id && (
          <CitationDraftPicker
            load={async () => (await Promise.all(texProjects.map(project => findCitationDrafts(project, draftLookup.keys)))).flat()}
            onChoose={target => {
              setDraftLookup(null);
              onOpenCitationDraft(target);
            }}
            onDismiss={() => setDraftLookup(null)}
          />
        )}
      </div>
    </div>
  );
}

function AnnotationToolbar({ selection, doc, onDismiss }: { selection: PdfSelectionInfo; doc: Document; onDismiss: (done: PdfSelectionInfo) => void }) {
  const { createHighlight, createNote, createCitationFromSelection, setRightTab } = useAppStore();
  const [savingCitation, setSavingCitation] = useState(false);
  const [citationError, setCitationError] = useState<PdfSelectionInfo | null>(null);
  const { text, page, xFrac: x, yFrac: y, wFrac: w, hFrac: h, clientX, clientY, quotePrefix, quoteSuffix } = selection;

  const hl = async () => {
    await createHighlight({ docId: doc.id, text, page, x, y, w, h, color: 'yellow', quotePrefix: quotePrefix || '', quoteSuffix: quoteSuffix || '' });
    onDismiss(selection);
  };

  const note = async () => {
    const highlight = await createHighlight({ docId: doc.id, text, page, x, y, w, h, color: 'blue', quotePrefix: quotePrefix || '', quoteSuffix: quoteSuffix || '' });
    await createNote({
      highlightId: highlight.id,
      docId: doc.id,
      content: `Note on: "${text.slice(0, 80)}${text.length > 80 ? '…' : ''}"`,
      sourceText: text,
      aiGenerated: false,
    });
    setRightTab('notes');
    onDismiss(selection);
  };

  const cite = async () => {
    setSavingCitation(true);
    setCitationError(null);
    try {
      await createCitationFromSelection(doc, {
        text, page, x, y, w, h, quotePrefix: quotePrefix || '', quoteSuffix: quoteSuffix || '',
      });
      setRightTab('citations');
      onDismiss(selection);
    } catch (error) {
      console.error('Could not save citation:', error);
      setCitationError(selection);
    } finally {
      setSavingCitation(false);
    }
  };

  return (
    <div className="floating-toolbar" style={{ left: clientX - 110, top: clientY - 50, position: 'fixed' }} onClick={e => e.stopPropagation()}>
      <button className="float-btn hl-btn"   onClick={hl}>   <span className="material-symbols-outlined" style={{ fontSize: 14 }}>highlight</span>  Highlight</button>
      <button className="float-btn note-btn" onClick={note}> <span className="material-symbols-outlined" style={{ fontSize: 14 }}>edit_note</span>   Note</button>
      <button className="float-btn cite-btn" onClick={cite} disabled={savingCitation}>
        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 14 }}>format_quote</span>
        {savingCitation ? 'Saving…' : 'Cite'}
      </button>
      {citationError === selection && <span role="alert">Couldn’t save citation. Try again.</span>}
    </div>
  );
}
