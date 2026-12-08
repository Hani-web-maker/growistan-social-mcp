/**
 * Errors that reach Claude. Every one says what went wrong and the exact fix.
 * `code` is stable and machine-readable; `message` and `fix` are for the model.
 */
import { scrubSecrets } from './secrets.js';

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly fix?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(scrubSecrets(message));
    this.name = 'ToolError';
  }

  toJSON(): Record<string, unknown> {
    return {
      error: this.code,
      message: this.message,
      ...(this.fix ? { fix: this.fix } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export const notFound = (what: string, id: string, fix?: string): ToolError =>
  new ToolError(
    'not_found',
    `${what} ${id} was not found (or is not in a brand you can access).`,
    fix ?? `Call list_${what.toLowerCase()}s to see valid IDs.`,
  );
