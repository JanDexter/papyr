import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { CompileLogPanel } from '../../components/latex/CompileLogPanel';
import type { CompileError } from '../../api/types';
import type { EditorView } from '@codemirror/view';

afterEach(cleanup);

/** Create a minimal mock EditorView that exposes doc.lines and doc.line() */
function mockEditorView(lineCount: number): EditorView {
  return {
    state: {
      doc: {
        lines: lineCount,
        line: (n: number) => ({ from: (n - 1) * 80, to: n * 80 - 1 }),
      },
    },
    dispatch: vi.fn(),
    focus: vi.fn(),
  } as unknown as EditorView;
}

describe('CompileLogPanel', () => {
  const baseProps = {
    errors: [] as CompileError[],
    rawLog: '',
    getView: () => null,
    onClose: vi.fn(),
  };

  it('shows success message when no errors', () => {
    render(<CompileLogPanel {...baseProps} />);
    expect(screen.getByText('Build completed successfully. No errors.')).toBeTruthy();
  });

  it('renders errors before warnings, each sorted by line number', () => {
    const errors: CompileError[] = [
      { line: 10, message: 'Warning on line 10', type: 'warning' },
      { line: 5, message: 'Error on line 5', type: 'error' },
      { line: 3, message: 'Warning on line 3', type: 'warning' },
      { line: 1, message: 'Error on line 1', type: 'error' },
    ];

    render(<CompileLogPanel {...baseProps} errors={errors} />);

    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(4);

    // Errors first (sorted by line): line 1, line 5
    expect(items[0].textContent).toContain('Error on line 1');
    expect(items[1].textContent).toContain('Error on line 5');
    // Warnings second (sorted by line): line 3, line 10
    expect(items[2].textContent).toContain('Warning on line 3');
    expect(items[3].textContent).toContain('Warning on line 10');
  });

  it('displays line numbers for entries with line > 0', () => {
    const errors: CompileError[] = [
      { line: 42, message: 'Underfull hbox', type: 'warning' },
    ];

    render(<CompileLogPanel {...baseProps} errors={errors} />);
    expect(screen.getByText('Line 42')).toBeTruthy();
  });

  it('does not display line number for entries with line === 0', () => {
    const errors: CompileError[] = [
      { line: 0, message: 'General error', type: 'error' },
    ];

    render(<CompileLogPanel {...baseProps} errors={errors} />);
    expect(screen.queryByText(/Line 0/)).toBeNull();
  });

  it('disables click-to-navigate for entries with line === 0', () => {
    const mockView = mockEditorView(100);
    const errors: CompileError[] = [
      { line: 0, message: 'No line reference', type: 'error' },
    ];

    render(<CompileLogPanel {...baseProps} errors={errors} getView={() => mockView} />);
    const item = screen.getByRole('listitem');

    fireEvent.click(item);
    expect(mockView.dispatch).not.toHaveBeenCalled();
  });

  it('disables click-to-navigate for entries with line exceeding document length', () => {
    const mockView = mockEditorView(50);
    const errors: CompileError[] = [
      { line: 100, message: 'Line exceeds doc', type: 'error' },
    ];

    render(<CompileLogPanel {...baseProps} errors={errors} getView={() => mockView} />);
    const item = screen.getByRole('listitem');

    fireEvent.click(item);
    expect(mockView.dispatch).not.toHaveBeenCalled();
  });

  it('navigates to line on click for valid entries', () => {
    const mockView = mockEditorView(100);
    const errors: CompileError[] = [
      { line: 25, message: 'Missing $', type: 'error' },
    ];

    render(<CompileLogPanel {...baseProps} errors={errors} getView={() => mockView} />);
    const item = screen.getByRole('listitem');

    fireEvent.click(item);
    expect(mockView.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { anchor: expect.any(Number) },
        scrollIntoView: true,
      })
    );
    expect(mockView.focus).toHaveBeenCalled();
  });

  it('shows raw log tab with full log text', () => {
    const rawLog = 'This is TeX, Version 3.14\n! Missing $ inserted.';

    render(<CompileLogPanel {...baseProps} rawLog={rawLog} />);

    // Switch to raw log tab
    const rawTab = screen.getByText('Raw Log');
    fireEvent.click(rawTab);

    // The raw log is inside a <pre>, use a function matcher for multiline
    const pre = screen.getByText((_content, element) => {
      return element?.tagName === 'PRE' && element.textContent === rawLog;
    });
    expect(pre).toBeTruthy();
  });

  it('shows no log message when raw log is empty', () => {
    render(<CompileLogPanel {...baseProps} rawLog="" />);

    const rawTab = screen.getByText('Raw Log');
    fireEvent.click(rawTab);

    expect(screen.getByText('No log output available.')).toBeTruthy();
  });

  it('calls onClose when close button is clicked', () => {
    const onClose = vi.fn();
    render(<CompileLogPanel {...baseProps} onClose={onClose} />);

    const closeBtn = screen.getByLabelText('Close compilation logs');
    fireEvent.click(closeBtn);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses error icon for errors and warning icon for warnings', () => {
    const errors: CompileError[] = [
      { line: 1, message: 'Fatal error', type: 'error' },
      { line: 2, message: 'Minor warning', type: 'warning' },
    ];

    const { container } = render(<CompileLogPanel {...baseProps} errors={errors} />);
    const icons = container.querySelectorAll('.material-symbols-outlined');

    // Filter to just the error/warning icons (excluding close button icon)
    const issueIcons = Array.from(icons).filter(
      el => el.textContent === 'error' || el.textContent === 'warning'
    );

    expect(issueIcons[0].textContent).toBe('error');
    expect(issueIcons[1].textContent).toBe('warning');
  });

  it('renders Explain button on errors and calls onExplainError without navigating', () => {
    const mockView = mockEditorView(100);
    const onExplainError = vi.fn();
    const errEntry: CompileError = { line: 12, message: 'Undefined control sequence', type: 'error' };
    const warnEntry: CompileError = { line: 15, message: 'Overfull hbox', type: 'warning' };

    render(
      <CompileLogPanel
        {...baseProps}
        errors={[errEntry, warnEntry]}
        getView={() => mockView}
        onExplainError={onExplainError}
      />,
    );

    const explainButtons = screen.getAllByRole('button', { name: 'Explain' });
    expect(explainButtons).toHaveLength(1);
    fireEvent.click(explainButtons[0]);
    expect(onExplainError).toHaveBeenCalledWith(errEntry);
    expect(mockView.dispatch).not.toHaveBeenCalled();
  });
});
