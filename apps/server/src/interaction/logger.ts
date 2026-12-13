import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pino, type Logger } from 'pino';

export interface CreateLoggerOptions {
  readonly level?: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent' | undefined;
  readonly redactValue?: ((value: unknown) => unknown) | undefined;
  readonly destination?: pino.DestinationStream | undefined;
  readonly logDir?: string | undefined;
}

function createDailyRotatingLogDestination(logDir: string): pino.DestinationStream {
  mkdirSync(logDir, { recursive: true });
  return {
    write(chunk: string): boolean {
      process.stdout.write(chunk);
      try {
        const day = new Date().toISOString().slice(0, 10);
        appendFileSync(join(logDir, `ailora-${day}.jsonl`), chunk, 'utf8');
      } catch {
        // Disk logging must never crash core request handling
      }
      return true;
    },
  };
}

/**
 * Structured `pino` JSON logger (`docs/10-engineering-standards.md` Section 4)
 * applying mandatory header/token redaction, optional Vault secret scrubber hook,
 * and daily rotating JSONL file persistence (`<dataDir>/logs/ailora-YYYY-MM-DD.jsonl`).
 */
export function createAiloraLogger(options: CreateLoggerOptions = {}): Logger {
  const pinoOpts: pino.LoggerOptions = {
    level: options.level ?? 'info',
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'authorization',
        'cookie',
        'setCookie',
        'token',
        'secret',
        'password',
        'apiKey',
        '*.authorization',
        '*.cookie',
        '*.token',
        '*.secret',
        '*.password',
        '*.apiKey',
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.headers["x-ailora-broker-token"]',
      ],
      censor: '[REDACTED]',
    },
    ...(options.redactValue
      ? {
          formatters: {
            log: (obj: Record<string, unknown>) =>
              options.redactValue!(obj) as Record<string, unknown>,
          },
        }
      : {}),
  };

  if (options.destination) {
    return pino(pinoOpts, options.destination);
  }
  if (options.logDir) {
    return pino(pinoOpts, createDailyRotatingLogDestination(options.logDir));
  }
  return pino(pinoOpts);
}
