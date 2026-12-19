import { describe, expect, it } from 'vitest';
import { isModuleScriptOpenTag, parseScriptSyntax } from '../config/script-syntax.js';

describe('config/script-syntax (ADR-0069)', () => {
  it('parses classic JavaScript without executing it', () => {
    expect(
      parseScriptSyntax('const x = 1; function add(a, b) { return a + b; }', { module: false }),
    ).toEqual([]);
    expect(
      parseScriptSyntax('const tpl = `hello ${"world"}`; tag`raw ${1}`;', { module: false }),
    ).toEqual([]);
  });

  it('accepts ESM import/export and top-level await in module mode', () => {
    const code = `
      import { readFile } from './lib.js';
      export const value = await Promise.resolve(42);
      export default function run() { return readFile; }
    `;
    expect(parseScriptSyntax(code, { module: true })).toEqual([]);
    // The same code is invalid in a classic script.
    expect(parseScriptSyntax(code, { module: false }).length).toBeGreaterThan(0);
  });

  it('rejects real syntax errors in both classic and module scripts', () => {
    const classic = parseScriptSyntax('function ( {', { module: false });
    expect(classic).toHaveLength(1);
    expect(classic[0]?.message.length).toBeGreaterThan(0);
    expect(typeof classic[0]?.line).toBe('number');

    const moduleErr = parseScriptSyntax('export const = 1;', { module: true });
    expect(moduleErr).toHaveLength(1);
    expect(moduleErr[0]?.message).toContain('Unexpected');
  });

  it('rejects top-level await and import in classic scripts but accepts async functions', () => {
    expect(
      parseScriptSyntax('await Promise.resolve(1);', { module: false }).length,
    ).toBeGreaterThan(0);
    expect(parseScriptSyntax("import x from './x.js';", { module: false }).length).toBeGreaterThan(
      0,
    );
    expect(
      parseScriptSyntax('async function f() { await Promise.resolve(1); }', { module: false }),
    ).toEqual([]);
  });

  it('detects module script open tags from type attributes', () => {
    expect(isModuleScriptOpenTag('<script type="module">')).toBe(true);
    expect(isModuleScriptOpenTag("<script type='Module' defer>")).toBe(true);
    expect(isModuleScriptOpenTag('<script type=module>')).toBe(true);
    expect(isModuleScriptOpenTag('<script type="text/javascript">')).toBe(false);
    expect(isModuleScriptOpenTag('<script>')).toBe(false);
    expect(isModuleScriptOpenTag('<script type="application/json">')).toBe(false);
    expect(isModuleScriptOpenTag('<script data-type="module">')).toBe(false);
    expect(isModuleScriptOpenTag('<script data-type="text/javascript" type="module" defer>')).toBe(
      true,
    );
    expect(isModuleScriptOpenTag('<script data-x=" type=module">')).toBe(false);
  });
});
