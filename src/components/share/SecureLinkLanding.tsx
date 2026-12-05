import { useEffect, useState } from 'react';
import { parseLink, secureLinksUnsupportedReason, type SecureLink } from '../../p2p/capability';
import { joinSecureLink } from '../../p2p/join';
import type { TexProject } from '../../store/useAppStore';

export interface SecureLinkLandingProps {
  /** The link's fragment, captured before it was cleared from the address bar. */
  fragment: string;
  onOpen: (project: TexProject) => void;
}

/**
 * Landing page for an `/s#…` secure link (#92).
 *
 * Nothing is fetched or created until the user clicks Open. The page says
 * what the link grants and which relay it uses first.
 */
export function SecureLinkLanding({ fragment, onOpen }: SecureLinkLandingProps) {
  const [link, setLink] = useState<SecureLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    (async () => {
      const unsupported = await secureLinksUnsupportedReason();
      if (unsupported) {
        setError(unsupported);
        return;
      }
      try {
        setLink(await parseLink(fragment));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
  }, [fragment]);

  const open = async () => {
    setOpening(true);
    setError(null);
    try {
      const { project } = await joinSecureLink(fragment);
      onOpen(project);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setOpening(false);
    }
  };

  let relayHost = '';
  try {
    relayHost = link ? new URL(link.relayUrl).host : '';
  } catch { /* shown as-is below */ }

  return (
    <div className="share-landing">
      <div className="share-landing-card">
        <span className="topnav-logo">
          <img src="/papyr_icon.svg" alt="" className="topnav-logo-icon" width={28} height={28} />
          Papyr
        </span>
        {error ? (
          <>
            <span className="material-symbols-outlined share-landing-icon error">link_off</span>
            <h1 className="share-landing-title">This link can't be opened</h1>
            <p className="share-landing-text">{error}</p>
            <a className="share-btn" href="/">Go to Papyr</a>
          </>
        ) : !link ? (
          <div className="spinner" />
        ) : (
          <>
            <span className="material-symbols-outlined share-landing-icon">lock</span>
            <h1 className="share-landing-title">
              {link.capability.kind === 'invite' ? 'You have been invited to a document'
                : link.capability.kind === 'edit' ? 'You have been invited to edit a document'
                  : 'You have been invited to view a document'}
            </h1>
            {link.capability.kind === 'invite' ? (
              // A personal invite (#107). The role is in the owner's list,
              // which this page cannot read before the invite is used.
              <p className="share-landing-text">
                It is end-to-end encrypted, and this invite is for one person: opening it gives this
                device its own key and uses the invite up. Only open it if it was sent to you. The
                owner decides whether you can edit or only view, and can remove you later. The relay
                {relayHost ? <> at <strong>{relayHost}</strong></> : ''} only passes on data it cannot read.
                A copy is kept on this device so you can compile it.
              </p>
            ) : (
              <p className="share-landing-text">
                It is end-to-end encrypted. The key is in this link, and the relay
                {relayHost ? <> at <strong>{relayHost}</strong></> : ''} only passes on data it cannot read.
                A copy is kept on this device so you can compile it. This is an older kind of link:
                anyone who has it has the same access.
              </p>
            )}
            <button className="share-btn primary" onClick={open} disabled={opening}>
              {opening ? 'Opening…' : 'Open document'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
