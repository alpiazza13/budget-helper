/*
 * Structured logging port. Fields are IDs, counts, codes and amounts only: never email content, descriptions,
 * prompts, completions, addresses or partner identifiers (CLAUDE.md rule 8, DESIGN §13). The one exception is the
 * API's `auth.login.allowed` / `auth.login.denied`, which carry the verified signed-in email. Event names are short
 * dotted codes (`sync.message.stored`).
 */

export type LogValue = string | number | boolean | undefined;
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/** Discards everything (tests). */
export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
