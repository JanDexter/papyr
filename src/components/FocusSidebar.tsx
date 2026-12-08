import { useEffect, useState } from 'react';
import { api } from '../api';
import { MIN_NOTES_FOR_SYNTHESIS, useAppStore } from '../store/useAppStore';
import { matchesQuery } from '../lib/search';
import { pickAndImportPdfs } from '../lib/pickPdfs';
import { parseSynthesis } from '../lib/synthesisParse';
import type { AppView } from '../App';
import type { ProvenanceLink } from '../api';

interface Props { activeView: AppView; onNavigate?: (view: AppView) => void; }

export function FocusSidebar({ activeView, onNavigate }: Props) {
  const {
    citations, notes, documents, synthesis, texProjects,
    aiMode, rightTab, setRightTab, aiParamsFor, createNote,
    activeDocument, setActiveDocument, setActiveTexProject,
    activeGraphNodeId, setRightSidebarOpen, importPdf,
  } = useAppStore();
  const [aiInput, setAiInput] = useState('');
  const [contextText, setContextText] = useState('');
  const [selectedContextDocId, setSelectedContextDocId] = useState<string>(() => activeDocument?.id ?? '');
  const [savingContext, setSavingContext] = useState(false);
  const [contextSaved, setContextSaved] = useState(false);

  useEffect(() => {
    setSelectedContextDocId(activeDocument?.id ?? '');
  }, [activeDocument?.id]);

  useEffect(() => {
    if (selectedContextDocId && !documents.some(d => d.id === selectedContextDocId)) {
      setSelectedContextDocId('');
    }
  }, [documents, selectedContextDocId]);

  /** Persists the free-text "Contextual Integration" box as a real note,
   * linked to the chosen source document (or general if unlinked). */
  const handleSaveContext = async () => {
    const content = contextText.trim();
    if (!content) return;
    setSavingContext(true);
    setContextSaved(false);
    try {
      await createNote({
        highlightId: '',
        docId: selectedContextDocId,
        content,
        sourceText: '',
        aiGenerated: false,
      });
      setContextText('');
      setContextSaved(true);
      setTimeout(() => setContextSaved(false), 3000);
    } catch (e) {
      console.error('Save Context failed:', e);
    } finally {
      setSavingContext(false);
    }
  };
  const [aiMessages, setAiMessages] = useState([
    { role: 'assistant', text: 'Hello! I can help summarize highlights, expand notes, fix grammar, or discuss your research.' },
  ]);

  const sendAi = async () => {
    if (!aiInput.trim()) return;
    const msg = aiInput.trim();
    setAiMessages(m => [...m, { role: 'user', text: msg }]);
    setAiInput('');
    try {
      const response = await api.aiComplete(aiParamsFor(msg));
      setAiMessages(m => [...m, { role: 'assistant', text: response }]);
    } catch (e) {
      setAiMessages(m => [...m, {
        role: 'assistant',
        text: aiMode === 'local'
          ? `[Local AI] Error: ${String(e)}`
          : `[Cloud AI] Error: ${String(e)}`,
      }]);
    }
  };

  // Dashboard: show Current Context + LaTeX Projects
  if (activeView === 'dashboard') {
    const isEmpty = documents.length === 0 && notes.length === 0 && citations.length === 0;
    return (
      <aside className="focus-sidebar">
        <div className="focus-sidebar-header">
          <span className="focus-sidebar-label">Current Context</span>
        </div>

        <div className="focus-section">
          {isEmpty ? (
            <div style={{ textAlign: 'center', padding: '20px 0', color: 'var(--secondary)', fontSize: 13, fontFamily: 'var(--font-body)' }}>
              No active tasks.<br />Upload a document to begin.
            </div>
          ) : (
            <div className="ctx-card">
              <div className="ctx-card-row">
                <span className="material-symbols-outlined" style={{ color: 'var(--tertiary)' }}>analytics</span>
                <div>
                  <div className="ctx-card-title">Database Stats</div>
                  <div className="ctx-card-sub">{documents.length} documents, {notes.length} notes, {citations.length} citations</div>
                </div>
              </div>
            </div>
          )}
        </div>

        {texProjects.length > 0 && (
          <div className="focus-section" style={{ marginTop: 16 }}>
            <div className="focus-section-label">
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>functions</span>
              LaTeX Projects
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {texProjects.map(p => (
                <button
                  key={p.id}
                  onClick={() => { setActiveTexProject(p); onNavigate?.('latex'); }}
                  style={{
                    width: '100%', textAlign: 'left', padding: '8px 10px',
                    background: 'var(--surface-container-lowest)', border: 'var(--ghost-border)',
                    borderRadius: 'var(--r-lg)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8,
                    fontFamily: 'var(--font-label)', fontSize: 12, fontWeight: 600, color: 'var(--on-surface)',
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 15, color: 'var(--accent)' }}>description</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </aside>
    );
  }

  // Library: focus sidebar — show Active Threads (from Synthesis) + Upload
  if (activeView === 'library') {
    const parsedThreads = synthesis ? parseSynthesis(synthesis.content).threads : [];
    return (
      <aside className="focus-sidebar">
        <div className="focus-section" style={{ paddingTop: 20 }}>
          <div className="focus-section-label">
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>topic</span>
            Active Threads
          </div>
          {parsedThreads.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {parsedThreads.map((t, i) => (
                <button
                  key={i}
                  onClick={() => onNavigate?.('notes')}
                  style={{
                    width: '100%', textAlign: 'left', padding: '10px 12px',
                    background: 'var(--surface-container-lowest)', border: 'var(--ghost-border)',
                    borderRadius: 'var(--r-lg)', cursor: 'pointer',
                  }}
                >
                  <div style={{ fontFamily: 'var(--font-headline)', fontSize: 12, fontWeight: 700, color: 'var(--on-surface)', marginBottom: 3 }}>
                    {t.title}
                  </div>
                  {t.summary && (
                    <div style={{ fontFamily: 'var(--font-body)', fontSize: 12, lineHeight: 1.45, color: 'var(--secondary)' }}>
                      {t.summary}
                    </div>
                  )}
                </button>
              ))}
            </div>
          ) : notes.length >= MIN_NOTES_FOR_SYNTHESIS ? (
            <div>
              <div style={{ fontSize: 12, color: 'var(--secondary)', fontFamily: 'var(--font-body)', marginBottom: 8 }}>
                You have enough notes to synthesize themes.
              </div>
              <button className="small-btn primary-btn" onClick={() => onNavigate?.('dashboard')}>
                Generate on Dashboard
              </button>
            </div>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--secondary)', fontFamily: 'var(--font-body)' }}>
              No threads detected yet.
            </div>
          )}
        </div>

        <div className="focus-section">
          <button
            onClick={() => pickAndImportPdfs(importPdf)}
            style={{
              width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center',
              gap: 8, padding: '10px', background: 'var(--surface-container)',
              border: '2px dashed var(--outline-variant)', borderRadius: 'var(--r-lg)',
              fontFamily: 'var(--font-label)', fontSize: 13, fontWeight: 600,
              color: 'var(--secondary)', cursor: 'pointer',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>upload_file</span>
            Upload Document
          </button>
        </div>
      </aside>
    );
  }

  // Notes: show Citation Usage + Linked Entities
  if (activeView === 'notes') {
    return (
      <aside className="focus-sidebar">
        <div className="focus-sidebar-header">
          <span className="focus-sidebar-label">Focus Context</span>
          <button className="icon-action focus-sidebar-close" onClick={() => setRightSidebarOpen(false)}>
            <span className="material-symbols-outlined" style={{ fontSize: 18 }}>dock_to_right</span>
          </button>
        </div>

        <div className="focus-section">
          <div className="focus-section-label">
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>format_quote</span>
            Citation Usage
          </div>
          <div style={{ marginBottom: 8 }}>
            <label htmlFor="focus-source-document" style={{ display: 'block', fontSize: 11, fontFamily: 'var(--font-label)', color: 'var(--secondary)', marginBottom: 6 }}>
              Source Document
            </label>
            <select
              id="focus-source-document"
              aria-label="Source Document"
              value={selectedContextDocId}
              onChange={e => setSelectedContextDocId(e.target.value)}
              style={{
                width: '100%', padding: '8px 12px', border: 'var(--ghost-border)',
                borderRadius: 'var(--r-lg)', fontFamily: 'var(--font-label)', fontSize: 13,
                color: 'var(--on-surface)', background: 'var(--surface-container-lowest)', outline: 'none',
              }}
            >
              <option value="">General note (unlinked)</option>
              {documents.map(d => (
                <option key={d.id} value={d.id}>{d.title}</option>
              ))}
            </select>
          </div>
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 11, fontFamily: 'var(--font-label)', color: 'var(--secondary)', marginBottom: 6 }}>Contextual Integration</div>
            <textarea
              style={{
                width: '100%', padding: '8px 12px', border: 'var(--ghost-border)',
                borderRadius: 'var(--r-lg)', fontFamily: 'var(--font-body)', fontSize: 13,
                color: 'var(--on-surface)', background: 'var(--surface-container-lowest)',
                outline: 'none', resize: 'none', height: 80,
              }}
              placeholder="Detail how this supports the structural argument…"
              value={contextText}
              onChange={e => setContextText(e.target.value)}
            />
          </div>
          <button
            onClick={handleSaveContext}
            disabled={!contextText.trim() || savingContext}
            style={{
              width: '100%', padding: '8px', background: 'var(--surface-container)',
              border: 'var(--ghost-border)', borderRadius: 'var(--r-lg)',
              fontFamily: 'var(--font-label)', fontSize: 12, fontWeight: 600,
              color: 'var(--secondary)',
              cursor: contextText.trim() && !savingContext ? 'pointer' : 'not-allowed',
              opacity: contextText.trim() && !savingContext ? 1 : 0.55,
            }}
          >
            {savingContext ? 'Saving…' : 'Save Context'}
          </button>
          {contextSaved && (
            <div style={{ marginTop: 6, fontSize: 11, color: 'var(--tertiary)' }}>Saved as a new note</div>
          )}
        </div>

        <div className="focus-section">
          <div className="focus-section-label">
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>link</span>
            Linked Entities
          </div>
          <LinkedEntitiesPanel onNavigate={onNavigate} />
        </div>
      </aside>
    );
  }

  // Knowledge Graph: show Active Node panel driven by activeGraphNodeId
  if (activeView === 'graph') {
    const selectedUnlinked = activeGraphNodeId === 'doc:__unlinked__';
    const selectedDoc = !selectedUnlinked && activeGraphNodeId?.startsWith('doc:')
      ? documents.find(d => d.id === activeGraphNodeId.slice(4))
      : undefined;
    const selectedNote = activeGraphNodeId?.startsWith('note:')
      ? notes.find(n => n.id === activeGraphNodeId.slice(5))
      : undefined;

    if (selectedUnlinked) {
      const orphanCount = notes.filter(n => !documents.some(d => d.id === n.docId)).length;
      return (
        <aside className="focus-sidebar">
          <div className="focus-sidebar-header">
            <div>
              <div style={{ fontFamily: 'var(--font-label)', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: 'var(--secondary)', marginBottom: 4 }}>Active Node</div>
              <div style={{ fontFamily: 'var(--font-headline)', fontSize: 20, fontWeight: 700, color: 'var(--on-surface)' }}>Unlinked notes</div>
            </div>
          </div>
          <div className="focus-section">
            <div style={{ fontSize: 13, color: 'var(--on-surface-variant)', fontFamily: 'var(--font-body)', marginBottom: 12 }}>
              {orphanCount} note{orphanCount === 1 ? '' : 's'} not linked to a library PDF.
            </div>
            <button className="small-btn primary-btn" onClick={() => onNavigate?.('notes')}>
              Open in Notes
            </button>
          </div>
        </aside>
      );
    }

    if (selectedDoc) {
      const docNotes = notes.filter(n => n.docId === selectedDoc.id);
      const docCitations = citations.filter(c => c.docId === selectedDoc.id);
      return (
        <aside className="focus-sidebar">
          <div className="focus-sidebar-header">
            <div>
              <div style={{ fontFamily: 'var(--font-label)', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: 'var(--secondary)', marginBottom: 4 }}>Document Node</div>
              <div style={{ fontFamily: 'var(--font-headline)', fontSize: 18, fontWeight: 700, color: 'var(--on-surface)', lineHeight: 1.3 }}>{selectedDoc.title}</div>
              <div style={{ fontFamily: 'var(--font-label)', fontSize: 12, color: 'var(--secondary)', marginTop: 4 }}>{selectedDoc.author} · {selectedDoc.year}</div>
            </div>
          </div>
          <div className="focus-section">
            <div style={{ fontSize: 12, color: 'var(--on-surface-variant)', fontFamily: 'var(--font-label)', marginBottom: 12 }}>
              {docNotes.length} note{docNotes.length === 1 ? '' : 's'} · {docCitations.length} citation{docCitations.length === 1 ? '' : 's'}
            </div>
            {docNotes.slice(0, 3).map(n => (
              <div key={n.id} style={{ padding: '8px 10px', marginBottom: 6, background: 'var(--surface-container-lowest)', border: 'var(--ghost-border)', borderRadius: 'var(--r-lg)', fontSize: 12, fontFamily: 'var(--font-body)', color: 'var(--on-surface-variant)' }}>
                {(n.content || n.sourceText).slice(0, 120)}
              </div>
            ))}
            <button className="small-btn primary-btn" style={{ marginTop: 6 }} onClick={() => { setActiveDocument(selectedDoc); onNavigate?.('library'); }}>
              Open in Library
            </button>
          </div>
        </aside>
      );
    }

    if (selectedNote) {
      const parentDoc = documents.find(d => d.id === selectedNote.docId);
      return (
        <aside className="focus-sidebar">
          <div className="focus-sidebar-header">
            <div>
              <div style={{ fontFamily: 'var(--font-label)', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: 'var(--secondary)', marginBottom: 4 }}>Note Node</div>
              <div style={{ fontFamily: 'var(--font-headline)', fontSize: 20, fontWeight: 700, color: 'var(--on-surface)' }}>Selected Note</div>
            </div>
          </div>
          <div className="focus-section">
            {selectedNote.sourceText && (
              <div style={{ fontSize: 12, fontStyle: 'italic', color: 'var(--secondary)', fontFamily: 'var(--font-body)', marginBottom: 8 }}>
                "{selectedNote.sourceText}"
              </div>
            )}
            <div style={{ fontSize: 13, color: 'var(--on-surface)', fontFamily: 'var(--font-body)', lineHeight: 1.6, marginBottom: 10 }}>
              {selectedNote.content}
            </div>
            {parentDoc && (
              <div style={{ fontSize: 11, color: 'var(--secondary)', fontFamily: 'var(--font-label)', marginBottom: 12 }}>
                From: {parentDoc.title}
              </div>
            )}
            <button className="small-btn primary-btn" onClick={() => onNavigate?.('notes')}>
              Open in Notes
            </button>
          </div>
        </aside>
      );
    }

    return (
      <aside className="focus-sidebar">
        <div className="focus-sidebar-header">
          <div>
            <div style={{ fontFamily: 'var(--font-label)', fontSize: 10, fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: 'var(--secondary)', marginBottom: 4 }}>Active Node</div>
            <div style={{ fontFamily: 'var(--font-headline)', fontSize: 22, fontWeight: 700, color: 'var(--on-surface)' }}>No Node Selected</div>
          </div>
        </div>

        <div className="focus-section">
          <div style={{ fontSize: 13, color: 'var(--on-surface-variant)', fontFamily: 'var(--font-body)', lineHeight: 1.65 }}>
            Click on a node in the graph to view its summary, strongest connections, and related notes.
          </div>
        </div>
      </aside>
    );
  }

  // LaTeX: show Citations + Snippets + AI
  return (
    <aside className="focus-sidebar" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Tab row */}
      <div style={{ display: 'flex', borderBottom: 'var(--ghost-border)', padding: '0 12px', flexShrink: 0 }}>
        {(['citations', 'snippets', 'ai'] as const).map(t => (
          <button
            key={t}
            onClick={() => setRightTab(t as any)}
            style={{
              padding: '10px 14px', fontFamily: 'var(--font-label)', fontSize: 11, fontWeight: 600,
              color: rightTab === t ? '#ffffff' : 'var(--secondary)',
              borderBottom: `2px solid ${rightTab === t ? 'var(--accent-strong)' : 'transparent'}`,
              marginBottom: '-1px', textTransform: 'capitalize', transition: 'color 0.12s',
              letterSpacing: '0.5px', textAlign: 'center',
            }}
          >
            {t === 'citations' ? 'Citations' : t === 'snippets' ? 'Snippets' : 'AI'}
          </button>
        ))}
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '16px 16px' }}>
        {rightTab === 'citations' && <CitationsPanel />}
        {rightTab === 'snippets' && <SnippetsPanel />}
        {rightTab === 'ai' && (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            <div className={`ai-badge-bar ${aiMode === 'local' ? 'private' : 'cloud'}`}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor', animation: 'blink 2s infinite', display: 'inline-block' }} />
              {aiMode === 'local' ? '🔒 100% Private' : '☁ Cloud Mode'}
            </div>
            <div style={{ flex: 1, overflowY: 'auto', marginBottom: 8 }}>
              {aiMessages.map((m, i) => (
                <div key={i} className={`ai-message-bubble ${m.role}`}>{m.text}</div>
              ))}
            </div>
            <div className="ai-input-row" style={{ padding: 0 }}>
              <textarea
                className="ai-textarea"
                value={aiInput}
                onChange={e => setAiInput(e.target.value)}
                placeholder="Ask AI to summarize, expand, or paraphrase…"
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAi(); } }}
              />
              <div className="ai-send-row">
                <button className="ai-send-btn" onClick={sendAi}>Send</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

function CitationsPanel() {
  const { citations: allCitations, deleteCitation, exportBibtex, searchQuery } = useAppStore();
  const citations = allCitations.filter(c =>
    matchesQuery(searchQuery, c.title, c.author, c.bibtexKey, c.year));

  if (citations.length === 0) {
    const filteredOut = allCitations.length > 0;
    return (
      <div className="empty-state">
        <span className="material-symbols-outlined">{filteredOut ? 'search_off' : 'format_quote'}</span>
        <div className="empty-state-title">{filteredOut ? 'No matching citations' : 'No citations yet'}</div>
        <div className="empty-state-desc">
          {filteredOut
            ? `None of your ${allCitations.length} citations match "${searchQuery}"`
            : 'Highlight text in a PDF and click "Cite" to build your bibliography'}
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="export-bar">
        <button className="export-bar-btn" onClick={async () => {
          const bib = await exportBibtex().catch(() => citations.map(c => c.rawBibtex).join('\n\n'));
          navigator.clipboard.writeText(bib);
        }}>📋 Copy .bib</button>
        <button className="export-bar-btn" onClick={async () => {
          const bib = await exportBibtex().catch(() => citations.map(c => c.rawBibtex).join('\n\n'));
          const blob = new Blob([bib], { type: 'text/plain' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = url; a.download = 'references.bib'; a.click();
        }}>⬇ Export</button>
      </div>
      {citations.map(c => (
        <div key={c.id} className="cit-card">
          <div className="cit-key">{c.bibtexKey}</div>
          <div className="cit-title">{c.title}</div>
          <div className="cit-author">{c.author} · {c.year}</div>
          <div className="cit-actions">
            <button className="cit-action-btn insert-btn" onClick={() => (window as any).__papyrInsert?.(`\\cite{${c.bibtexKey}}`)}>
              Insert \cite&#123;&#125;
            </button>
            <button className="cit-action-btn" onClick={() => deleteCitation(c.id)}>Remove</button>
          </div>
        </div>
      ))}
    </div>
  );
}

function SnippetsPanel() {
  const snippets = [
    { trigger: '\\fig', name: 'Figure' },
    { trigger: '\\tab', name: 'Table' },
    { trigger: '\\thm', name: 'Theorem' },
    { trigger: '\\eq', name: 'Equation' },
    { trigger: '\\algo', name: 'Algorithm' },
    { trigger: '\\abs', name: 'Abstract' },
  ];

  const content: Record<string, string> = {
    '\\fig': '\\begin{figure}[h]\n  \\centering\n  \\includegraphics[width=0.8\\textwidth]{}\n  \\caption{}\n  \\label{fig:}\n\\end{figure}',
    '\\tab': '\\begin{table}[h]\n  \\centering\n  \\begin{tabular}{|c|c|}\n  \\hline\n  Col1 & Col2 \\\\\\\\\n  \\hline\n  \\end{tabular}\n  \\caption{}\n\\end{table}',
    '\\thm': '\\begin{theorem}\n  \n\\end{theorem}\n\\begin{proof}\n  \n\\end{proof}',
    '\\eq': '\\begin{equation}\n  \n  \\label{eq:}\n\\end{equation}',
    '\\algo': '\\begin{algorithm}\n  \\caption{}\n  \\begin{algorithmic}\n    \\State\n  \\end{algorithmic}\n\\end{algorithm}',
    '\\abs': '\\begin{abstract}\n  \n\\end{abstract}',
  };

  return (
    <div>
      <div style={{ fontFamily: 'var(--font-label)', fontSize: 11, color: 'var(--secondary)', marginBottom: 12 }}>
        Click to insert at cursor
      </div>
      {snippets.map(s => (
        <div key={s.trigger} className="snippet-row" onClick={() => (window as any).__papyrInsert?.(content[s.trigger])}>
          <span className="snippet-trigger-badge">{s.trigger}</span>
          <span className="snippet-label">{s.name}</span>
        </div>
      ))}
    </div>
  );
}


function LinkedEntitiesPanel({ onNavigate }: { onNavigate?: (view: AppView) => void }) {
  const { provenanceLinks, highlights, texProjects, deleteProvenanceLink, createProvenanceLink, setActiveTexProject } = useAppStore();
  const [showLinkModal, setShowLinkModal] = useState(false);
  const [selectedHighlightId, setSelectedHighlightId] = useState('');
  const [selectedTexProjectId, setSelectedTexProjectId] = useState('');
  const [selectedTexFile, setSelectedTexFile] = useState('');
  const [linkSnippet, setLinkSnippet] = useState('');
  const [texFiles, setTexFiles] = useState<string[]>([]);

  // Show links relevant to the current context (all links for now)
  const relevantLinks = provenanceLinks;

  const handleNavigateToLatex = (link: ProvenanceLink) => {
    const project = texProjects.find(p => p.id === link.texProjectId);
    if (project) {
      setActiveTexProject(project);
    }
    onNavigate?.('latex');
  };

  const handleOpenLinkModal = () => {
    setSelectedHighlightId(highlights.length > 0 ? highlights[0].id : '');
    setSelectedTexProjectId(texProjects.length > 0 ? texProjects[0].id : '');
    setSelectedTexFile('');
    setLinkSnippet('');
    setShowLinkModal(true);
    // Load tex files for first project
    if (texProjects.length > 0) {
      api.listTexFiles(texProjects[0].id).then(setTexFiles).catch(() => setTexFiles([]));
    }
  };

  const handleProjectChange = (projectId: string) => {
    setSelectedTexProjectId(projectId);
    setSelectedTexFile('');
    api.listTexFiles(projectId).then(setTexFiles).catch(() => setTexFiles([]));
  };

  const handleCreateLink = async () => {
    if (!selectedHighlightId || !selectedTexProjectId || !selectedTexFile) return;
    await createProvenanceLink({
      highlightId: selectedHighlightId,
      texProjectId: selectedTexProjectId,
      texFile: selectedTexFile,
      citeKey: null,
      snippet: linkSnippet || null,
    });
    setShowLinkModal(false);
  };

  if (relevantLinks.length === 0 && !showLinkModal) {
    return (
      <div>
        <div style={{ fontSize: 12, color: 'var(--secondary)', fontFamily: 'var(--font-body)', marginBottom: 8 }}>
          No entities linked to current context.
        </div>
        {highlights.length > 0 && texProjects.length > 0 && (
          <button
            onClick={handleOpenLinkModal}
            style={{
              width: '100%', padding: '8px', background: 'var(--surface-container)',
              border: '2px dashed var(--outline-variant)', borderRadius: 'var(--r-lg)',
              fontFamily: 'var(--font-label)', fontSize: 12, fontWeight: 600,
              color: 'var(--secondary)', cursor: 'pointer', display: 'flex',
              alignItems: 'center', justifyContent: 'center', gap: 6,
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: 16 }}>add_link</span>
            Link to LaTeX
          </button>
        )}
      </div>
    );
  }

  return (
    <div>
      {relevantLinks.map(link => {
        const hl = highlights.find(h => h.id === link.highlightId);
        return (
          <div
            key={link.id}
            style={{
              padding: '8px 10px', marginBottom: 6, background: 'var(--surface-container-lowest)',
              border: 'var(--ghost-border)', borderRadius: 'var(--r-lg)', cursor: 'pointer',
            }}
            onClick={() => handleNavigateToLatex(link)}
            role="button"
            tabIndex={0}
            onKeyDown={e => { if (e.key === 'Enter') handleNavigateToLatex(link); }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
              <span className="material-symbols-outlined" style={{ fontSize: 14, color: 'var(--tertiary)' }}>description</span>
              <span style={{ fontSize: 12, fontFamily: 'var(--font-label)', fontWeight: 600, color: 'var(--on-surface)' }}>
                {link.texFile}
              </span>
            </div>
            {link.snippet && (
              <div style={{ fontSize: 11, color: 'var(--secondary)', fontFamily: 'var(--font-body)', marginBottom: 4, fontStyle: 'italic' }}>
                "{link.snippet.length > 60 ? link.snippet.slice(0, 60) + '…' : link.snippet}"
              </div>
            )}
            {hl && (
              <div style={{ fontSize: 10, color: 'var(--outline)', fontFamily: 'var(--font-label)' }}>
                from: "{hl.text.length > 40 ? hl.text.slice(0, 40) + '…' : hl.text}"
              </div>
            )}
            <button
              onClick={e => { e.stopPropagation(); deleteProvenanceLink(link.id); }}
              style={{ marginTop: 4, fontSize: 10, color: 'var(--error)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'var(--font-label)' }}
            >
              Remove link
            </button>
          </div>
        );
      })}

      <button
        onClick={handleOpenLinkModal}
        style={{
          width: '100%', padding: '8px', marginTop: 8, background: 'var(--surface-container)',
          border: '2px dashed var(--outline-variant)', borderRadius: 'var(--r-lg)',
          fontFamily: 'var(--font-label)', fontSize: 12, fontWeight: 600,
          color: 'var(--secondary)', cursor: 'pointer', display: 'flex',
          alignItems: 'center', justifyContent: 'center', gap: 6,
        }}
      >
        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>add_link</span>
        Link to LaTeX
      </button>

      {showLinkModal && (
        <div style={{
          marginTop: 12, padding: 12, background: 'var(--surface-container)',
          border: 'var(--ghost-border)', borderRadius: 'var(--r-lg)',
        }}>
          <div style={{ fontFamily: 'var(--font-label)', fontSize: 11, fontWeight: 700, marginBottom: 8, color: 'var(--on-surface)' }}>
            Create Provenance Link
          </div>

          <label style={{ fontSize: 11, fontFamily: 'var(--font-label)', color: 'var(--secondary)', display: 'block', marginBottom: 4 }}>
            Highlight
          </label>
          <select
            value={selectedHighlightId}
            onChange={e => setSelectedHighlightId(e.target.value)}
            style={{ width: '100%', padding: '6px 8px', marginBottom: 8, border: 'var(--ghost-border)', borderRadius: 'var(--r-md)', fontSize: 12, fontFamily: 'var(--font-body)', background: 'var(--surface-container-lowest)', color: 'var(--on-surface)' }}
          >
            {highlights.map(h => (
              <option key={h.id} value={h.id}>
                {h.text.length > 40 ? h.text.slice(0, 40) + '…' : h.text}
              </option>
            ))}
          </select>

          <label style={{ fontSize: 11, fontFamily: 'var(--font-label)', color: 'var(--secondary)', display: 'block', marginBottom: 4 }}>
            LaTeX Project
          </label>
          <select
            value={selectedTexProjectId}
            onChange={e => handleProjectChange(e.target.value)}
            style={{ width: '100%', padding: '6px 8px', marginBottom: 8, border: 'var(--ghost-border)', borderRadius: 'var(--r-md)', fontSize: 12, fontFamily: 'var(--font-body)', background: 'var(--surface-container-lowest)', color: 'var(--on-surface)' }}
          >
            {texProjects.map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>

          <label style={{ fontSize: 11, fontFamily: 'var(--font-label)', color: 'var(--secondary)', display: 'block', marginBottom: 4 }}>
            TeX File
          </label>
          <select
            value={selectedTexFile}
            onChange={e => setSelectedTexFile(e.target.value)}
            style={{ width: '100%', padding: '6px 8px', marginBottom: 8, border: 'var(--ghost-border)', borderRadius: 'var(--r-md)', fontSize: 12, fontFamily: 'var(--font-body)', background: 'var(--surface-container-lowest)', color: 'var(--on-surface)' }}
          >
            <option value="">Select file…</option>
            {texFiles.map(f => (
              <option key={f} value={f}>{f}</option>
            ))}
          </select>

          <label style={{ fontSize: 11, fontFamily: 'var(--font-label)', color: 'var(--secondary)', display: 'block', marginBottom: 4 }}>
            Snippet (optional)
          </label>
          <textarea
            value={linkSnippet}
            onChange={e => setLinkSnippet(e.target.value)}
            placeholder="LaTeX text near the reference…"
            style={{ width: '100%', padding: '6px 8px', marginBottom: 8, border: 'var(--ghost-border)', borderRadius: 'var(--r-md)', fontSize: 12, fontFamily: 'var(--font-body)', background: 'var(--surface-container-lowest)', color: 'var(--on-surface)', resize: 'none', height: 50 }}
          />

          <div style={{ display: 'flex', gap: 6 }}>
            <button
              onClick={handleCreateLink}
              disabled={!selectedHighlightId || !selectedTexProjectId || !selectedTexFile}
              style={{ flex: 1, padding: '6px', border: 'var(--ghost-border)', borderRadius: 'var(--r-md)', fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-label)', cursor: 'pointer', background: 'var(--primary)', color: 'var(--on-primary)' }}
            >
              Create Link
            </button>
            <button
              onClick={() => setShowLinkModal(false)}
              style={{ flex: 1, padding: '6px', border: 'var(--ghost-border)', borderRadius: 'var(--r-md)', fontSize: 11, fontWeight: 600, fontFamily: 'var(--font-label)', cursor: 'pointer', background: 'var(--surface-container)', color: 'var(--secondary)' }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
