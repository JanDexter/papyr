import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';

/**
 * #92: a project opened from a view link is read-only in the editor, and
 * the editor shows the room's text rather than the stale local file.
 * The session itself is covered against a real relay in
 * p2p/projectSession.test.ts; here it is a stand-in.
 */

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('../../compiler/CompilationService', () => ({
  getCompilationService: () => ({ initialize: vi.fn(() => Promise.resolve()), cleanCompile: vi.fn(), state: 'unloaded' }),
}));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(() => ({ promise: new Promise(() => {}) })),
}));
vi.mock('pdfjs-dist/build/pdf.worker.mjs?url', () => ({ default: '' }));
vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));

const fake = vi.hoisted(() => ({ session: null as unknown, canWrite: false }));
vi.mock('../../p2p/useSecureSession', () => ({
  useSecureSession: (projectId: string | null) => projectId
    ? {
      session: fake.session,
      snapshot: { status: 'connected', synced: true, canWrite: fake.canWrite, files: ['main.tex', 'ch1.tex'], warning: null },
      error: null,
    }
    : { session: null, snapshot: null, error: null },
}));

import { LaTeXView } from '../../components/views/LaTeXView';
import { useAppStore } from '../../store/useAppStore';
import { useSecureLinkStore } from '../../p2p/linkStore';

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const PROJECT = {
  id: 'proj-secure', name: 'Shared thesis', rootFile: 'main.tex', bibFile: 'references.bib',
  createdAt: '2024-01-01T00:00:00Z',
};

function makeSession(canWrite: boolean) {
  const doc = new Y.Doc();
  doc.getText('f:main.tex').insert(0, 'Text from the room');
  doc.getMap('files').set('main.tex', true);
  return {
    projectId: PROJECT.id,
    doc,
    awareness: new Awareness(doc),
    canWrite,
    text: (name: string) => doc.getText(`f:${name}`),
    hasFile: (name: string) => doc.getMap('files').has(name),
    addFile: vi.fn(),
    whenSynced: () => Promise.resolve(),
  };
}

async function mountView() {
  render(<LaTeXView />);
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

function useLink(kind: 'edit' | 'view') {
  fake.canWrite = kind === 'edit';
  fake.session = makeSession(fake.canWrite);
  useSecureLinkStore.setState({
    links: {
      [PROJECT.id]: {
        capability: kind === 'edit' ? 'e1.x' : 'v1.x',
        relayUrl: 'ws://relay.test',
        createdAt: '2026-11-22T00:00:00Z',
        joined: true,
      },
    },
  });
}

const editable = () => document.querySelector('.cm-content')?.getAttribute('contenteditable');

beforeEach(() => {
  __clearMockResponses();
  __setMockResponse('list_tex_files', ['main.tex']);
  __setMockResponse('read_tex_file', 'stale local copy');
  useAppStore.setState({
    isLoading: false,
    texProjects: [PROJECT],
    activeTexProject: PROJECT,
    activeSharedProjectId: null,
    sharedProjectRole: null,
    centerMode: 'split',
    engineState: 'unloaded',
  });
});

afterEach(() => {
  cleanup();
  useSecureLinkStore.setState({ links: {} });
});

describe('LaTeXView with a secure link (#92)', () => {
  it('locks the editor for a view link and says so', async () => {
    useLink('view');
    await mountView();
    expect(editable()).toBe('false');
    expect(screen.getByTestId('secure-sync-status')).toHaveTextContent('View only');
  });

  it('leaves the editor editable for an edit link', async () => {
    useLink('edit');
    await mountView();
    expect(editable()).toBe('true');
    expect(screen.getByTestId('secure-sync-status')).toHaveTextContent('Synced');
    expect(screen.getByTestId('secure-sync-status')).not.toHaveTextContent('View only');
  });

  it("shows the room's text, not the local file", async () => {
    useLink('view');
    await mountView();
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(document.querySelector('.cm-content')?.textContent).toContain('Text from the room');
    expect(document.querySelector('.cm-content')?.textContent).not.toContain('stale local copy');
  });

  it('lists files that exist only in the room', async () => {
    useLink('view');
    await mountView();
    expect(screen.getByRole('button', { name: 'ch1.tex' })).toBeInTheDocument();
  });

  it('has no secure status for a project that is not shared', async () => {
    await mountView();
    expect(screen.queryByTestId('secure-sync-status')).toBeNull();
    expect(editable()).toBe('true');
  });
});
