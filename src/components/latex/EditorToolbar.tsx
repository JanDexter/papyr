import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { EditorView } from '@codemirror/view';
import {
  wrapSelection, insertText, insertBlock, setSectionLevel,
  wrapInEnvironment, collectLabels, buildTable, buildFigure,
  type SectionLevel,
} from '../../editor/commands';
import { useAppStore } from '../../store/useAppStore';
import { MATH_GROUPS } from '../../editor/mathSymbols';

export interface EditorToolbarProps {
  getView: () => EditorView | null;
  /** Files in the current project, offered as figure sources. */
  projectFiles: string[];
  settingsOpen: boolean;
  onToggleSettings: () => void;
  readOnly?: boolean;
}

const SECTION_LEVELS: { value: SectionLevel | 'body'; label: string }[] = [
  { value: 'body', label: 'Body text' },
  { value: 'section', label: 'Section' },
  { value: 'subsection', label: 'Subsection' },
  { value: 'subsubsection', label: 'Sub-subsection' },
  { value: 'paragraph', label: 'Paragraph' },
];

/** Dropdown that closes on outside click and on Escape. */
function Menu({ label, icon, title, children, width = 260 }: {
  label?: string; icon: string; title: string; children: React.ReactNode; width?: number;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="tb-menu-wrap" ref={ref}>
      <button
        className={`tb-btn ${open ? 'active' : ''}`}
        onClick={() => setOpen(o => !o)}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>{icon}</span>
        {label && <span className="tb-btn-label">{label}</span>}
        <span className="material-symbols-outlined tb-caret" style={{ fontSize: 14 }}>arrow_drop_down</span>
      </button>
      {open && (
        <div className="tb-menu" role="menu" style={{ width }} onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

function MenuItem({ onClick, icon, children, hint }: {
  onClick: () => void; icon?: string; children: React.ReactNode; hint?: string;
}) {
  return (
    <button className="tb-menu-item" role="menuitem" onClick={onClick}>
      {icon && <span className="material-symbols-outlined" style={{ fontSize: 15 }}>{icon}</span>}
      <span className="tb-menu-item-label">{children}</span>
      {hint && <span className="tb-menu-item-hint">{hint}</span>}
    </button>
  );
}

/** Grid used to choose table dimensions, Word-style. */
function TableSizePicker({ onPick }: { onPick: (rows: number, cols: number) => void }) {
  const [hover, setHover] = useState({ r: 0, c: 0 });
  const MAX_R = 6;
  const MAX_C = 6;
  return (
    <div className="tb-table-picker" onMouseLeave={() => setHover({ r: 0, c: 0 })}>
      <div className="tb-table-grid">
        {Array.from({ length: MAX_R }, (_, r) => (
          <div key={r} className="tb-table-row">
            {Array.from({ length: MAX_C }, (_, c) => (
              <button
                key={c}
                className={`tb-table-cell ${r < hover.r && c < hover.c ? 'on' : ''}`}
                onMouseEnter={() => setHover({ r: r + 1, c: c + 1 })}
                onClick={() => onPick(r + 1, c + 1)}
                aria-label={`${r + 1} by ${c + 1} table`}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="tb-table-caption">
        {hover.r > 0 ? `${hover.r} × ${hover.c}` : 'Pick a size'}
      </div>
    </div>
  );
}

/**
 * The document editing toolbar — the "low-code" half of the editor.
 *
 * Every action is a CodeMirror transaction on the .tex buffer, so the
 * toolbar works identically in code mode and visual mode and never needs a
 * separate document model.
 */
export function EditorToolbar({
  getView, projectFiles, settingsOpen, onToggleSettings, readOnly = false,
}: EditorToolbarProps) {
  const citations = useAppStore(s => s.citations);
  const [labels, setLabels] = useState<string[]>([]);

  /** Runs `fn` against the live editor, if there is one. */
  const withView = useCallback((fn: (view: EditorView) => void) => {
    const view = getView();
    if (!view || readOnly) return;
    fn(view);
  }, [getView, readOnly]);

  // Labels are read on demand rather than tracked — the cross-reference menu
  // is the only consumer and it is cheap to rescan when it opens.
  const refreshLabels = useCallback(() => {
    const view = getView();
    setLabels(view ? collectLabels(view.state.doc.toString()) : []);
  }, [getView]);

  const imageFiles = projectFiles.filter(f => /\.(png|jpe?g|pdf|eps|svg)$/i.test(f));

  return (
    <div className="latex-toolbar-actions" role="toolbar" aria-label="Formatting">
      {/* Structure */}
      <select
        className="tb-select"
        title="Paragraph style"
        aria-label="Paragraph style"
        value=""
        disabled={readOnly}
        onChange={e => {
          const v = e.target.value as SectionLevel | 'body';
          if (!v) return;
          withView(view => setSectionLevel(view, v === 'body' ? null : v));
          e.target.value = '';
        }}
      >
        <option value="" disabled>Style</option>
        {SECTION_LEVELS.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
      </select>

      <span className="tb-sep" />

      {/* Inline formatting */}
      <button className="tb-btn tb-icon" title="Bold" aria-label="Bold" disabled={readOnly}
        onClick={() => withView(v => wrapSelection(v, '\\textbf{', '}'))}>
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>format_bold</span>
      </button>
      <button className="tb-btn tb-icon" title="Italic" aria-label="Italic" disabled={readOnly}
        onClick={() => withView(v => wrapSelection(v, '\\textit{', '}'))}>
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>format_italic</span>
      </button>
      <button className="tb-btn tb-icon" title="Underline" aria-label="Underline" disabled={readOnly}
        onClick={() => withView(v => wrapSelection(v, '\\underline{', '}'))}>
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>format_underlined</span>
      </button>
      <button className="tb-btn tb-icon" title="Monospace" aria-label="Monospace" disabled={readOnly}
        onClick={() => withView(v => wrapSelection(v, '\\texttt{', '}'))}>
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>code</span>
      </button>

      <span className="tb-sep" />

      {/* Lists */}
      <button className="tb-btn tb-icon" title="Bulleted list" aria-label="Bulleted list" disabled={readOnly}
        onClick={() => withView(v => wrapInEnvironment(v, 'itemize', true))}>
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>format_list_bulleted</span>
      </button>
      <button className="tb-btn tb-icon" title="Numbered list" aria-label="Numbered list" disabled={readOnly}
        onClick={() => withView(v => wrapInEnvironment(v, 'enumerate', true))}>
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>format_list_numbered</span>
      </button>
      <button className="tb-btn tb-icon" title="Block quote" aria-label="Block quote" disabled={readOnly}
        onClick={() => withView(v => wrapInEnvironment(v, 'quote'))}>
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>format_quote</span>
      </button>

      <span className="tb-sep" />

      {/* Insert */}
      <Menu icon="add" label="Insert" title="Insert an element">
        <MenuItem icon="functions" hint="$…$"
          onClick={() => withView(v => wrapSelection(v, '$', '$'))}>
          Inline equation
        </MenuItem>
        <MenuItem icon="calculate" hint="equation"
          onClick={() => withView(v => insertBlock(v,
            '\\begin{equation}\n  \n\\end{equation}', '\\begin{equation}\n  '.length))}>
          Display equation
        </MenuItem>
        <div className="tb-menu-sep" />
        <MenuItem icon="format_list_numbered"
          onClick={() => withView(v => insertBlock(v, '\\tableofcontents'))}>
          Table of contents
        </MenuItem>
        <MenuItem icon="sticky_note_2"
          onClick={() => withView(v => wrapSelection(v, '\\footnote{', '}'))}>
          Footnote
        </MenuItem>
        <MenuItem icon="link"
          onClick={() => withView(v => insertText(v, '\\href{https://}{link text}', 7))}>
          Link
        </MenuItem>
        <MenuItem icon="label"
          onClick={() => withView(v => insertText(v, '\\label{sec:}', 11))}>
          Label
        </MenuItem>
        <div className="tb-menu-sep" />
        <MenuItem icon="horizontal_rule"
          onClick={() => withView(v => insertBlock(v, '\\hrulefill'))}>
          Horizontal rule
        </MenuItem>
        <MenuItem icon="insert_page_break"
          onClick={() => withView(v => insertBlock(v, '\\newpage'))}>
          Page break
        </MenuItem>
      </Menu>

      {/* Table */}
      <Menu icon="table" title="Insert a table" width={200}>
        <TableSizePicker onPick={(r, c) => withView(v => insertBlock(v, buildTable(r, c)))} />
      </Menu>

      {/* Figure */}
      <Menu icon="image" title="Insert a figure" width={240}>
        {imageFiles.length === 0 ? (
          <>
            <div className="tb-menu-empty">No image files in this project.</div>
            <MenuItem icon="add_photo_alternate"
              onClick={() => withView(v => insertBlock(v, buildFigure('image.png')))}>
              Insert placeholder figure
            </MenuItem>
          </>
        ) : (
          imageFiles.map(f => (
            <MenuItem key={f} icon="image"
              onClick={() => withView(v => insertBlock(v, buildFigure(f)))}>
              {f}
            </MenuItem>
          ))
        )}
      </Menu>

      {/* Citation */}
      <Menu icon="format_quote" title="Insert a citation" width={300}>
        {citations.length === 0 ? (
          <div className="tb-menu-empty">
            No citations yet. Add references in the Library to cite them here.
          </div>
        ) : (
          citations.map(c => (
            <MenuItem key={c.id} icon="book" hint={String(c.year || '')}
              onClick={() => withView(v => insertText(v, `\\cite{${c.bibtexKey}}`))}>
              {c.author}{c.title ? ` — ${c.title}` : ''}
            </MenuItem>
          ))
        )}
      </Menu>

      {/* Cross-reference */}
      <span onMouseDown={refreshLabels}>
        <Menu icon="alternate_email" title="Insert a cross-reference" width={240}>
          {labels.length === 0 ? (
            <div className="tb-menu-empty">
              No labels in this document. Insert a label first.
            </div>
          ) : (
            labels.map(l => (
              <MenuItem key={l} icon="tag"
                onClick={() => withView(v => insertText(v, `\\ref{${l}}`))}>
                {l}
              </MenuItem>
            ))
          )}
        </Menu>
      </span>

      {/* Math palette */}
      <Menu icon="functions" title="Math symbols" width={320}>
        <div className="tb-math">
          {MATH_GROUPS.map(group => (
            <div key={group.name} className="tb-math-group">
              <div className="tb-math-group-name">{group.name}</div>
              <div className="tb-math-grid">
                {group.symbols.map(sym => (
                  <button
                    key={sym.latex}
                    className="tb-math-btn"
                    title={sym.latex}
                    onClick={() => withView(v => insertText(
                      v, sym.insert ?? `${sym.latex} `, sym.cursorOffset,
                    ))}
                  >
                    {sym.display}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Menu>

      <span className="tb-sep" />

      <button
        className={`tb-btn ${settingsOpen ? 'active' : ''}`}
        onClick={onToggleSettings}
        title="Document settings — class, paper size, margins"
        aria-pressed={settingsOpen}
      >
        <span className="material-symbols-outlined" style={{ fontSize: 15 }}>tune</span>
        <span className="tb-btn-label">Format</span>
      </button>
    </div>
  );
}
