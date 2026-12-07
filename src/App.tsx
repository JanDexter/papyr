import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useAppStore } from './store/useAppStore';
import { LeftSidebar } from './components/LeftSidebar';
import { FocusSidebar } from './components/FocusSidebar';
import { DashboardView } from './components/views/DashboardView';
import { LibraryView } from './components/views/LibraryView';
import { NotesView } from './components/views/NotesView';
import { SettingsModal } from './components/SettingsModal';
import { AboutModal } from './components/AboutModal';
import { SyncStatusIndicator } from './components/StatusBar';
import { UpdateChecker } from './components/UpdateChecker';
import { UserAvatar } from './components/UserAvatar';
import { AuthCallback } from './components/AuthCallback';
import { ShareLanding } from './components/share/ShareLanding';
import { SecureLinkLanding } from './components/share/SecureLinkLanding';
import { selfHosted } from './p2p/config';
import { SignInGate } from './components/SignInGate';
import { isTauri } from './api';
import { parseRoute, navigate } from './lib/route';
import type { RedeemResult } from './api/projects';
import type { TexProject } from './api';
import type { CitationDraftLocation } from './components/latex/citationDrafts';
import './index.css';

// Lazy-load heavy views (CodeMirror, yjs, force-graph, etc.)
const KnowledgeGraphView = React.lazy(() =>
  import('./components/views/KnowledgeGraphView').then(m => ({ default: m.KnowledgeGraphView }))
);
const LaTeXView = React.lazy(() =>
  import('./components/views/LaTeXView').then(m => ({ default: m.LaTeXView }))
);

function ViewLoader() {
  return <div className="view-loader"><div className="spinner" /></div>;
}

export type AppView = 'dashboard' | 'library' | 'notes' | 'graph' | 'latex';

/** A self-hosted build routes no share or project links (#101). */
function currentRoute() {
  return parseRoute(window.location.pathname, { selfHosted });
}

/** Takes a secure link's key out of the address bar and returns it (#92),
 * so it does not stay in history or on a shared screen. */
function captureSecureFragment(): string {
  if (currentRoute().kind !== 'secure-link') return '';
  const hash = window.location.hash;
  window.history.replaceState({}, '', '/s');
  return hash;
}

