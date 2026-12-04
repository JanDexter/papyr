/**
 * What the preview pane shows when there is no compiled PDF.
 *
 * It replaces a renderer that reproduced the title block and a few headings
 * out of the source with regular expressions, paired with a "compile" that
 * reported success after 1.2 seconds if the document merely contained
 * `\documentclass` and `\begin{document}`. Together those produced a green
 * tick, a page-shaped box, and an enabled download button for a document
 * that had never been near a TeX engine.
 *
 * Nothing here is derived from the document. It states what is true — that
 * no compilation has produced output yet — and offers the action that would.
 */

export interface PreviewPlaceholderProps {
  /** True while a compilation is running. */
  compiling: boolean;
  /**
   * Set when a compilation has run and produced no PDF, so the pane can
   * explain the absence rather than looking as though nothing happened.
   */
  failed: boolean;
  /** Whether a compile can be started right now. */
  canCompile: boolean;
  /**
   * The in-browser engine's state, when it is the backend in use (#35).
   *
   * `loading` while it starts (the first start downloads the engine and the
   * LaTeX format) and `error` when it could not, for instance because this
   * server does not provide the TeX files. In both the compile action
   * cannot succeed right now, so none is offered; the pane says why
   * instead of presenting a button that fails.
   */
  engine?:
    | { state: 'loading'; progress: string | null }
    | { state: 'error'; message: string | null };
  onCompile: () => void;
  /** Opens the log panel. Offered only when there is something to read. */
  onShowLog?: () => void;
}

export function PreviewPlaceholder({
  compiling, failed, canCompile, onCompile, onShowLog, engine,
}: PreviewPlaceholderProps) {
  if (engine?.state === 'error') {
    return (
      <Frame icon="error" tone="error">
        <h3>The compiler is not available</h3>
        <p>{engine.message || 'The in-browser TeX engine could not be started.'}</p>
        <p>The desktop app compiles with the TeX installation on your machine.</p>
      </Frame>
    );
  }

  if (engine?.state === 'loading') {
    return (
      <Frame icon="progress_activity" spin>
        <h3>Starting the compiler…</h3>
        <p>{engine.progress || 'The first start downloads the TeX engine, which can take a moment.'}</p>
      </Frame>
    );
  }

  if (compiling) {
    return (
      <Frame icon="progress_activity" spin>
        <h3>Compiling…</h3>
      </Frame>
    );
  }

  if (failed) {
    return (
      <Frame icon="error" tone="error">
        <h3>No PDF produced</h3>
        <p>The last compilation did not produce output. The log lists what the engine objected to.</p>
        <div className="preview-placeholder-actions">
          {onShowLog && (
            <button className="btn-compile" onClick={onShowLog}>
              <span className="material-symbols-outlined" style={{ fontSize: 15 }}>analytics</span>
              Open the log
            </button>
          )}
          <button
            className="preview-placeholder-secondary"
            onClick={onCompile}
            disabled={!canCompile}
          >
            Try again
          </button>
        </div>
      </Frame>
    );
  }

  return (
    <Frame icon="description">
      <h3>Not compiled yet</h3>
      <p>Compile to see the typeset PDF.</p>
      <div className="preview-placeholder-actions">
        <button className="btn-compile" onClick={onCompile} disabled={!canCompile}>
          <span
            className="material-symbols-outlined"
            style={{ fontSize: 15, fontVariationSettings: "'FILL' 1" }}
          >
            play_arrow
          </span>
          Compile
        </button>
      </div>
    </Frame>
  );
}

function Frame({ icon, spin, tone, children }: {
  icon: string;
  spin?: boolean;
  tone?: 'error';
  children: React.ReactNode;
}) {
  return (
    <div className={`preview-placeholder ${tone === 'error' ? 'error' : ''}`}>
      <span
        className="material-symbols-outlined preview-placeholder-icon"
        style={spin ? { animation: 'spin 1s linear infinite' } : undefined}
      >
        {icon}
      </span>
      {children}
    </div>
  );
}
