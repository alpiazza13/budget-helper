import type { LogFields, Logger } from '@budget-helper/app-services';

type Level = 'info' | 'warn' | 'error';

/**
 * One JSON object per line (ARCHITECTURE §9; pino is left to Stage 9). Callers pass IDs, counts and codes only
 * (`Logger` port); the one exception is the signed-in email on `auth.login.*` events (DESIGN §13).
 */
export function jsonLogger(write: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Logger {
  const at = (level: Level) => (event: string, fields?: LogFields) => {
    // Fields first, so a field can't overwrite level, time or event.
    write(JSON.stringify({ ...fields, level, time: new Date().toISOString(), event }));
  };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

/** A logger that adds `fields` (e.g. the request ID) to every line; a call's own fields can't overwrite them. */
export function withFields(logger: Logger, fields: LogFields): Logger {
  return {
    info: (event, f) => {
      logger.info(event, { ...f, ...fields });
    },
    warn: (event, f) => {
      logger.warn(event, { ...f, ...fields });
    },
    error: (event, f) => {
      logger.error(event, { ...f, ...fields });
    },
  };
}
