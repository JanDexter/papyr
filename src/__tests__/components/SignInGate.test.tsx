import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SignInGate } from '../../components/SignInGate';

/**
 * A build without VITE_SYNC_URL has no service to sign in to (#101). The
 * button would open Google's consent screen for nothing, so it is disabled
 * and the gate says why.
 */
describe('SignInGate with no hosted service (#101)', () => {
  it('disables sign-in and says there is no hosted service', () => {
    render(<SignInGate />);
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeDisabled();
    expect(screen.getByText(/not connected to a hosted Papyr service/i)).toBeInTheDocument();
  });
});
