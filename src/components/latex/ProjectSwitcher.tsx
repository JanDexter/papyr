import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { ROLE_LABELS, type Project } from '../../api/projects';

export interface ProjectSwitcherProps {
  /** Name shown when the open document is local-only. */
  localName: string;
  beforeSwitch?: () => Promise<void>;
}

/**
 * Picks between the documents on the server — the ones you own and the ones
 * shared with you — and the local-only document.
 *
 * A document stays local until it is shared; publishing is what gives it a
 * server id. So "This device" is not a lesser state, it is simply a document
 * nobody else has been let into yet.
 */
export function ProjectSwitcher({ localName, beforeSwitch }: ProjectSwitcherProps) {
  const {
    projects, projectsLoading, projectsError, loadProjects,
    openProject, renameServerProject, removeServerProject,
    activeSharedProjectId, openSharedProject, collabToken,
    texProjects, activeTexProject, setActiveTexProject,
    createTexProject, renameTexProject, deleteTexProject,
  } = useAppStore();

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renamingLocalId, setRenamingLocalId] = useState<string | null>(null);
  const [creatingLocal, setCreatingLocal] = useState(false);
  const [newLocalName, setNewLocalName] = useState('');
  const [draftName, setDraftName] = useState('');
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => { loadProjects(); }, [loadProjects, collabToken]);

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

  const active = projects.find(p => p.id === activeSharedProjectId) ?? null;
  const mine = projects.filter(p => p.role === 'owner');
  const shared = projects.filter(p => p.role !== 'owner');

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const switchProject = (openNext: () => void | Promise<void>) => {
    if (busy) return;
    void run(async () => {
      await beforeSwitch?.();
      await openNext();
      setOpen(false);
    });
  };

  const commitRename = async (id: string) => {
    const name = draftName.trim();
    setRenaming(null);
    if (!name) return;
    await run(() => renameServerProject(id, name));
  };

  const handleDelete = (p: Project) => {
    // Deleting takes the document away from everyone it was shared with, so
    // it is worth one confirmation.
    const ok = window.confirm(
      `Delete "${p.name}"? Everyone it has been shared with will lose access. This cannot be undone.`,
    );
    if (ok) run(() => removeServerProject(p.id));
  };

  const commitLocalRename = async (id: string) => {
    const name = draftName.trim();
    setRenamingLocalId(null);
    if (!name) return;
    await run(async () => { await renameTexProject(id, name); });
  };

  const commitNewLocal = async () => {
    const name = newLocalName.trim();
    setCreatingLocal(false);
    setNewLocalName('');
    if (!name) return;
    switchProject(async () => {
      const created = await createTexProject(name);
      openSharedProject(null, null);
      setActiveTexProject(created);
    });
  };

  const handleDeleteLocal = (id: string, name: string) => {
    const ok = window.confirm(`Delete local project "${name}" and all its files? This cannot be undone.`);
    if (ok) void run(() => deleteTexProject(id));
  };

  const row = (p: Project) => (
    <div key={p.id} className={`ps-item ${p.id === activeSharedProjectId ? 'active' : ''}`}>
      {renaming === p.id ? (
        <input
          className="ps-rename"
          autoFocus
          value={draftName}
          onChange={e => setDraftName(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') commitRename(p.id);
            if (e.key === 'Escape') setRenaming(null);
          }}
          onBlur={() => commitRename(p.id)}
        />
      ) : (
        <>
          <button className="ps-item-open" onClick={() => switchProject(() => openProject(p.id))} title={p.name}>
            <span className="material-symbols-outlined" style={{ fontSize: 15 }}>description</span>
            <span className="ps-item-name">{p.name}</span>
            {p.role !== 'owner' && <span className="ps-role">{ROLE_LABELS[p.role]}</span>}
          </button>
          {p.role === 'owner' && (
            <span className="ps-item-actions">
              <button
                className="icon-action ps-mini"
                title="Rename"
                aria-label={`Rename ${p.name}`}
                onClick={() => { setRenaming(p.id); setDraftName(p.name); }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>edit</span>
              </button>
              <button
                className="icon-action ps-mini"
                title="Delete"
                aria-label={`Delete ${p.name}`}
                onClick={() => handleDelete(p)}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>delete</span>
              </button>
            </span>
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="ps-wrap" ref={ref}>
      <button
        className="ps-trigger"
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={active ? active.name : localName}
      >
        <span className="ps-trigger-name">{active ? active.name : localName}</span>
        {!active && <span className="ps-local-tag">This device</span>}
        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>arrow_drop_down</span>
      </button>

      {open && (
        <div className="ps-menu" role="menu">
          <div className="ps-section-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>This device</span>
            <button
              type="button"
              className="icon-action ps-mini"
              title="New local project"
              aria-label="New local project"
              onClick={() => { setCreatingLocal(true); setNewLocalName(''); }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>add</span>
            </button>
          </div>
          {creatingLocal && (
            <div className="ps-item">
              <input
                className="ps-rename"
                autoFocus
                placeholder="Thesis Chapter…"
                value={newLocalName}
                onChange={e => setNewLocalName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') void commitNewLocal();
                  if (e.key === 'Escape') { setCreatingLocal(false); setNewLocalName(''); }
                }}
                onBlur={() => { if (!newLocalName.trim()) setCreatingLocal(false); }}
              />
            </div>
          )}
          {texProjects.length === 0 ? (
            <div className={`ps-item ${!activeSharedProjectId ? 'active' : ''}`}>
              <button
                className="ps-item-open"
                onClick={() => switchProject(() => openSharedProject(null, null))}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>draft</span>
                <span className="ps-item-name">{localName}</span>
              </button>
            </div>
          ) : (
            texProjects.map(lp => (
              <div key={lp.id} className={`ps-item ${!activeSharedProjectId && activeTexProject?.id === lp.id ? 'active' : ''}`}>
                {renamingLocalId === lp.id ? (
                  <input
                    className="ps-rename"
                    autoFocus
                    value={draftName}
                    onChange={e => setDraftName(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void commitLocalRename(lp.id);
                      if (e.key === 'Escape') setRenamingLocalId(null);
                    }}
                    onBlur={() => void commitLocalRename(lp.id)}
                  />
                ) : (
                  <>
                    <button
                      className="ps-item-open"
                      onClick={() => switchProject(() => {
                        openSharedProject(null, null);
                        setActiveTexProject(lp);
                      })}
                      title={lp.name}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: 15 }}>draft</span>
                      <span className="ps-item-name">{lp.name}</span>
                    </button>
                    <span className="ps-item-actions">
                      <button
                        className="icon-action ps-mini"
                        title="Rename"
                        aria-label={`Rename ${lp.name}`}
                        onClick={() => { setRenamingLocalId(lp.id); setDraftName(lp.name); }}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: 14 }}>edit</span>
                      </button>
                      {texProjects.length > 1 && (
                        <button
                          className="icon-action ps-mini"
                          title="Delete"
                          aria-label={`Delete ${lp.name}`}
                          onClick={() => handleDeleteLocal(lp.id, lp.name)}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>delete</span>
                        </button>
                      )}
                    </span>
                  </>
                )}
              </div>
            ))
          )}

          {!collabToken ? (
            <div className="ps-empty">Sign in to see documents shared with you.</div>
          ) : projectsLoading ? (
            <div className="ps-empty">Loading…</div>
          ) : (
            <>
              <div className="ps-section-title">My documents</div>
              {mine.length === 0
                ? <div className="ps-empty">Nothing published yet. Use Share to publish this one.</div>
                : mine.map(row)}

              <div className="ps-section-title">Shared with me</div>
              {shared.length === 0
                ? <div className="ps-empty">Nothing shared with you yet.</div>
                : shared.map(row)}
            </>
          )}

          {(error || projectsError) && (
            <div className="ps-error" role="alert">{error ?? projectsError}</div>
          )}
          {busy && <div className="ps-empty">Working…</div>}

          <div className="ps-menu-footer">
            <button className="ps-refresh" onClick={() => loadProjects()} disabled={projectsLoading}>
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>refresh</span>
              Refresh
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
