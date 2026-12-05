import { useState } from 'react';
import { api } from '../../api';
import { useAppStore } from '../../store/useAppStore';
import { matchesQuery } from '../../lib/search';
import type { Document } from '../../api';

/** Returns true when the document still has placeholder metadata that was
 * assigned automatically on import (author='Unknown' or year<=0). */
export function hasPlaceholderMetadata(doc: Document | undefined): boolean {
  if (!doc) return false;
  return doc.author === 'Unknown' || doc.year <= 0;
}

/** Builds a source context string for the AI prompt, omitting any placeholder
 * metadata fields that would pollute the model's output. */
function buildSourceContext(doc: Document | undefined): string {
  if (!doc) return '';
  const parts: string[] = [`"${doc.title}"`];
  if (doc.author !== 'Unknown') parts.push(`by ${doc.author}`);
  if (doc.year > 0) parts.push(`(${doc.year})`);
  return `Source: ${parts.join(' ')}.`;
}

export function NotesView() {
  const {
    notes: allNotes, highlights, documents, searchQuery,
    updateNote, aiMode, aiParamsFor, collabToken, parseDocumentMetadata,
  } = useAppStore();
  const notes = allNotes.filter(n => matchesQuery(searchQuery, n.content, n.sourceText,
    documents.find(d => d.id === n.docId)?.title));

  const [expandingId, setExpandingId] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  /** Sends the note (and the passage it came from) to the configured AI
   * provider and appends the elaboration to the note rather than replacing
   * it — the researcher's own wording is the thing worth keeping. */
  const handleAiExpand = async (noteId: string) => {
    const note = allNotes.find(n => n.id === noteId);
    if (!note) return;
    setExpandingId(noteId);
    setAiError(null);
    try {
      let doc = documents.find(d => d.id === note.docId);

      // Auto-parse metadata if we have a collab token and the document still
      // has placeholder metadata — improves AI Expand quality transparently.
      if (doc && hasPlaceholderMetadata(doc) && collabToken) {
        try {
          await parseDocumentMetadata(doc.id);
          // Re-fetch the updated document from the store
          doc = useAppStore.getState().documents.find(d => d.id === note.docId);
        } catch {
          // Non-fatal: proceed with whatever metadata we have
        }
      }

      const prompt = [
        'Expand this research note into a fuller paragraph suitable for a thesis literature review.',
        'Keep the original claim intact; do not invent citations, statistics, or findings.',
        buildSourceContext(doc),
        note.sourceText ? `Quoted passage: "${note.sourceText}"` : '',
        `Note: ${note.content}`,
      ].filter(Boolean).join('\n\n');

      const response = await api.aiComplete(aiParamsFor(prompt));
      const text = response.trim();
      if (!text) throw new Error('Model returned an empty response');
      await updateNote(noteId, `${note.content}\n\n---\n${text}`);
    } catch (e) {
      console.error('AI Expand failed:', e);
      setAiError(String(e));
    } finally {
      setExpandingId(null);
    }
  };


  if (notes.length === 0) {
    const filteredOut = allNotes.length > 0;
    return (
      <div className="canvas-content" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div className="empty-state" style={{ maxWidth: 400 }}>
          <span className="material-symbols-outlined" style={{ fontSize: 48, marginBottom: 16 }}>
            {filteredOut ? 'search_off' : 'edit_note'}
          </span>
          <div className="empty-state-title">{filteredOut ? 'No matching notes' : 'No notes yet'}</div>
          <div className="empty-state-desc">
            {filteredOut
              ? `None of your ${allNotes.length} notes match "${searchQuery}"`
              : 'Capture highlights or write new concepts. They will appear here for synthesis.'}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="notes-view">
      {/* Note editor main area */}
      <div className="notes-editor-area" style={{ flex: 1, maxWidth: 'none', paddingTop: 0 }}>

        {/* Notes from highlights */}
        {notes.length > 0 && (
          <div style={{ marginTop: 40, borderTop: 'var(--ghost-border)', paddingTop: 24 }}>
            <h3 style={{ fontFamily: 'var(--font-headline)', fontSize: 15, fontWeight: 700, color: 'var(--on-surface)', marginBottom: 16 }}>
              Captured Notes ({notes.length})
            </h3>
            {aiError && (
              <div style={{
                marginBottom: 16, padding: '10px 14px', borderRadius: 'var(--r-lg)',
                background: 'var(--surface-container-low)', border: 'var(--ghost-border)',
                fontSize: 12, color: 'var(--error, #b3261e)',
              }}>
                AI Expand failed: {aiError}
              </div>
            )}
            {notes.map(note => {
              const hl = highlights.find(h => h.id === note.highlightId);
              const doc = documents.find(d => d.id === note.docId) as any;
              return (
                <div key={note.id} className="note-card">
                  <div className="note-card-source">
                    <span className="material-symbols-outlined" style={{ fontSize: 12 }}>library_books</span>
                    {doc?.title?.slice(0, 35) || 'Unknown source'}
                    {hl && <button className="note-card-link">↗ p.{hl.page}</button>}
                  </div>
                  {note.sourceText && <div className="note-card-quote">"{note.sourceText.slice(0, 120)}…"</div>}
                  <div className="note-card-content">{note.content}</div>
                  <div className="note-card-actions">
                    <button className="small-btn primary-btn" onClick={() => (window as any).__papyrInsert?.(`\n\\begin{quote}\n${note.sourceText}\n\\end{quote}\n`)}>→ Send to Editor</button>
                    <button
                      className="small-btn"
                      onClick={() => handleAiExpand(note.id)}
                      disabled={expandingId === note.id}
                      title={aiMode === 'local' ? 'Expand using your local model' : 'Expand using the configured cloud provider'}
                    >
                      {expandingId === note.id ? 'Expanding…' : 'AI Expand'}
                    </button>
                  </div>
                  {hasPlaceholderMetadata(doc) && (
                    <div style={{
                      marginTop: 6, fontSize: 11, color: 'var(--warning)',
                      fontFamily: 'var(--font-label)', display: 'flex', alignItems: 'center', gap: 4,
                    }}>
                      <span className="material-symbols-outlined" style={{ fontSize: 14, color: 'var(--warning)' }}>info</span>
                      Tip: Run Parse on this document for better AI results
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
