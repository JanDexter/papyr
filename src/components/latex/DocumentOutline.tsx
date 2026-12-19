import { useMemo, useState } from 'react';
import type { EditorView } from '@codemirror/view';
import { parseOutline, type OutlineItem } from '../../core';

export interface DocumentOutlineProps {
  source: string;
  getView: () => EditorView | null;
}

/**
 * Collapsible LaTeX document section outline backed by `papyr-core`'s
 * `parseOutline` WASM parser. Clicking any section jumps CodeMirror to its line.
 */
export function DocumentOutline({ source, getView }: DocumentOutlineProps) {
  const [collapsed, setCollapsed] = useState(false);

  const items = useMemo<OutlineItem[]>(() => {
    if (!source.trim()) return [];
    try {
      return parseOutline(source);
    } catch {
      return [];
    }
  }, [source]);

  const jumpToLine = (lineNumber: number) => {
    const view = getView();
    if (!view || lineNumber <= 0) return;
    const clamped = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
    const lineInfo = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: lineInfo.from },
      scrollIntoView: true,
    });
    view.focus();
  };

  return (
    <div style={{ borderTop: 'var(--ghost-border)' }}>
      <button
        type="button"
        onClick={() => setCollapsed(c => !c)}
        aria-expanded={!collapsed}
        style={{
          width: '100%', padding: '10px 14px', display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', background: 'transparent', border: 'none',
          cursor: 'pointer', color: 'var(--secondary)', fontFamily: 'var(--font-headline)',
          fontSize: 12, fontWeight: 600,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span className="material-symbols-outlined" style={{ fontSize: 15 }}>toc</span>
          Sections ({items.length})
        </span>
        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
          {collapsed ? 'expand_more' : 'expand_less'}
        </span>
      </button>

      {!collapsed && (
        <div style={{ maxHeight: 220, overflowY: 'auto', paddingBottom: 8 }}>
          {items.length === 0 ? (
            <div style={{ padding: '4px 16px 8px', fontSize: 11, color: 'var(--outline)', fontFamily: 'var(--font-label)' }}>
              No \section headings yet
            </div>
          ) : (
            items.map((item) => (
              <button
                key={`${item.id}-${item.line}`}
                type="button"
                onClick={() => jumpToLine(item.line)}
                title={`Line ${item.line}: ${item.title}`}
                style={{
                  width: '100%', textAlign: 'left', display: 'flex', alignItems: 'baseline', gap: 6,
                  padding: `5px 12px 5px ${14 + Math.min(item.depth, 3) * 12}px`,
                  background: 'transparent', border: 'none', cursor: 'pointer',
                  color: 'var(--on-surface-variant)', fontFamily: 'var(--font-label)', fontSize: 12,
                }}
              >
                {item.number && (
                  <span style={{ color: 'var(--accent)', fontWeight: 600, flexShrink: 0 }}>
                    {item.number}
                  </span>
                )}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {item.title || '(untitled)'}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
