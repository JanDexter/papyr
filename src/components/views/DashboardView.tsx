import { useMemo, useState } from 'react';
import { MIN_NOTES_FOR_SYNTHESIS, useAppStore } from '../../store/useAppStore';
import { pickAndImportPdfs } from '../../lib/pickPdfs';
import type { AppView } from '../../App';

interface Props {
  onNavigate?: (v: AppView) => void;
}

interface Thread { title: string; summary: string }

/** The model is asked for bare JSON but, like most models, sometimes wraps
 * it in a fence or adds a sentence. Pull out the first balanced object
 * rather than trusting the whole response to parse; if nothing usable comes
 * back the raw text is still shown instead of being discarded. */
function parseSynthesis(raw: string): { threads: Thread[]; synthesis: string | null } {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(candidate.slice(start, end + 1));
      const threads: Thread[] = Array.isArray(obj.threads)
        ? obj.threads
            .filter((t: unknown) => t && typeof t === 'object')
            .map((t: Record<string, unknown>) => ({
              title: String(t.title ?? 'Untitled thread'),
              summary: String(t.summary ?? ''),
            }))
        : [];
      const synthesis = typeof obj.synthesis === 'string' ? obj.synthesis : null;
      if (threads.length || synthesis) return { threads, synthesis };
    } catch {
      // fall through to raw text
    }
  }
  return { threads: [], synthesis: raw.trim() || null };
}

