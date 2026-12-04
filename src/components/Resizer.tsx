import { useCallback, useRef, useState } from 'react';

export interface ResizerProps {
  /** Orientation of the divider itself: a 'vertical' bar splits panes
   * left/right and drags horizontally. Matches the ARIA convention. */
  orientation: 'vertical' | 'horizontal';
  /** Current size of the pane this divider controls, in whatever unit the
   * caller's `computeValue` returns (px or percent). */
  value: number;
  min: number;
  max: number;
  /** Translates a pointer position into a new value. Kept in the caller so
   * this component stays agnostic about which pane it's sizing and whether
   * the value is px or a percentage. */
  computeValue: (clientX: number, clientY: number) => number;
  onChange: (value: number) => void;
  /** Fired once when a drag or keyboard adjustment settles. Callers use it
   * to run work too expensive for every frame (e.g. refitting zoom). */
  onCommit?: () => void;
  /** Step for arrow keys. */
  step?: number;
  /** Value restored on double-click. Omit to disable the reset gesture. */
  resetValue?: number;
  /** Accessible name, e.g. "Resize editor and preview". */
  label: string;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Draggable divider between two panes.
 *
 * Uses pointer capture rather than window-level mouse listeners so the drag
 * survives the pointer crossing CodeMirror's DOM (which otherwise swallows
 * the events) and works with touch and pen for free. The pointer is captured
 * to this element, so `pointermove` keeps arriving even outside the window.
 */
export function Resizer({
  orientation, value, min, max, computeValue, onChange, onCommit,
  step = 2, resetValue, label,
}: ResizerProps) {
  const [dragging, setDragging] = useState(false);
  const pointerIdRef = useRef<number | null>(null);

  const endDrag = useCallback((el: HTMLElement) => {
    if (pointerIdRef.current !== null) {
      // Guarded: the capture APIs throw on an already-released pointer id,
      // and are absent altogether in some non-browser DOM implementations.
      try {
        if (el.hasPointerCapture?.(pointerIdRef.current)) {
          el.releasePointerCapture(pointerIdRef.current);
        }
      } catch { /* capture already gone — nothing to release */ }
      pointerIdRef.current = null;
    }
    setDragging(false);
    document.body.classList.remove('is-resizing', 'is-resizing-col', 'is-resizing-row');
    onCommit?.();
  }, [onCommit]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    try {
      el.setPointerCapture?.(e.pointerId);
    } catch { /* capture unavailable — drag still works via the event stream */ }
    pointerIdRef.current = e.pointerId;
    setDragging(true);
    // Suppressing selection on <body> matters even with pointer capture —
    // capture routes the events here but doesn't stop the browser from
    // selecting the text the pointer sweeps across.
    document.body.classList.add(
      'is-resizing',
      orientation === 'vertical' ? 'is-resizing-col' : 'is-resizing-row',
    );
  }, [orientation]);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current === null) return;
    onChange(clamp(computeValue(e.clientX, e.clientY), min, max));
  }, [computeValue, onChange, min, max]);

  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current === null) return;
    endDrag(e.currentTarget);
  }, [endDrag]);

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const decrease = orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp';
    const increase = orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown';
    let next: number | null = null;
    if (e.key === decrease) next = value - step;
    else if (e.key === increase) next = value + step;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    else if (e.key === 'Enter' && resetValue !== undefined) next = resetValue;
    if (next === null) return;
    e.preventDefault();
    onChange(clamp(next, min, max));
    onCommit?.();
  }, [orientation, value, step, min, max, resetValue, onChange, onCommit]);

  const onDoubleClick = useCallback(() => {
    if (resetValue === undefined) return;
    onChange(clamp(resetValue, min, max));
    onCommit?.();
  }, [resetValue, min, max, onChange, onCommit]);

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={orientation}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      className={`resizer resizer-${orientation}${dragging ? ' is-dragging' : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
