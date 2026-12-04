import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PdfSelectionInfo } from '../../components/PDFJSViewer';

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('@tauri-apps/plugin-dialog', () => import('../../__mocks__/@tauri-apps/plugin-dialog'));

// The real viewer needs pdf.js and a canvas. This one hands the test the
// onSelection callback, so the test makes selections the way the viewer
// reports them.
let report: (s: PdfSelectionInfo | null) => void = () => {};
vi.mock('../../components/PDFJSViewer', () => ({
  PDFJSViewer: ({ onSelection }: { onSelection: (s: PdfSelectionInfo | null) => void }) => {
    report = onSelection;
    return <div data-testid="fake-viewer" />;
  },
}));

import { LibraryView } from '../../components/views/LibraryView';
import { useAppStore } from '../../store/useAppStore';

const sel = (text: string): PdfSelectionInfo => ({
  text, page: 1, xFrac: 0.1, yFrac: 0.1, wFrac: 0.2, hFrac: 0.02,
  clientX: 300, clientY: 300, quotePrefix: '', quoteSuffix: '',
});

describe('LibraryView annotation toolbar (#96)', () => {
  let finishSave: () => void;

  beforeEach(() => {
    const doc = { id: 'd1', title: 'Paper', author: 'A', year: 2024 };
    useAppStore.setState({
      documents: [doc],
      activeDocument: doc,
      highlights: [],
      searchQuery: '',
      // A save that takes as long as the test says, as IPC to SQLite can.
      createHighlight: vi.fn(() => new Promise(resolve => { finishSave = () => resolve({ id: 'h1' }); })),
    } as never);
  });

  it('a selection made while a highlight is saving keeps its toolbar', async () => {
    render(<LibraryView />);
    await screen.findByTestId('fake-viewer');

    act(() => report(sel('first')));
    await userEvent.click(screen.getByRole('button', { name: /Highlight/ }));

    // The reader moves on before the save returns.
    act(() => report(sel('second')));
    await act(async () => { finishSave(); });

    // The late dismiss of "first" must not close the toolbar for "second".
    expect(document.querySelector('.floating-toolbar')).not.toBeNull();
  });

  it('the toolbar still closes once its own highlight is saved', async () => {
    render(<LibraryView />);
    await screen.findByTestId('fake-viewer');

    act(() => report(sel('only')));
    await userEvent.click(screen.getByRole('button', { name: /Highlight/ }));
    expect(document.querySelector('.floating-toolbar')).not.toBeNull();
    await act(async () => { finishSave(); });
    expect(document.querySelector('.floating-toolbar')).toBeNull();
  });
});
