import { useCallback } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { getCompilationService } from '../../compiler/CompilationService';

/**
 * EngineStatusIndicator — displays the current state of the in-browser TeX
 * engine in the toolbar area (#35).
 *
 * States:
 * - loading: spinner + what the engine is doing (checking the server's TeX
 *   files, downloading the engine or format, starting it)
 * - ready: nothing shown (compile button handles this)
 * - compiling: spinner + the pass running ("Running pdfLaTeX (pass 2)...")
 * - error: error message + retry button (or persistent reload message)
 * - package resolution: "Fetching package: {name}..."
 */
export function EngineStatusIndicator() {
  const engineState = useAppStore(s => s.engineState);
  const engineError = useAppStore(s => s.engineError);
  const engineProgress = useAppStore(s => s.engineProgress);
  const resolvingPackage = useAppStore(s => s.resolvingPackage);

  const handleRetry = useCallback(async () => {
    try {
      await getCompilationService().initialize();
    } catch {
      // Error state is set by the service itself via the store
    }
  }, []);

  // Package resolution indicator (shown alongside other states when active)
  const packageIndicator = resolvingPackage ? (
    <span className="engine-status engine-status--resolving">
      <span
        className="material-symbols-outlined engine-status__icon engine-status__icon--spin"
        style={{ fontSize: 13 }}
      >
        downloading
      </span>
      <span className="engine-status__text">
        Fetching package: {resolvingPackage}
      </span>
    </span>
  ) : null;

  if (engineState === 'loading') {
    return (
      <span className="engine-status engine-status--loading">
        <span
          className="material-symbols-outlined engine-status__icon engine-status__icon--spin"
          style={{ fontSize: 14 }}
        >
          progress_activity
        </span>
        <span className="engine-status__text">{engineProgress || 'Loading compiler engine…'}</span>
        {packageIndicator}
      </span>
    );
  }

  if (engineState === 'error') {
    const isPersistentError = engineError?.includes('after maximum retries')
      || engineError?.includes('failed after');

    return (
      <span className="engine-status engine-status--error">
        <span
          className="material-symbols-outlined engine-status__icon"
          style={{ fontSize: 14, color: 'var(--error, #b3261e)' }}
        >
          error
        </span>
        <span className="engine-status__text engine-status__text--error">
          {engineError || 'Engine failed to load'}
        </span>
        {isPersistentError ? (
          <button
            className="engine-status__action"
            onClick={() => window.location.reload()}
            title="Reload the page to retry"
          >
            Reload page
          </button>
        ) : (
          <button
            className="engine-status__action"
            onClick={handleRetry}
            title="Retry loading the compiler engine"
          >
            Retry
          </button>
        )}
      </span>
    );
  }

  if (engineState === 'compiling') {
    return (
      <span className="engine-status engine-status--compiling">
        <span
          className="material-symbols-outlined engine-status__icon engine-status__icon--spin"
          style={{ fontSize: 14 }}
        >
          sync
        </span>
        <span className="engine-status__text">{engineProgress || 'Compiling…'}</span>
        {packageIndicator}
      </span>
    );
  }

  // Ready or unloaded — only show package indicator if active
  return packageIndicator ? (
    <span className="engine-status">{packageIndicator}</span>
  ) : null;
}
