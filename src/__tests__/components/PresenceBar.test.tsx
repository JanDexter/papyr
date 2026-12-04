import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { PresenceBar } from '../../components/latex/PresenceBar';
import { ErrorBoundary } from '../../components/ErrorBoundary';

/**
 * Awareness frames on a secure link are encrypted but not signed, so anyone
 * holding the link, a view link included, chooses what their `user` field
 * says. A non-string name used to reach `.trim()` during render and, with no
 * error boundary, unmount the whole app (#101).
 */

function awarenessWith(states: Record<number, unknown>): Awareness {
  const awareness = new Awareness(new Y.Doc());
  for (const [id, state] of Object.entries(states)) {
    awareness.getStates().set(Number(id), state as Record<string, unknown>);
  }
  return awareness;
}

describe('PresenceBar with hostile peer state (#101)', () => {
  it('renders a peer whose name is not a string as Anonymous instead of throwing', () => {
    const awareness = awarenessWith({ 7: { user: { name: 1, color: '#ff0000' } } });
    render(<PresenceBar awareness={awareness} />);
    expect(screen.getByTitle('Anonymous')).toHaveTextContent('A');
  });

  it('caps a very long name', () => {
    const awareness = awarenessWith({ 7: { user: { name: 'x'.repeat(5000), color: '#ff0000' } } });
    render(<PresenceBar awareness={awareness} />);
    const avatar = document.querySelector('.presence-avatar') as HTMLElement;
    expect(avatar.title.length).toBeLessThanOrEqual(40);
  });

  it('ignores a colour that is not a plain hex colour', () => {
    const awareness = awarenessWith({ 7: { user: { name: 'Eve', color: 'red;position:fixed;inset:0' } } });
    render(<PresenceBar awareness={awareness} />);
    const avatar = screen.getByTitle('Eve');
    expect(avatar.getAttribute('style') ?? '').not.toMatch(/position/);
    expect(avatar.style.background).not.toBe('');
  });
});

describe('ErrorBoundary (#101)', () => {
  afterEach(() => vi.restoreAllMocks());

  function Boom(): never {
    throw new Error('kaboom');
  }

  it('shows an honest fallback with a reload button when a child throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const reload = vi.fn();
    render(<ErrorBoundary onReload={reload}><Boom /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toHaveTextContent(/something went wrong/i);
    fireEvent.click(screen.getByRole('button', { name: /reload/i }));
    expect(reload).toHaveBeenCalled();
  });

  it('renders its children when nothing throws', () => {
    render(<ErrorBoundary><span>fine</span></ErrorBoundary>);
    expect(screen.getByText('fine')).toBeInTheDocument();
  });
});
