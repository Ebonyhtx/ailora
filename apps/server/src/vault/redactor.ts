const REDACTED = '[REDACTED]';

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-ailora-broker-token',
  'x-auth-token',
]);

const TOKEN_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{12,}/g,
];

/**
 * Redacts credentials, sensitive headers, and active Vault secrets before any log hits disk.
 */
export class SecretRedactor {
  private readonly dynamicSecrets = new Set<string>();

  registerSecret(secret: string): void {
    if (secret.length >= 6) {
      this.dynamicSecrets.add(secret);
    }
  }

  clearSecrets(): void {
    this.dynamicSecrets.clear();
  }

  redactString(input: string): string {
    let output = input;
    for (const pattern of TOKEN_PATTERNS) {
      output = output.replace(pattern, REDACTED);
    }
    if (this.dynamicSecrets.size > 0) {
      const sorted = [...this.dynamicSecrets].sort((a, b) => b.length - a.length);
      for (const secret of sorted) {
        if (output.includes(secret)) {
          output = output.split(secret).join(REDACTED);
        }
      }
    }
    return output;
  }

  redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
    if (typeof value === 'string') {
      return this.redactString(value);
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item, seen));
    }

    if (value instanceof Error) {
      return {
        name: value.name,
        message: this.redactString(value.message),
      };
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_HEADER_KEYS.has(key.toLowerCase())) {
        sanitized[key] = REDACTED;
      } else {
        sanitized[key] = this.redactValue(entry, seen);
      }
    }
    return sanitized;
  }
}
