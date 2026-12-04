import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { Resizer } from '../../components/Resizer';

afterEach(() => {
  cleanup();
  document.body.className = '';
});

/** Renders a vertical divider whose value is simply the pointer's X. */
function renderResizer(overrides: Partial<React.ComponentProps<typeof Resizer>> = {}) {
  const onChange = vi.fn();
  const onCommit = vi.fn();
  render(
    <Resizer
      orientation="vertical"
      label="Resize editor and preview"
      value={50}
      min={15}
      max={85}
      resetValue={50}
      computeValue={(x) => x}
      onChange={onChange}
      onCommit={onCommit}
      {...overrides}
    />,
  );
  return { handle: screen.getByRole('separator'), onChange, onCommit };
}

describe('Resizer', () => {
  it('exposes its position to assistive tech', () => {
    const { handle } = renderResizer({ value: 42.4 });
    expect(handle).toHaveAttribute('aria-orientation', 'vertical');
    expect(handle).toHaveAttribute('aria-valuenow', '42');
    expect(handle).toHaveAttribute('aria-valuemin', '15');
    expect(handle).toHaveAttribute('aria-valuemax', '85');
    expect(handle).toHaveAttribute('tabindex', '0');
  });

  it('reports the new size while dragging, clamped to the allowed range', () => {
    const { handle, onChange } = renderResizer();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 30, clientY: 0 });
    expect(onChange).toHaveBeenLastCalledWith(30);

    // Past either end, the value pins to the clamp rather than running away.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 900, clientY: 0 });
    expect(onChange).toHaveBeenLastCalledWith(85);
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: -50, clientY: 0 });
    expect(onChange).toHaveBeenLastCalledWith(15);
  });

  it('ignores pointer movement that is not part of a drag', () => {
    const { handle, onChange } = renderResizer();
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 30, clientY: 0 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('suppresses text selection for the duration of the drag', () => {
    const { handle } = renderResizer();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
    expect(document.body).toHaveClass('is-resizing', 'is-resizing-col');

    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(document.body).not.toHaveClass('is-resizing');
    expect(document.body).not.toHaveClass('is-resizing-col');
  });

  it('commits once when the drag ends, not on every frame', () => {
    const { handle, onCommit } = renderResizer();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 30, clientY: 0 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 40, clientY: 0 });
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('is adjustable from the keyboard', () => {
    const { handle, onChange, onCommit } = renderResizer({ value: 50, step: 2 });

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith(48);

    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith(52);

    fireEvent.keyDown(handle, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith(15);

    fireEvent.keyDown(handle, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith(85);

    expect(onCommit).toHaveBeenCalledTimes(4);
  });

  it('maps arrow keys to the drag axis', () => {
    const { handle, onChange } = renderResizer({ orientation: 'horizontal', value: 50 });

    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(48);

    // Left/right are meaningless for a horizontal divider — leave them alone.
    onChange.mockClear();
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('restores the default size on double-click', () => {
    const { handle, onChange } = renderResizer({ value: 20, resetValue: 50 });
    fireEvent.doubleClick(handle);
    expect(onChange).toHaveBeenCalledWith(50);
  });
});
