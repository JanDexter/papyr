// Types for the relay's structured logger, so the frontend test suite can
// drive it (#112).

export interface Logger {
  readonly level: string;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export const LEVELS: Record<string, number>;
export function roomTag(roomId: string): string;
export function parseLevel(value: string | undefined): string;
export function createLogger(options?: {
  level?: string;
  secrets?: string[];
  write?: (line: string) => void;
}): Logger;
