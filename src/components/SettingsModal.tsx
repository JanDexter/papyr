import { useState } from 'react';
import { api, isTauri } from '../api';
import { useAppStore } from '../store/useAppStore';
import { useSecureLinkStore } from '../p2p/linkStore';
import { selfHosted } from '../p2p/config';

export function SettingsModal() {
  const {
    settingsOpen, setSettingsOpen,
    aiMode, setAiMode,
    localEndpoint, setLocalEndpoint,
    localModel, setLocalModel,
    cloudApiKey, setCloudApiKey,
    cloudProvider, setCloudProvider,
    collabServerUrl, setCollabServerUrl,
    collabDisplayName, setCollabDisplayName,
    collabWorkspaceId, collabStatus, collabError,
    googleUser, signIn, signOut, isSigningIn,
    useNativePdflatex, setUseNativePdflatex, isCompiling,
  } = useAppStore();

  const [localUrl, setLocalUrl] = useState(localEndpoint);
  const [modelInput, setModelInput] = useState(localModel);
  const [apiKey, setApiKey] = useState(cloudApiKey);
  const [exportStatus, setExportStatus] = useState<'idle' | 'working' | 'done' | 'error'>('idle');
  const [serverUrlInput, setServerUrlInput] = useState(collabServerUrl);
  const [nameInput, setNameInput] = useState(collabDisplayName);
  const relayUrl = useSecureLinkStore(s => s.relayUrl);
  const setRelayUrl = useSecureLinkStore(s => s.setRelayUrl);
  const [relayInput, setRelayInput] = useState(relayUrl);

  if (!settingsOpen) return null;


  const handleExport = async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    if (isTauri) {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const destPath = await save({
        defaultPath: `papyr-export-${stamp}.zip`,
        filters: [{ name: 'Zip Archive', extensions: ['zip'] }],
      });
      if (!destPath) return;
      setExportStatus('working');
      try {
        await api.exportWorkspace(destPath);
        setExportStatus('done');
      } catch (e) {
        console.error('Export failed:', e);
        setExportStatus('error');
      }
    } else {
      // In browser, exportWorkspace triggers a download
      setExportStatus('working');
      try {
        await api.exportWorkspace(`papyr-export-${stamp}.json`);
        setExportStatus('done');
      } catch (e) {
        console.error('Export failed:', e);
        setExportStatus('error');
      }
    }
  };

  return (
    <div className="modal-overlay" onClick={() => setSettingsOpen(false)}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="modal-title">Settings</div>

        {/* AI Engine */}
        <div className="modal-section">
          <div className="modal-section-label">AI Engine</div>

          <div className="toggle-group" style={{ marginBottom: 16 }}>
            <button className={`toggle-option ${aiMode === 'local' ? 'active' : ''}`} onClick={() => setAiMode('local')}>
              🔒 Local (Private)
            </button>
            <button className={`toggle-option ${aiMode === 'cloud' ? 'active' : ''}`} onClick={() => setAiMode('cloud')}>
              ☁ Cloud API
            </button>
          </div>

          {aiMode === 'local' && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 12, fontFamily: 'var(--font-label)', fontSize: 12, color: 'var(--tertiary)', fontWeight: 600 }}>
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>check_circle</span>
                Your data stays 100% on your machine
              </div>
              <div className="settings-field">
                <span className="settings-field-label">Local AI server</span>
                <input className="settings-input" aria-label="Local AI server" value={localUrl} onChange={e => setLocalUrl(e.target.value)} placeholder="http://localhost:11434" />
              </div>
              <div className="settings-field">
                <span className="settings-field-label">Model</span>
                <input className="settings-input" aria-label="Local AI model" value={modelInput} onChange={e => setModelInput(e.target.value)} placeholder="llama3.2" />
              </div>
              <div style={{ fontFamily: 'var(--font-body)', fontSize: 12, color: 'var(--secondary)', marginTop: 8, lineHeight: 1.6 }}>
                Compatible with{' '}
                <a href="https://ollama.ai" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)', fontWeight: 600 }}>Ollama</a>,{' '}
                <a href="https://lmstudio.ai" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)', fontWeight: 600 }}>LM Studio</a>, and
                llama.cpp's <code>llama-server</code>, through their OpenAI-compatible API
                (<code>/v1/chat/completions</code>). Ollama needs the model name; llama.cpp ignores it.
                Recommended models: Qwen2, Gemma3, Mistral.
              </div>
            </>
          )}

          {aiMode === 'cloud' && (
            <>
              <div className="cloud-warning-banner">
                ⚠ Caution: Cloud APIs process your document text on external servers. Avoid using this mode for sensitive, unpublished, or proprietary research data. Processing large PDFs will consume API tokens rapidly and may result in unexpected costs.
              </div>
              <div className="settings-field" style={{ marginTop: 12 }}>
                <span className="settings-field-label">Provider</span>
                <div className="toggle-group" style={{ flex: 1 }}>
                  {(['nova', 'openai', 'anthropic', 'google'] as const).map(p => (
                    <button key={p} className={`toggle-option ${cloudProvider === p ? 'active' : ''}`} onClick={() => setCloudProvider(p)} style={{ fontSize: 11 }}>
                      {p === 'nova' ? 'Nova' : p === 'openai' ? 'OpenAI' : p === 'anthropic' ? 'Anthropic' : 'Google'}
                    </button>
                  ))}
                </div>
              </div>
              {cloudProvider === 'nova' ? (
                <div style={{ fontFamily: 'var(--font-body)', fontSize: 12, color: 'var(--secondary)', marginTop: 8, lineHeight: 1.6 }}>
                  {selfHosted
                    ? 'Amazon Nova runs through a hosted Papyr sync server, which is not enabled in self-hosted Open Core builds. Use Local (Private) AI, or enter an OpenAI/Anthropic/Google API key in the desktop app.'
                    : `Amazon Nova runs through your sync server, using the AWS credentials held there — no API key to enter here. ${collabWorkspaceId
                      ? 'You are signed in, so Nova calls will be accepted.'
                      : 'Sign in below first, or Nova calls will be rejected.'}`}
                </div>
              ) : (
                <>
                  <div className="settings-field">
                    <span className="settings-field-label">API Key</span>
                    <input className="settings-input" type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={cloudProvider === 'openai' ? 'sk-…' : cloudProvider === 'anthropic' ? 'sk-ant-…' : 'AIza…'} />
                  </div>
                  {!isTauri && selfHosted && (
                    <div style={{ fontFamily: 'var(--font-body)', fontSize: 12, color: 'var(--secondary)', marginTop: 6, lineHeight: 1.6 }}>
                      Direct cloud API keys run natively in the desktop app. In self-hosted web builds, use <strong>Local (Private)</strong> AI (Ollama, LM Studio, or llama-server).
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>

        {/* Secure links (#92): no account, so this is the only sharing a
            self-hosted build has. */}
        <div className="modal-section">
          <div className="modal-section-label">Secure links</div>
          <div className="settings-field">
            <span className="settings-field-label">Relay</span>
            <input
              className="settings-input"
              value={relayInput}
              onChange={e => setRelayInput(e.target.value)}
              onBlur={() => setRelayUrl(relayInput)}
              placeholder="wss://relay.example.org"
              aria-label="Relay address"
            />
          </div>
          {!googleUser && (
            <div className="settings-field">
              <span className="settings-field-label">Your name, shown on your cursor</span>
              <input
                className="settings-input"
                value={nameInput}
                onChange={e => setNameInput(e.target.value)}
                onBlur={() => setCollabDisplayName(nameInput)}
                placeholder="e.g. Jan"
              />
            </div>
          )}
          <div style={{ fontFamily: 'var(--font-body)', fontSize: 12, color: 'var(--secondary)', marginTop: 4, lineHeight: 1.6 }}>
            New secure links use this relay. It relays and stores documents encrypted end to end,
            and never has the key. Links you already made keep the relay they were made with.
            Run your own relay with Docker or from <code>papyr-relay/</code> in the repository.
          </div>
        </div>

        {/* Collaboration */}
        {!selfHosted && (
        <div className="modal-section">
          <div className="modal-section-label">Collaboration</div>

          {googleUser ? (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <span
                  style={{
                    width: 8, height: 8, borderRadius: '50%',
                    background: collabStatus === 'connected' ? 'var(--tertiary)' : collabStatus === 'connecting' ? 'var(--secondary)' : 'var(--error, #b3261e)',
                  }}
                />
                <span style={{ fontFamily: 'var(--font-label)', fontSize: 13, fontWeight: 600 }}>
                  {collabStatus === 'connected' ? 'Connected' : collabStatus === 'connecting' ? 'Connecting…' : collabStatus === 'error' ? 'Reconnecting…' : 'Not connected'}
                </span>
              </div>
              <div className="settings-field">
                <span className="settings-field-label">Signed in as</span>
                <input className="settings-input" readOnly value={googleUser.email} />
              </div>
              <div style={{ fontFamily: 'var(--font-body)', fontSize: 12, color: 'var(--secondary)', marginTop: 4, marginBottom: 12, lineHeight: 1.6 }}>
                Your library syncs privately to your account across your devices. To let someone
                else into a document, open it and use <strong>Share</strong> — access is granted
                per person and can be changed or revoked at any time.
              </div>
              <div className="settings-field">
                <span className="settings-field-label">Display name in documents</span>
                <input
                  className="settings-input"
                  value={nameInput}
                  onChange={e => setNameInput(e.target.value)}
                  onBlur={() => setCollabDisplayName(nameInput)}
                  placeholder={googleUser.name || 'e.g. Jan'}
                />
              </div>
              <button className="btn btn-ghost" onClick={signOut}>Sign out</button>
            </div>
          ) : (
            <div>
              <div className="settings-field">
                <span className="settings-field-label">Sync server</span>
                <input
                  className="settings-input"
                  value={serverUrlInput}
                  onChange={e => setServerUrlInput(e.target.value)}
                  onBlur={() => setCollabServerUrl(serverUrlInput)}
                  placeholder="http://localhost:8787"
                />
              </div>
              <button className="btn btn-primary" onClick={signIn} disabled={isSigningIn}>
                {isSigningIn ? 'Signing in…' : 'Sign in with Google'}
              </button>
              {collabError && <div style={{ fontSize: 12, color: 'var(--error, #b3261e)', marginTop: 8 }}>{collabError}</div>}
              <div style={{ fontFamily: 'var(--font-body)', fontSize: 12, color: 'var(--secondary)', marginTop: 10, lineHeight: 1.6 }}>
                Sign in to sync your library and to share documents with other people.
                Real-time account sync needs a hosted/enterprise sync server.
              </div>
            </div>
          )}
        </div>
        )}

        <div className="modal-section">
          <div className="modal-section-label">Compiler</div>
          {isTauri && (
            <div className="toggle-group" role="group" aria-label="Compiler preference" style={{ marginBottom: 12 }}>
              <button type="button" className={`toggle-option ${useNativePdflatex ? 'active' : ''}`}
                aria-pressed={useNativePdflatex} disabled={isCompiling} onClick={() => setUseNativePdflatex(true)}>
                Automatic
              </button>
              <button type="button" className={`toggle-option ${useNativePdflatex ? '' : 'active'}`}
                aria-pressed={!useNativePdflatex} disabled={isCompiling} onClick={() => setUseNativePdflatex(false)}>
                Bundled
              </button>
            </div>
          )}
          <div style={{ fontFamily: 'var(--font-body)', fontSize: 13, color: 'var(--on-surface-variant)', lineHeight: 1.7 }}>
            {isTauri
              ? 'Bundled pdfLaTeX and BibTeX work offline with common TeX Live packages. '
                + 'Automatic uses your installed pdfLaTeX if available, for additional packages, Biber and SyncTeX.'
              : 'The web app compiles in this browser, with a TeX engine this server provides '
                + '(pdfLaTeX and BibTeX, a fixed subset of TeX Live). The first compile downloads '
                + 'the engine; after that it works offline. Additional packages and Biber '
                + 'are available on desktop with an installed TeX distribution.'}
          </div>
        </div>

        {/* Privacy */}
        <div className="modal-section">
          <div className="modal-section-label">Privacy & Data</div>
          <div style={{ fontFamily: 'var(--font-body)', fontSize: 13, color: 'var(--on-surface-variant)', lineHeight: 1.7 }}>
            {/* The web build has no SQLite; it uses this browser's storage (#101). */}
            {isTauri
              ? 'Papyr stores all documents and annotations locally in a SQLite database on your machine.'
              : "Papyr stores your documents and annotations in this browser's storage on this device."}
            {' '}No data is sent anywhere unless you explicitly enable Cloud AI mode or share a project.
          </div>
          <div style={{ marginTop: 10 }}>
            <a
              href="https://github.com/JanDexter/papyr#local-ai"
              target="_blank"
              rel="noreferrer"
              style={{ color: 'var(--accent)', fontFamily: 'var(--font-label)', fontSize: 13, fontWeight: 600 }}
            >
              📖 How to set up Local AI (Ollama / LM Studio / llama.cpp) →
            </a>
          </div>
          <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', gap: 12 }}>
            <button className="btn btn-ghost" onClick={handleExport} disabled={exportStatus === 'working'}>
              {/* Desktop writes a .zip; the web build downloads JSON (#101). */}
              {exportStatus === 'working' ? 'Exporting…' : isTauri ? 'Export Workspace (.zip)' : 'Export Workspace (.json)'}
            </button>
            {exportStatus === 'done' && <span style={{ fontSize: 12, color: 'var(--tertiary)' }}>Saved</span>}
            {exportStatus === 'error' && <span style={{ fontSize: 12, color: 'var(--error, #b3261e)' }}>Export failed — see console</span>}
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-ghost" onClick={() => setSettingsOpen(false)}>Cancel</button>
          <button className="btn btn-primary" onClick={() => { setLocalEndpoint(localUrl); setLocalModel(modelInput); setCloudApiKey(apiKey); setSettingsOpen(false); }}>Save Settings</button>
        </div>
      </div>
    </div>
  );
}
