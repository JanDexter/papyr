import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PreviewPlaceholder } from '../../components/latex/PreviewPlaceholder';

/**
 * The preview pane must never imply a compilation happened when none did.
 *
 * What this replaced rendered a page-shaped box built from the source with
 * regular expressions, beside a "Compilation successful" toast, for documents
 * that had never been near a TeX engine. These tests exist to stop anything
 * of that shape coming back.
 */

const noop = () => {};

describe('PreviewPlaceholder — before any compile', () => {
  it('says the document has not been compiled', () => {
    render(<PreviewPlaceholder compiling={false} failed={false} canCompile onCompile={noop} />);
    expect(screen.getByText('Not compiled yet')).toBeInTheDocument();
  });

  it('claims no success and shows no page', () => {
    const { container } = render(
      <PreviewPlaceholder compiling={false} failed={false} canCompile onCompile={noop} />,
    );
    expect(container.textContent).not.toMatch(/success/i);
    expect(container.querySelector('.pdf-page')).toBeNull();
  });

  it('offers the compile action', async () => {
    const onCompile = vi.fn();
    render(<PreviewPlaceholder compiling={false} failed={false} canCompile onCompile={onCompile} />);

    await userEvent.click(screen.getByRole('button', { name: /compile/i }));
    expect(onCompile).toHaveBeenCalledOnce();
  });

  it('disables compiling when there is no project to compile', () => {
    render(
      <PreviewPlaceholder compiling={false} failed={false} canCompile={false} onCompile={noop} />,
    );
    expect(screen.getByRole('button', { name: /compile/i })).toBeDisabled();
  });
});

describe('PreviewPlaceholder — while compiling', () => {
  it('says so and offers no actions', () => {
    render(<PreviewPlaceholder compiling failed={false} canCompile onCompile={noop} />);
    expect(screen.getByText('Compiling…')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('takes precedence over the failed state', () => {
    // A retry is in flight; reporting the previous failure would be stale.
    render(<PreviewPlaceholder compiling failed canCompile onCompile={noop} />);
    expect(screen.getByText('Compiling…')).toBeInTheDocument();
    expect(screen.queryByText('No PDF produced')).toBeNull();
  });
});

describe('PreviewPlaceholder — after a failed compile', () => {
  it('explains the absence of a PDF rather than looking idle', () => {
    render(<PreviewPlaceholder compiling={false} failed canCompile onCompile={noop} />);
    expect(screen.getByText('No PDF produced')).toBeInTheDocument();
  });

  it('offers the log when there is one to read', async () => {
    const onShowLog = vi.fn();
    render(
      <PreviewPlaceholder
        compiling={false}
        failed
        canCompile
        onCompile={noop}
        onShowLog={onShowLog}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /open the log/i }));
    expect(onShowLog).toHaveBeenCalledOnce();
  });

  it('omits the log action when there is nothing to show', () => {
    render(<PreviewPlaceholder compiling={false} failed canCompile onCompile={noop} />);
    expect(screen.queryByRole('button', { name: /open the log/i })).toBeNull();
  });

  it('allows retrying', async () => {
    const onCompile = vi.fn();
    render(<PreviewPlaceholder compiling={false} failed canCompile onCompile={onCompile} />);

    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(onCompile).toHaveBeenCalledOnce();
  });
});

describe('PreviewPlaceholder — the in-browser engine could not start (#35)', () => {
  const failed = { state: 'error', message: 'This server does not provide the TeX engine files.' } as const;

  it('says the compiler is not available and why, in the engine words', () => {
    render(
      <PreviewPlaceholder engine={failed} compiling={false} failed={false} canCompile onCompile={noop} />,
    );
    expect(screen.getByText('The compiler is not available')).toBeInTheDocument();
    expect(screen.getByText('This server does not provide the TeX engine files.')).toBeInTheDocument();
  });

  it('offers no compile action, because it could not succeed', () => {
    render(
      <PreviewPlaceholder engine={failed} compiling={false} failed={false} canCompile onCompile={noop} />,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('takes precedence over the failed state', () => {
    // "No PDF produced" would suggest the document was at fault.
    render(<PreviewPlaceholder engine={failed} compiling={false} failed canCompile onCompile={noop} />);
    expect(screen.queryByText('No PDF produced')).toBeNull();
  });

  it('does not claim the web app has no engine at all', () => {
    const { container } = render(
      <PreviewPlaceholder engine={failed} compiling={false} failed={false} canCompile onCompile={noop} />,
    );
    expect(container.textContent).not.toMatch(/has no TeX engine yet|needs the desktop app/);
  });
});

describe('PreviewPlaceholder — the engine is starting (#35)', () => {
  it('names what it is doing and offers no compile action yet', () => {
    render(
      <PreviewPlaceholder
        engine={{ state: 'loading', progress: 'Downloading the LaTeX format (13.2 MB, once)…' }}
        compiling={false} failed={false} canCompile onCompile={noop}
      />,
    );
    expect(screen.getByText('Starting the compiler…')).toBeInTheDocument();
    expect(screen.getByText('Downloading the LaTeX format (13.2 MB, once)…')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('PreviewPlaceholder — honesty', () => {
  it('renders nothing derived from the document in any state', () => {
    // Every state is a fixed message. Nothing is parsed out of the source,
    // which is what made the previous renderer able to look like output.
    for (const props of [
      { compiling: false, failed: false },
      { compiling: true, failed: false },
      { compiling: false, failed: true },
    ]) {
      const { container, unmount } = render(
        <PreviewPlaceholder {...props} canCompile onCompile={noop} />,
      );
      expect(container.textContent).not.toMatch(/\\documentclass|\\begin|\\title/);
      unmount();
    }
  });
});
