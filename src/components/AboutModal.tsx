import { selfHosted } from '../p2p/config';
import { isTauri } from '../api';

interface Props {
  open: boolean;
  onClose: () => void;
}

export function AboutModal({ open, onClose }: Props) {
  if (!open) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 440 }}>

        {/* Logo mark */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 14, marginBottom: 24,
        }}>
          <div style={{
            width: 48, height: 48, borderRadius: 14,
            background: 'linear-gradient(135deg, var(--primary), var(--primary-container))',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            flexShrink: 0,
          }}>
            <span style={{ fontFamily: 'var(--font-headline)', fontSize: 22, fontWeight: 800, color: 'white' }}>P</span>
          </div>
          <div>
            <div style={{ fontFamily: 'var(--font-headline)', fontSize: 22, fontWeight: 800, color: 'var(--on-surface)', letterSpacing: '-0.5px' }}>Papyr</div>
            <div style={{ fontFamily: 'var(--font-label)', fontSize: 12, color: 'var(--secondary)', marginTop: 1 }}>Research Writing Tool</div>
          </div>
        </div>

        {/* Description */}
        <p style={{ fontFamily: 'var(--font-body)', fontSize: 14, color: 'var(--on-surface-variant)', lineHeight: 1.7, marginBottom: 20 }}>
          Papyr is a high-performance research and academic writing environment.
          It integrates PDF annotation, citation management, a knowledge graph, an AI assistant,
          and a full LaTeX editor — all in one unified workspace.
        </p>

        {/* Feature list */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 24 }}>
          {[
            ['library_books', 'PDF Viewer & Annotation'],
            ['edit_note', 'Notes & Knowledge Capture'],
            ['account_tree', 'Knowledge Graph'],
            ['functions', 'Integrated LaTeX Editor'],
            ['psychology', 'Local & Cloud AI Assistant'],
            ['format_quote', 'Citation Management (BibTeX)'],
          ].map(([icon, label]) => (
            <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="material-symbols-outlined" style={{ fontSize: 16, color: 'var(--tertiary)', fontVariationSettings: "'FILL' 1" }}>{icon}</span>
              <span style={{ fontFamily: 'var(--font-label)', fontSize: 13, color: 'var(--on-surface)' }}>{label}</span>
            </div>
          ))}
        </div>

        {/* Licence notice (#101). AGPL-3.0 section 13 asks that people using a
            self-hosted install over a network be offered its source; the
            relay in the Docker image serves these paths. The desktop
            app bundles no licence file, so it only names the licence.
            "Source code" opens /source/README.txt, which lists every
            archive there: Papyr's own source and, since the image carries
            the in-browser TeX engine (AGPL/GPL object code), that engine's
            source and Papyr's patch to it (#35). */}
        <div
          data-testid="license-notice"
          style={{ fontFamily: 'var(--font-label)', fontSize: 12, color: 'var(--on-surface-variant)', marginBottom: 20, lineHeight: 1.7 }}
        >
          {selfHosted && !isTauri ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
              <a href="/source/README.txt" target="_blank" rel="noreferrer" style={{ color: 'var(--primary)' }}>Source code</a>
              <a href="/LICENSE.txt" target="_blank" rel="noreferrer" style={{ color: 'var(--primary)' }}>License: AGPL-3.0</a>
              <a href="/THIRD_PARTY_LICENSES.txt" target="_blank" rel="noreferrer" style={{ color: 'var(--primary)' }}>Third-party licenses</a>
            </div>
          ) : (
            <span>Papyr is free software, licensed under the GNU AGPL-3.0.</span>
          )}
        </div>

        {/* Credit */}
        <div style={{
          borderTop: 'var(--ghost-border)', paddingTop: 16,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        }}>
          <div>
            <div style={{ fontFamily: 'var(--font-label)', fontSize: 11, color: 'var(--secondary)', marginBottom: 4 }}>Built by</div>
            <a
              href="https://jandexter.me"
              target="_blank"
              rel="noreferrer"
              style={{
                fontFamily: 'var(--font-headline)', fontSize: 15, fontWeight: 700,
                color: 'var(--primary)', textDecoration: 'none',
                display: 'flex', alignItems: 'center', gap: 5,
                transition: 'color 0.12s',
              }}
              onMouseEnter={e => (e.currentTarget.style.color = 'var(--tertiary)')}
              onMouseLeave={e => (e.currentTarget.style.color = 'var(--primary)')}
            >
              Jan Dexter
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>open_in_new</span>
            </a>
            <div style={{ fontFamily: 'var(--font-label)', fontSize: 11, color: 'var(--outline)', marginTop: 2 }}>
              jandexter.me
            </div>
          </div>

          <button className="btn btn-primary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
