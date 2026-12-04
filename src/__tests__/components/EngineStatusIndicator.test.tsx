import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { EngineStatusIndicator } from '../../components/latex/EngineStatusIndicator';
import { useAppStore } from '../../store/useAppStore';

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));

// Mock the CompilationService module
const mockInitialize = vi.fn();
vi.mock('../../compiler/CompilationService', () => ({
  getCompilationService: () => ({
    initialize: mockInitialize,
  }),
}));

beforeEach(() => {
  mockInitialize.mockReset();
  useAppStore.setState({
    engineState: 'unloaded',
    engineError: null,
    engineProgress: null,
    resolvingPackage: null,
  });
});

afterEach(() => {
  cleanup();
});

describe('EngineStatusIndicator', () => {
  it('renders nothing when engine is unloaded and no package resolving', () => {
    const { container } = render(<EngineStatusIndicator />);
    expect(container.textContent).toBe('');
  });

  it('shows loading indicator when engine state is loading', () => {
    useAppStore.setState({ engineState: 'loading' });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Loading compiler engine…')).toBeInTheDocument();
  });

  it('shows what the engine is doing while it loads (#35)', () => {
    useAppStore.setState({ engineState: 'loading', engineProgress: 'Downloading the LaTeX format (13.2 MB, once)…' });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Downloading the LaTeX format (13.2 MB, once)…')).toBeInTheDocument();
  });

  it('shows the pass that is running while it compiles (#35)', () => {
    useAppStore.setState({ engineState: 'compiling', engineProgress: 'Running pdfLaTeX (pass 2)…' });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Running pdfLaTeX (pass 2)…')).toBeInTheDocument();
  });

  it('shows compiling indicator when engine state is compiling', () => {
    useAppStore.setState({ engineState: 'compiling' });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Compiling…')).toBeInTheDocument();
  });

  it('shows error message with retry button on load failure', () => {
    useAppStore.setState({
      engineState: 'error',
      engineError: 'Network error: failed to fetch WASM binary',
    });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Network error: failed to fetch WASM binary')).toBeInTheDocument();
    expect(screen.getByText('Retry')).toBeInTheDocument();
  });

  it('calls initialize on retry button click', async () => {
    mockInitialize.mockResolvedValue(undefined);
    useAppStore.setState({
      engineState: 'error',
      engineError: 'Timeout error',
    });
    render(<EngineStatusIndicator />);
    fireEvent.click(screen.getByText('Retry'));
    expect(mockInitialize).toHaveBeenCalledTimes(1);
  });

  it('shows persistent error with reload action after max retries', () => {
    useAppStore.setState({
      engineState: 'error',
      engineError: 'Engine initialization failed after maximum retries',
    });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Reload page')).toBeInTheDocument();
    expect(screen.queryByText('Retry')).not.toBeInTheDocument();
  });

  it('shows package resolution indicator when resolvingPackage is set', () => {
    useAppStore.setState({ engineState: 'compiling', resolvingPackage: 'geometry.sty' });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Fetching package: geometry.sty')).toBeInTheDocument();
  });

  it('shows package indicator during loading state', () => {
    useAppStore.setState({ engineState: 'loading', resolvingPackage: 'amsmath.sty' });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Loading compiler engine…')).toBeInTheDocument();
    expect(screen.getByText('Fetching package: amsmath.sty')).toBeInTheDocument();
  });

  it('shows package indicator even in ready state', () => {
    useAppStore.setState({ engineState: 'ready', resolvingPackage: 'biblatex.sty' });
    render(<EngineStatusIndicator />);
    expect(screen.getByText('Fetching package: biblatex.sty')).toBeInTheDocument();
  });

  it('renders nothing when engine is ready and no package resolving', () => {
    useAppStore.setState({ engineState: 'ready', resolvingPackage: null });
    const { container } = render(<EngineStatusIndicator />);
    expect(container.textContent).toBe('');
  });
});