export default function App() {
  // Routing is a single piece of state derived from the path. Kept here
  // rather than behind a router dependency: there are three routes.
  const [route, setRoute] = useState(() => currentRoute());
  // A secure link's key, taken out of the address bar as soon as the page
  // loads so it does not stay in history or on a shared screen (#92).
  const [secureFragment, setSecureFragment] = useState(captureSecureFragment);
  useEffect(() => {
    const onPop = () => setRoute(currentRoute());
    // A second secure link opened while already on /s changes only the
    // fragment: no reload, so the initialiser above never sees it. Without
    // this the new key stayed in the address bar and history, and the page
    // kept showing the first link (#101).
    const onHash = () => {
      if (currentRoute().kind !== 'secure-link' || !window.location.hash) return;
      setSecureFragment(captureSecureFragment());
      setRoute(currentRoute());
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onHash);
    };
  }, []);

  const { notes, citations, aiMode, setSettingsOpen, leftSidebarOpen, rightSidebarOpen, setLeftSidebarOpen, setRightSidebarOpen, loadAll, searchQuery, setSearchQuery } = useAppStore();
  const googleUser = useAppStore(s => s.googleUser);
  const authResolved = useAppStore(s => s.authResolved);
  const [activeView, setActiveView] = useState<AppView>('dashboard');
  const [citationDraftTarget, setCitationDraftTarget] = useState<CitationDraftLocation | null>(null);
  const clearCitationDraftTarget = useCallback(() => setCitationDraftTarget(null), []);

  const openCitationDraft = (target: CitationDraftLocation) => {
    const store = useAppStore.getState();
    const project = store.texProjects.find(item => item.id === target.projectId);
    if (!project) return;
    store.openSharedProject(null, null);
    store.setActiveTexProject(project);
    if (store.centerMode === 'pdf') store.setCenterMode('split');
    store.setEditorMode('code');
    setCitationDraftTarget(target);
    setActiveView('latex');
  };

  useEffect(() => { loadAll(); }, []);
  const [aboutOpen, setAboutOpen] = useState(false);

  // Collapse the sidebars when the window gets too narrow to fit them. Both
  // are flex-shrink: 0, so leaving them open squeezes the main canvas to
  // nothing (at 800px it was 240px — narrower than either sidebar). Only
  // acts when a breakpoint is actually crossed, so a manual toggle isn't
  // undone by unrelated resize events.
  useEffect(() => {
    const FOCUS_BP = 1000;
    const NAV_BP = 760;
    let prev = window.innerWidth;

    if (prev < FOCUS_BP) setRightSidebarOpen(false);
    if (prev < NAV_BP) setLeftSidebarOpen(false);

    const onResize = () => {
      const w = window.innerWidth;
      if (prev >= FOCUS_BP && w < FOCUS_BP) setRightSidebarOpen(false);
      else if (prev < FOCUS_BP && w >= FOCUS_BP) setRightSidebarOpen(true);
      if (prev >= NAV_BP && w < NAV_BP) setLeftSidebarOpen(false);
      else if (prev < NAV_BP && w >= NAV_BP) setLeftSidebarOpen(true);
      prev = w;
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [setLeftSidebarOpen, setRightSidebarOpen]);

  const openSharedProject = (result: RedeemResult) => {
    // A share link may hand back a token scoped to just this project; adopt
    // it so the collab connection and API calls are made as that grant.
    if (result.token) sessionStorage.setItem('papyr:papyrToken', result.token);
    useAppStore.getState().openSharedProject(result.projectId, result.role);
    setActiveView('latex');
    navigate(`/p/${result.projectId}`);
  };

  const openSecureProject = (project: TexProject) => {
    useAppStore.getState().setActiveTexProject(project);
    setActiveView('latex');
    window.history.replaceState({}, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  // A /p/<id> link lands directly in the editor for that project.
  useEffect(() => {
    if (route.kind !== 'project') return;
    useAppStore.getState().openSharedProject(route.projectId, null);
    setActiveView('latex');
  }, [route]);

  // OAuth callback route — rendered inside the popup; parent polls the URL
  if (route.kind === 'auth-callback') return <AuthCallback />;

  // The web app is not usable without signing in (#87). Everything below
  // this line, share and project links included, is for a signed-in user.
  // The callback route above stays open: the sign-in popup lands on it
  // before there is a user. The desktop app is not gated; it is local-first
  // and has to open offline for someone with no account.
  //
  // A self-hosted build has no accounts to sign in to (#92). Its sharing is
  // by secure link, where the link is the grant, and its data stays in the
  // browser, as on desktop.
  if (!isTauri && !selfHosted && !googleUser) return <SignInGate restoring={!authResolved} />;

  if (route.kind === 'secure-link') {
    return <SecureLinkLanding fragment={secureFragment} onOpen={openSecureProject} />;
  }

  if (route.kind === 'share') {
    return <ShareLanding token={route.token} onOpen={openSharedProject} />;
  }

  return (
    <div className="app-shell">
      {/* ── Top Nav ─────────────────────────────── */}
      <header className="topnav">
        <button 
          className="icon-action" 
          onClick={() => setLeftSidebarOpen(!leftSidebarOpen)} 
          style={{ marginRight: 8 }}
          title="Toggle Navigation Sidebar"
        >
          <span className="material-symbols-outlined">{leftSidebarOpen ? 'keyboard_double_arrow_left' : 'keyboard_double_arrow_right'}</span>
        </button>
        <span className="topnav-logo">
          <img src="/papyr_icon.svg" alt="" className="topnav-logo-icon" width={28} height={28} />
          Papyr
        </span>

        {/* Search */}
        <div className="topnav-search">
          <span className="material-symbols-outlined" style={{ fontSize: 16, color: 'var(--outline)' }}>search</span>
          <input
            type="text"
            placeholder="Search files, commands…"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
          />
        </div>

        {/* Nav links (top) */}
        <nav className="topnav-nav-links">
          {['dashboard', 'library', 'notes'].map(v => (
            <button
              key={v}
              className={`topnav-link ${activeView === v ? 'active' : ''}`}
              onClick={() => setActiveView(v as AppView)}
              style={{ textTransform: 'capitalize' }}
            >
              {v.charAt(0).toUpperCase() + v.slice(1)}
            </button>
          ))}
        </nav>

        {/* Actions */}
        <div className="topnav-actions">
          {/* No accounts on a self-hosted build (#92): a sign-in button there could only fail. */}
          {!selfHosted && <UserAvatar />}
          <button className="icon-action" onClick={() => setSettingsOpen(true)} title="Settings">
            <span className="material-symbols-outlined">settings</span>
          </button>
          <button className="icon-action" onClick={() => setAboutOpen(true)} title="About Papyr">
            <span className="material-symbols-outlined">account_circle</span>
          </button>
          <button 
            className="icon-action" 
            onClick={() => setRightSidebarOpen(!rightSidebarOpen)} 
            style={{ marginLeft: 8 }}
            title="Toggle Right Sidebar"
          >
            <span className="material-symbols-outlined">{rightSidebarOpen ? 'right_panel_close' : 'right_panel_open'}</span>
          </button>
        </div>
      </header>

      {/* ── Body ────────────────────────────────── */}
      <div className="app-body">
        {/* Left sidebar */}
        {leftSidebarOpen && <LeftSidebar activeView={activeView} onNavigate={setActiveView} />}

        {/* Main content */}
        <main className="main-canvas" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {activeView === 'dashboard' && <DashboardView onNavigate={setActiveView} />}
          {activeView === 'library'   && <LibraryView onOpenCitationDraft={openCitationDraft} />}
          {activeView === 'notes'     && <NotesView />}
          {activeView === 'graph'     && <Suspense fallback={<ViewLoader />}><KnowledgeGraphView onNavigate={setActiveView} /></Suspense>}
          {activeView === 'latex'     && <Suspense fallback={<ViewLoader />}><LaTeXView
            citationDraftTarget={citationDraftTarget} onCitationDraftHandled={clearCitationDraftTarget}
          /></Suspense>}
        </main>

        {/* Focus / right sidebar */}
        {rightSidebarOpen && <FocusSidebar activeView={activeView} onNavigate={setActiveView} />}
      </div>

      {/* ── Status Bar ──────────────────────────── */}
      <footer className="status-bar">
        <span>Papyr</span>
        <div className="status-bar-right">
          <SyncStatusIndicator />
          <span>{notes.length} notes</span>
          <span>{citations.length} citations</span>
          <span style={{ color: aiMode === 'local' ? 'rgba(185,236,233,0.9)' : 'rgba(255,218,214,0.9)' }}>
            {aiMode === 'local' ? '🔒 Private' : '☁ Cloud'}
          </span>
        </div>
      </footer>

      <SettingsModal />
      <AboutModal open={aboutOpen} onClose={() => setAboutOpen(false)} />
      <UpdateChecker />
    </div>
  );
}
