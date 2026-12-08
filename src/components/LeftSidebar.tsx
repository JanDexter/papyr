import { useEffect, useState, type DragEvent } from 'react';
import { isTauri } from '../api';
import { useAppStore } from '../store/useAppStore';
import { matchesQuery } from '../lib/search';
import { importBrowserPdfFiles, pickAndImportPdfs } from '../lib/pickPdfs';
import type { AppView } from '../App';

interface Props {
  activeView: AppView;
  onNavigate: (v: AppView) => void;
}

const NAV_ITEMS = [
  { view: 'dashboard' as AppView, icon: 'dashboard',    label: 'Dashboard' },
  { view: 'library'   as AppView, icon: 'library_books', label: 'Library' },
  { view: 'notes'     as AppView, icon: 'description',   label: 'Notes' },
  { view: 'graph'     as AppView, icon: 'account_tree',  label: 'Knowledge Graph' },
  { view: 'latex'     as AppView, icon: 'functions',     label: 'LaTeX Editor' },
];

export function LeftSidebar({ activeView, onNavigate }: Props) {
  const {
    documents: allDocuments, importPdf, activeDocument, setActiveDocument, searchQuery,
    rightTab, setRightTab, rightSidebarOpen, setRightSidebarOpen,
  } = useAppStore();
  // Filtered in step with LibraryView, so the sidebar list and the document
  // grid never disagree about what the current search matches.
  const documents = allDocuments.filter(d => matchesQuery(searchQuery, d.title, d.author, d.year));
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    import('@tauri-apps/api/webview').then(({ getCurrentWebview }) => {
      getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === 'drop') {
          setDragging(false);
          event.payload.paths
            .filter((p: string) => p.toLowerCase().endsWith('.pdf'))
            .forEach((p: string) => importPdf(p).catch(console.error));
        } else if (event.payload.type === 'over') {
          setDragging(true);
        } else {
          setDragging(false);
        }
      }).then(fn => { unlisten = fn; }).catch(console.error);
    }).catch(console.error);
    return () => unlisten?.();
  }, [importPdf]);

  const openFilePicker = () => pickAndImportPdfs(importPdf);

  const onBrowserDragOver = (e: DragEvent<HTMLElement>) => {
    if (isTauri || activeView !== 'library') return;
    e.preventDefault();
    if (!dragging) setDragging(true);
  };

  const onBrowserDragLeave = (e: DragEvent<HTMLElement>) => {
    if (isTauri || activeView !== 'library') return;
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };

  const onBrowserDrop = (e: DragEvent<HTMLElement>) => {
    if (isTauri || activeView !== 'library') return;
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (e.dataTransfer?.files?.length) {
      void importBrowserPdfFiles(Array.from(e.dataTransfer.files), importPdf);
    }
  };

  return (
    <aside
      className="left-sidebar"
      onDragEnter={onBrowserDragOver}
      onDragOver={onBrowserDragOver}
      onDragLeave={onBrowserDragLeave}
      onDrop={onBrowserDrop}
    >
      {/* Main nav */}
      <nav className="sidebar-nav" style={{ paddingTop: 16 }}>
        {NAV_ITEMS.map(item => (
          <button
            key={item.view}
            className={`nav-item ${activeView === item.view ? 'active' : ''}`}
            onClick={() => onNavigate(item.view)}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 20 }}>{item.icon}</span>
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      {/* PDF drop zone + document list (Library view only) */}
      {activeView === 'library' && (
        <>
          <button
            className={`drop-zone ${dragging ? 'dragging' : ''}`}
            onClick={openFilePicker}
          >
            <span className="material-symbols-outlined drop-zone-icon" aria-hidden="true">upload_file</span>
            {isTauri ? 'Drop PDFs here' : 'Import PDF'}
          </button>

          {documents.length > 0 && (
            <>
              <div style={{ padding: '4px 16px 6px', fontSize: 10, fontWeight: 700, letterSpacing: '0.6px', textTransform: 'uppercase', color: 'var(--secondary)' }}>
                Documents
              </div>
              <div style={{ flex: 1, overflowY: 'auto' }}>
                {documents.map((doc) => (
                  <button
                    key={doc.id}
                    className={`lib-item ${activeDocument?.id === doc.id ? 'active' : ''}`}
                    aria-current={activeDocument?.id === doc.id ? 'true' : undefined}
                    onClick={() => setActiveDocument(doc)}
                  >
                    <span className="material-symbols-outlined lib-item-icon" aria-hidden="true">picture_as_pdf</span>
                    <span>
                      <span className="lib-item-title">{doc.title}</span>
                      <span className="lib-item-meta">{doc.author} · {doc.year}</span>
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {/* Footer nav */}
      <div className="sidebar-footer">
        <button
          className={`nav-item ${activeView === 'latex' && rightSidebarOpen && rightTab === 'ai' ? 'active' : ''}`}
          onClick={() => { setRightTab('ai'); setRightSidebarOpen(true); onNavigate('latex'); }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>psychology</span>
          <span>AI Insights</span>
        </button>
        <button
          className={`nav-item ${activeView === 'latex' && rightSidebarOpen && rightTab === 'citations' ? 'active' : ''}`}
          onClick={() => { setRightTab('citations'); setRightSidebarOpen(true); onNavigate('latex'); }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>format_quote</span>
          <span>Citations</span>
        </button>
      </div>
    </aside>
  );
}
