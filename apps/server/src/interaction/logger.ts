import { pino, type Logger } from 'pino';

export interface CreateLoggerOptions {
  readonly level?: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent' | undefined;
  readonly redactValue?: ((value: unknown) => unknown) | undefined;
  readonly destination?: pino.DestinationStream | undefined;
}

/**
 * Structured `pino` JSON logger (`docs/10-engineering-standards.md` Section 4)
 * applying mandatory header/token redaction plus optional Vault secret scrubber hook.
 */
export function createAiloraLogger(options: CreateLoggerOptions = {}): Logger {
  const pinoOpts: pino.LoggerOptions = {
    level: options.level ?? 'info',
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

  return options.destination ? pino(pinoOpts, options.destination) : pino(pinoOpts);
}
