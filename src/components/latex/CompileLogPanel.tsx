import { useCallback, useMemo, useState } from 'react';
import type { CompileError } from '../../store/useAppStore';
import type { EditorView } from '@codemirror/view';

/**
 * CompileLogPanel — Displays structured compilation errors/warnings and raw
 * log output in a tabbed interface within the logs pane.
 *
 * Features:
 * - Errors displayed first (sorted by line asc), then warnings (sorted by line asc)
 * - Errors: red icon, Warnings: amber/yellow icon
 * - Click-to-navigate: scrolls editor to referenced line and highlights it
 * - Entries with line === 0 or line > doc length are not clickable
 * - Tab to switch between "Structured" and "Raw Log" views
 * - Highlight persists until user edits or clicks a different error
 *
 * Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6
 */

type LogTab = 'structured' | 'raw';

interface CompileLogPanelProps {
  errors: CompileError[];
  rawLog: string;
  /** Returns the current EditorView instance (if any) for click-to-navigate. */
  getView: () => EditorView | null;
  onClose: () => void;
  onExplainError?: (entry: CompileError) => void;
}

export function CompileLogPanel({ errors, rawLog, getView, onClose, onExplainError }: CompileLogPanelProps) {
  const [activeTab, setActiveTab] = useState<LogTab>('structured');
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);

  // Sort: errors first by line ascending, then warnings by line ascending
  const sortedEntries = useMemo(() => {
    const errs = errors.filter(e => e.type === 'error').sort((a, b) => a.line - b.line);
    const warns = errors.filter(e => e.type === 'warning').sort((a, b) => a.line - b.line);
    return [...errs, ...warns];
  }, [errors]);

  /** Determine document length from the editor to gate click-to-navigate */
  const getDocLineCount = useCallback((): number => {
    const view = getView();
    if (!view) return 0;
    return view.state.doc.lines;
  }, [getView]);

  /** Check if an entry is clickable (line > 0 and <= doc length) */
  const isClickable = useCallback((entry: CompileError): boolean => {
    if (entry.line <= 0) return false;
    const lineCount = getDocLineCount();
    if (lineCount === 0) return false;
    return entry.line <= lineCount;
  }, [getDocLineCount]);

  /** Navigate to a line in the editor and highlight it */
  const handleEntryClick = useCallback((entry: CompileError, index: number) => {
    if (!isClickable(entry)) return;

    const view = getView();
    if (!view) return;

    const lineCount = view.state.doc.lines;
    if (entry.line > lineCount || entry.line <= 0) return;

    // Get the line info to scroll to
    const line = view.state.doc.line(entry.line);

    // Dispatch selection to the line start and scroll it into view
    view.dispatch({
      selection: { anchor: line.from },
      scrollIntoView: true,
    });

    // Focus the editor
    view.focus();

    // Track which entry is highlighted
    setHighlightedIndex(index);
  }, [getView, isClickable]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Header with tabs and close */}
      <div style={{
        padding: '6px 16px',
        background: 'var(--surface-container-high)',
        borderBottom: '1px solid var(--outline-variant)',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <button
            onClick={() => setActiveTab('structured')}
            style={{
              padding: '4px 10px',
              border: 'none',
              borderRadius: 'var(--r-md, 6px)',
              fontSize: 11,
              fontWeight: 600,
              fontFamily: 'var(--font-label)',
              letterSpacing: '0.3px',
              textTransform: 'uppercase',
              cursor: 'pointer',
              color: activeTab === 'structured' ? 'var(--accent)' : 'var(--secondary)',
              background: activeTab === 'structured' ? 'var(--primary-fixed)' : 'transparent',
            }}
          >
            Issues
          </button>
          <button
            onClick={() => setActiveTab('raw')}
            style={{
              padding: '4px 10px',
              border: 'none',
              borderRadius: 'var(--r-md, 6px)',
              fontSize: 11,
              fontWeight: 600,
              fontFamily: 'var(--font-label)',
              letterSpacing: '0.3px',
              textTransform: 'uppercase',
              cursor: 'pointer',
              color: activeTab === 'raw' ? 'var(--accent)' : 'var(--secondary)',
              background: activeTab === 'raw' ? 'var(--primary-fixed)' : 'transparent',
            }}
          >
            Raw Log
          </button>
        </div>
        <button
          onClick={onClose}
          style={{ cursor: 'pointer', background: 'none', border: 'none', color: 'var(--secondary)', display: 'flex' }}
          aria-label="Close compilation logs"
        >
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>close</span>
        </button>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflowY: 'auto', padding: activeTab === 'raw' ? 0 : undefined }}>
        {activeTab === 'structured' ? (
          <StructuredView
            entries={sortedEntries}
            highlightedIndex={highlightedIndex}
            isClickable={isClickable}
            onEntryClick={handleEntryClick}
            onExplainError={onExplainError}
          />
        ) : (
          <RawLogView rawLog={rawLog} />
        )}
      </div>
    </div>
  );
}