export function DashboardView({ onNavigate }: Props) {
  const {
    notes, documents, citations,
    synthesis, isSynthesizing, synthesisError, generateSynthesis,
    importPdf, isLoading, texProjects, createTexProject, setActiveTexProject,
  } = useAppStore();
  const [openingSample, setOpeningSample] = useState(false);
  const [sampleError, setSampleError] = useState(false);

  const parsed = useMemo(
    () => (synthesis ? parseSynthesis(synthesis.content) : null),
    [synthesis],
  );

  const enoughNotes = notes.length >= MIN_NOTES_FOR_SYNTHESIS;
  const stale = synthesis != null && synthesis.noteCount !== notes.length;
  const empty = documents.length === 0 && notes.length === 0 && citations.length === 0;

  const openEditor = async () => {
    if (texProjects.length > 0) {
      onNavigate?.('latex');
      return;
    }
    setOpeningSample(true);
    setSampleError(false);
    try {
      const sample = await createTexProject('Sample paper');
      setActiveTexProject(sample);
      onNavigate?.('latex');
    } catch (error) {
      console.error('Could not open sample project:', error);
      setSampleError(true);
    } finally {
      setOpeningSample(false);
    }
  };

  if (empty) {
    return (
      <div className="canvas-content">
        <div className="dashboard-view dashboard-start">
          <header className="page-hero">
            <h1 className="page-title">Your research workspace</h1>
            <p className="page-subtitle">Read a paper, capture a note, or start writing in LaTeX.</p>
          </header>
          <div className="dashboard-start-actions">
            <button className="btn btn-primary" disabled={isLoading} onClick={() => {
              void pickAndImportPdfs(importPdf);
              onNavigate?.('library');
            }}>
              <span className="material-symbols-outlined" aria-hidden="true">upload_file</span>
              Import a PDF
            </button>
            <button className="btn btn-ghost" onClick={openEditor} disabled={isLoading || openingSample}>
              <span className="material-symbols-outlined" aria-hidden="true">description</span>
              {openingSample ? 'Opening…' : texProjects.length > 0 ? 'Open LaTeX editor' : 'Open a sample project'}
            </button>
          </div>
          {sampleError && <p role="alert">Couldn’t open the sample project. Please try again.</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="canvas-content">
      <div className="dashboard-view" style={{ maxWidth: 860, margin: '0 auto', width: '100%' }}>

        {/* Hero */}
        <header className="page-hero">
          <h1 className="page-title">Daily Synthesis</h1>
          <p className="page-subtitle">
            {`${documents.length} document${documents.length === 1 ? '' : 's'} · ${notes.length} note${notes.length === 1 ? '' : 's'} · ${citations.length} citation${citations.length === 1 ? '' : 's'}`}
          </p>
        </header>

        {/* Active Threads */}
        <section style={{ marginBottom: 64 }}>
          <div className="section-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h2 className="section-title">Active Threads</h2>
            {parsed && parsed.threads.length > 0 && (
              <span style={{ fontSize: 12, color: 'var(--secondary)', fontFamily: 'var(--font-label)' }}>
                {parsed.threads.length} identified
              </span>
            )}
          </div>

          {parsed && parsed.threads.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {parsed.threads.map((t, i) => (
                <div
                  key={i}
                  onClick={() => onNavigate?.('notes')}
                  style={{
                    padding: '16px 18px', background: 'var(--surface-container-lowest)',
                    border: 'var(--ghost-border)', borderRadius: 'var(--r-xl)', cursor: 'pointer',
                  }}
                >
                  <div style={{ fontFamily: 'var(--font-headline)', fontSize: 15, fontWeight: 700, marginBottom: 6 }}>
                    {t.title}
                  </div>
                  <div style={{ fontFamily: 'var(--font-body)', fontSize: 14, lineHeight: 1.65, color: 'var(--on-surface-variant)' }}>
                    {t.summary}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state" style={{ padding: '40px 0', background: 'var(--surface-container-lowest)', borderRadius: 'var(--r-xl)', border: 'var(--ghost-border)' }}>
              <span className="material-symbols-outlined" style={{ fontSize: 32, marginBottom: 16 }}>account_tree</span>
              <div className="empty-state-title">No threads generated yet</div>
              <div className="empty-state-desc">
                {enoughNotes
                  ? 'Run a synthesis below to group your notes into themes.'
                  : `Threads appear once you have at least ${MIN_NOTES_FOR_SYNTHESIS} notes (you have ${notes.length}).`}
              </div>
            </div>
          )}
        </section>

        {/* AI Synthesis */}
        <section className="ai-synthesis-card">
          <div className="ai-synthesis-dot" style={{ background: synthesis ? 'var(--tertiary-container)' : 'var(--surface-container-highest)' }}>
            <span className="material-symbols-outlined" style={{ fontVariationSettings: "'FILL' 1" }}>auto_awesome</span>
          </div>
          <h2 className="section-title" style={{ marginBottom: 16, color: 'var(--secondary)' }}>AI Synthesis: Emerging Patterns</h2>

          <div style={{ fontFamily: 'var(--font-body)', fontSize: 16, lineHeight: 1.75, color: 'var(--on-surface-variant)' }}>
            {parsed?.synthesis ? (
              <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{parsed.synthesis}</p>
            ) : (
              <p style={{ fontStyle: 'italic', textAlign: 'center', opacity: 0.7, margin: '20px 0' }}>
                {enoughNotes
                  ? 'Ready to synthesise your notes.'
                  : `Requires at least ${MIN_NOTES_FOR_SYNTHESIS} conceptual notes to begin synthesis (you have ${notes.length}).`}
              </p>
            )}
          </div>

          {synthesisError && (
            <div style={{ marginTop: 14, fontSize: 13, color: 'var(--error, #b3261e)' }}>
              Synthesis failed: {synthesisError}
            </div>
          )}

          <div style={{ marginTop: 20, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <button
              className="btn btn-primary"
              onClick={generateSynthesis}
              disabled={!enoughNotes || isSynthesizing}
              style={{ opacity: !enoughNotes || isSynthesizing ? 0.55 : 1, cursor: !enoughNotes || isSynthesizing ? 'not-allowed' : 'pointer' }}
            >
              {isSynthesizing ? 'Synthesising…' : synthesis ? 'Regenerate' : 'Generate Synthesis'}
            </button>
            {synthesis && (
              <span style={{ fontSize: 12, color: 'var(--secondary)', fontFamily: 'var(--font-label)' }}>
                From {synthesis.noteCount} note{synthesis.noteCount === 1 ? '' : 's'} · {new Date(synthesis.generatedAt).toLocaleString()}
                {stale && ' · notes have changed since'}
              </span>
            )}
          </div>
        </section>

      </div>
    </div>
  );
}
