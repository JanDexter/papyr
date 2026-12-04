import React from 'react';

interface Props {
  children: React.ReactNode;
  /** Injected by tests; defaults to reloading the page. */
  onReload?: () => void;
}

interface State {
  error: Error | null;
}

/**
 * The app's last line of defence against a render error (#101).
 *
 * There was no error boundary anywhere, so one bad value reaching a
 * component (a peer's awareness `name` that was a number, for instance)
 * unmounted the whole tree and left a blank page with no explanation. This
 * says plainly that something broke and offers the only honest remedy, a
 * reload. Saved work lives in storage, not in React state, so a reload
 * loses nothing that was already saved.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[papyr] render error:', error, info.componentStack);
  }

  private reload = () => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          maxWidth: 520, margin: '15vh auto', padding: 24,
          fontFamily: 'var(--font-body, sans-serif)', color: 'var(--on-surface, #1b1b1b)',
        }}
      >
        <h1 style={{ fontSize: 20, marginBottom: 12 }}>Something went wrong</h1>
        <p style={{ fontSize: 14, lineHeight: 1.6, marginBottom: 8 }}>
          Papyr hit an error it could not recover from, and this page stopped working.
          Anything that was already saved is still stored on this device. Changes made in
          the last moment before the error may not have been saved.
        </p>
        <p style={{ fontSize: 12, lineHeight: 1.6, marginBottom: 16, color: 'var(--secondary, #555)' }}>
          Error: {String(error.message || error).slice(0, 300)}
        </p>
        <button className="btn btn-primary" onClick={this.reload}>Reload Papyr</button>
      </div>
    );
  }
}