// ─── Structured View ─────────────────────────────────────────────────────────

interface StructuredViewProps {
  entries: CompileError[];
  highlightedIndex: number | null;
  isClickable: (entry: CompileError) => boolean;
  onEntryClick: (entry: CompileError, index: number) => void;
  onExplainError?: (entry: CompileError) => void;
}

function StructuredView({ entries, highlightedIndex, isClickable, onEntryClick, onExplainError }: StructuredViewProps) {
  if (entries.length === 0) {
    return (
      <div style={{ padding: 16, color: 'var(--tertiary)', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
        Build completed successfully. No errors.
      </div>
    );
  }

  return (
    <div style={{ padding: '8px 0' }} role="list" aria-label="Compilation issues">
      {entries.map((entry, i) => {
        const clickable = isClickable(entry);
        const isError = entry.type === 'error';
        const isHighlighted = highlightedIndex === i;

        return (
          <div
            key={i}
            role="listitem"
            onClick={clickable ? () => onEntryClick(entry, i) : undefined}
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: '6px 16px',
              cursor: clickable ? 'pointer' : 'default',
              background: isHighlighted ? 'var(--surface-container-highest, rgba(0,0,0,0.06))' : 'transparent',
              borderLeft: isHighlighted ? '3px solid var(--primary)' : '3px solid transparent',
              opacity: clickable ? 1 : 0.7,
            }}
            onMouseEnter={(e) => {
              if (clickable) (e.currentTarget as HTMLElement).style.background = 'var(--surface-container-high)';
            }}
            onMouseLeave={(e) => {
              (e.currentTarget as HTMLElement).style.background = isHighlighted
                ? 'var(--surface-container-highest, rgba(0,0,0,0.06))'
                : 'transparent';
            }}
            title={clickable ? `Go to line ${entry.line}` : entry.line <= 0 ? 'No line reference' : 'Line exceeds document length'}
          >
            {/* Icon */}
            <span
              className="material-symbols-outlined"
              style={{
                fontSize: 16,
                marginTop: 1,
                color: isError ? 'var(--error, #b3261e)' : 'var(--warning, #e8a317)',
                fontVariationSettings: "'FILL' 1",
                flexShrink: 0,
              }}
            >
              {isError ? 'error' : 'warning'}
            </span>

            {/* Content */}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 12,
                lineHeight: '1.5',
                color: 'var(--on-surface)',
                wordBreak: 'break-word',
              }}>
                {entry.message}
              </div>
              {entry.line > 0 && (
                <div style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: 11,
                  color: 'var(--on-surface-variant)',
                  marginTop: 2,
                }}>
                  Line {entry.line}
                </div>
              )}
            </div>
            {isError && onExplainError && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onExplainError(entry); }}
                title="Ask AI to explain and fix this error"
                style={{
                  flexShrink: 0, padding: '2px 8px', borderRadius: 'var(--r-sm)',
                  border: 'var(--ghost-border)', background: 'var(--surface-container-lowest)',
                  color: 'var(--accent)', fontFamily: 'var(--font-label)', fontSize: 11,
                  fontWeight: 600, cursor: 'pointer',
                }}
              >
                Explain
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ─── Raw Log View ────────────────────────────────────────────────────────────

function RawLogView({ rawLog }: { rawLog: string }) {
  if (!rawLog) {
    return (
      <div style={{ padding: 16, color: 'var(--tertiary)', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
        No log output available.
      </div>
    );
  }

  return (
    <pre style={{
      margin: 0,
      padding: 16,
      fontFamily: 'var(--font-mono)',
      fontSize: 11,
      lineHeight: '1.6',
      color: 'var(--on-surface-variant)',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      overflow: 'auto',
      height: '100%',
    }}>
      {rawLog}
    </pre>
  );
}
