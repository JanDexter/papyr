import {
  DOCUMENT_CLASSES, PAPER_OPTIONS, FONT_SIZE_OPTIONS, COLUMN_OPTIONS,
  parseDocumentClass, setDocumentClass, setDocumentClassOption, getDocumentClassOption,
  getField, setField, getLineSpacing, setLineSpacing, getMargin, setMargin,
  type LineSpacing,
} from '../../editor/preamble';

export interface DocumentSettingsPanelProps {
  /** Current document source. Passed in rather than read from the editor so
   * the panel re-renders whenever the document changes — including changes
   * arriving from a collaborator. */
  source: string;
  /** Applies a pure source rewrite as a minimal editor transaction. */
  onEdit: (fn: (src: string) => string) => void;
  onClose: () => void;
}

const MARGIN_PRESETS = ['0.75in', '1in', '1.25in', '1.5in', '2cm', '2.5cm', '3cm'];

const SPACING_OPTIONS: { value: LineSpacing; label: string }[] = [
  { value: 'single', label: 'Single' },
  { value: 'onehalf', label: '1.5 lines' },
  { value: 'double', label: 'Double' },
];

const PAPER_LABELS: Record<string, string> = {
  letterpaper: 'US Letter',
  legalpaper: 'US Legal',
  executivepaper: 'Executive',
  a4paper: 'A4',
  a5paper: 'A5',
  b5paper: 'B5',
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="docset-field">
      <span className="docset-label">{label}</span>
      {children}
    </label>
  );
}

/**
 * Paper-formatting controls, written straight into the LaTeX preamble.
 *
 * Every control is a read-modify-write over the document source using the
 * pure helpers in editor/preamble.ts, so nothing here holds its own copy of
 * the settings — the document is the single source of truth, and a change
 * made by a collaborator shows up here immediately.
 */
export function DocumentSettingsPanel({ source, onEdit, onClose }: DocumentSettingsPanelProps) {
  const cls = parseDocumentClass(source);
  const paper = getDocumentClassOption(source, PAPER_OPTIONS) ?? 'letterpaper';
  const fontSize = getDocumentClassOption(source, FONT_SIZE_OPTIONS) ?? '10pt';
  const columns = getDocumentClassOption(source, COLUMN_OPTIONS) ?? 'onecolumn';
  const margin = getMargin(source);
  const spacing = getLineSpacing(source);

  return (
    <aside className="docset-panel" aria-label="Document settings">
      <header className="docset-header">
        <span className="docset-title">Document settings</span>
        <button className="icon-action" onClick={onClose} title="Close settings" aria-label="Close settings">
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>close</span>
        </button>
      </header>

      <div className="docset-body">
        {!cls && (
          <p className="docset-warning">
            No <code>\documentclass</code> found — add one before changing the layout.
          </p>
        )}

        <section className="docset-section">
          <h4 className="docset-section-title">Format</h4>

          <Field label="Document class">
            <select
              value={cls?.name ?? 'article'}
              disabled={!cls}
              onChange={e => onEdit(src => setDocumentClass(src, e.target.value))}
            >
              {DOCUMENT_CLASSES.map(c => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
              {/* A class we don't have a label for still has to show. */}
              {cls && !DOCUMENT_CLASSES.some(c => c.value === cls.name) && (
                <option value={cls.name}>{cls.name}</option>
              )}
            </select>
          </Field>

          <Field label="Paper size">
            <select
              value={paper}
              disabled={!cls}
              onChange={e => onEdit(src => setDocumentClassOption(src, e.target.value, PAPER_OPTIONS))}
            >
              {PAPER_OPTIONS.map(p => (
                <option key={p} value={p}>{PAPER_LABELS[p] ?? p}</option>
              ))}
            </select>
          </Field>

          <Field label="Base font size">
            <select
              value={fontSize}
              disabled={!cls}
              onChange={e => onEdit(src => setDocumentClassOption(src, e.target.value, FONT_SIZE_OPTIONS))}
            >
              {FONT_SIZE_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </Field>

          <Field label="Columns">
            <select
              value={columns}
              disabled={!cls}
              onChange={e => onEdit(src => setDocumentClassOption(src, e.target.value, COLUMN_OPTIONS))}
            >
              <option value="onecolumn">One column</option>
              <option value="twocolumn">Two columns</option>
            </select>
          </Field>
        </section>

        <section className="docset-section">
          <h4 className="docset-section-title">Layout</h4>

          <Field label="Margins">
            <select
              value={margin ?? ''}
              onChange={e => onEdit(src => setMargin(src, e.target.value))}
            >
              {margin === null && <option value="">Class default</option>}
              {MARGIN_PRESETS.map(m => <option key={m} value={m}>{m}</option>)}
              {margin && !MARGIN_PRESETS.includes(margin) && (
                <option value={margin}>{margin}</option>
              )}
            </select>
          </Field>

          <Field label="Line spacing">
            <select
              value={spacing}
              onChange={e => onEdit(src => setLineSpacing(src, e.target.value as LineSpacing))}
            >
              {SPACING_OPTIONS.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </Field>
        </section>

        <section className="docset-section">
          <h4 className="docset-section-title">Title block</h4>

          <Field label="Title">
            <input
              type="text"
              value={getField(source, 'title') ?? ''}
              placeholder="Untitled"
              onChange={e => onEdit(src => setField(src, 'title', e.target.value))}
            />
          </Field>

          <Field label="Author">
            <input
              type="text"
              value={getField(source, 'author') ?? ''}
              placeholder="Author name"
              onChange={e => onEdit(src => setField(src, 'author', e.target.value))}
            />
          </Field>

          <Field label="Date">
            <input
              type="text"
              value={getField(source, 'date') ?? ''}
              placeholder="\today"
              onChange={e => onEdit(src => setField(src, 'date', e.target.value))}
            />
          </Field>
        </section>
      </div>
    </aside>
  );
}
