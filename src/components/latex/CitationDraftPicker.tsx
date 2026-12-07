import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CitationDraftLocation } from './citationDrafts';

export function CitationDraftPicker({ load, onChoose, onDismiss }: {
  load: () => Promise<CitationDraftLocation[]>;
  onChoose: (location: CitationDraftLocation) => void;
  onDismiss: () => void;
}) {
  const [locations, setLocations] = useState<CitationDraftLocation[] | null>(null);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const actions = useRef({ load, onChoose });
  actions.current = { load, onChoose };
  const title = useId();

  useEffect(() => {
    let cancelled = false;
    void actions.current.load().then(result => {
      if (cancelled) return;
      if (result.length === 1) actions.current.onChoose(result[0]);
      else setLocations(result);
    }).catch(() => {
      if (cancelled) return;
      setFailed(true);
      setLocations([]);
    });
    return () => { cancelled = true; };
  }, []);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog className="citation-draft-picker" ref={dialog} aria-labelledby={title} onCancel={event => {
      event.preventDefault();
      onDismiss();
    }}>
      <h2 id={title}>Citations in your drafts</h2>
      {locations === null && <p role="status">Finding citations…</p>}
      {locations?.length === 0 && <p>{failed ? 'Couldn’t read the draft. Try again.' : 'No draft cites this passage yet.'}</p>}
      {locations && locations.length > 0 && (
        <ul>
          {locations.map(location => (
            <li key={JSON.stringify([location.projectId, location.file, location.from])}>
              <button type="button" className="citation-draft-result" onClick={() => onChoose(location)}>
                <strong>{location.projectName} · {location.file}:{location.line}</strong>
                <span>{location.excerpt}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="btn btn-ghost" onClick={onDismiss}>Close</button>
    </dialog>
  );
}
