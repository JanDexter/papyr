import { vi } from 'vitest';

/**
 * Mock for @tauri-apps/api/core — specifically the `invoke` function.
 *
 * Tests configure return values by calling `__setMockResponse(command, value)`.
 * If no response is configured for a command, invoke resolves to undefined.
 */

const mockResponses = new Map<string, unknown>();

export function __setMockResponse(command: string, value: unknown): void {
  mockResponses.set(command, value);
}

export function __clearMockResponses(): void {
  mockResponses.clear();
}

export const invoke = vi.fn(async (command: string, _args?: Record<string, unknown>) => {
  if (mockResponses.has(command)) {
    const val = mockResponses.get(command);
    // If a function is stored, call it for dynamic responses
    if (typeof val === 'function') return val(_args);
    return val;
  }
  return undefined;
});
