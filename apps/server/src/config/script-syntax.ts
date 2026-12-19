import { parse } from 'acorn';

export interface ScriptSyntaxDiagnostic {
  readonly message: string;
  readonly line: number | null;
  readonly column: number | null;
}

export interface ParseScriptSyntaxOptions {
  readonly module: boolean;
}

/**
 * Parses JavaScript syntax without executing it (ADR-0069). Classic scripts and ES modules
 * (`<script type="module">`, including `import`/`export` and top-level `await`) are parsed
 * with acorn's real parser instead of `node:vm`'s classic-only `Script`.
 */
export function parseScriptSyntax(
  code: string,
  options: ParseScriptSyntaxOptions,
): ScriptSyntaxDiagnostic[] {
  try {
    parse(code, {
      ecmaVersion: 'latest',
      sourceType: options.module ? 'module' : 'script',
      locations: true,
      allowHashBang: true,
    });
    return [];
  } catch (err) {
    if (err instanceof SyntaxError) {
      const located = err as SyntaxError & {
        loc?: { readonly line?: number; readonly column?: number };
      };
      const line = typeof located.loc?.line === 'number' ? located.loc.line : null;
      const column = typeof located.loc?.column === 'number' ? located.loc.column : null;
      return [{ message: err.message, line, column }];
    }
    return [
      {
        message: err instanceof Error ? err.message : 'invalid JavaScript syntax',
        line: null,
        column: null,
      },
    ];
  }
}

/** Returns true when a `<script ...>` opening tag declares `type="module"`. */
export function isModuleScriptOpenTag(openTag: string): boolean {
  let i = openTag.indexOf('<');
  if (i < 0) return false;
  i += 1;
  while (i < openTag.length && /[a-zA-Z0-9:_-]/.test(openTag[i] ?? '')) i += 1;
  while (i < openTag.length) {
    while (i < openTag.length && /\s/.test(openTag[i] ?? '')) i += 1;
    if (i >= openTag.length) break;
    if (openTag[i] === '>' || (openTag[i] === '/' && openTag[i + 1] === '>')) break;
    const nameStart = i;
    while (i < openTag.length && !/[\s=/>]/.test(openTag[i] ?? '')) i += 1;
    if (i === nameStart) {
      i += 1;
      continue;
    }
    const attrName = openTag.slice(nameStart, i).toLowerCase();
    while (i < openTag.length && /\s/.test(openTag[i] ?? '')) i += 1;
    let value = '';
    if (openTag[i] === '=') {
      i += 1;
      while (i < openTag.length && /\s/.test(openTag[i] ?? '')) i += 1;
      const quote = openTag[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valueStart = i;
        const close = openTag.indexOf(quote, i);
        if (close < 0) {
          value = openTag.slice(valueStart);
          i = openTag.length;
        } else {
          value = openTag.slice(valueStart, close);
          i = close + 1;
        }
      } else {
        const valueStart = i;
        while (i < openTag.length && !/[\s>]/.test(openTag[i] ?? '')) i += 1;
        value = openTag.slice(valueStart, i);
      }
    }
    if (attrName === 'type') return value.trim().toLowerCase() === 'module';
  }
  return false;
}
