const MAX_EXPRESSION_CHARS = 16_000;
const MAX_AST_DEPTH = 64;
const MAX_AST_NODES = 2_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OFF_ALIASES = new Set(['off', 'disabled', 'none']);
const CANONICAL_OFF_LEVEL = 'none';
/**
 * Raw request-body fields a `reasoningParamMap` is allowed to set. Provider options are
 * passed through by `@ai-sdk/openai-compatible` into the chat-completions body, so allowing
 * arbitrary keys would let a stored mapping override `model`, `max_tokens`, `response_format`,
 * `temperature`, etc. and bypass route/cost/output-budget invariants.
 */
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'thinking',
  'enable_thinking',
  'reasoning_effort',
  'reasoning',
  'reasoning_split',
  'output_config',
  'generationConfig',
]);

type LiteralValue = string | number | boolean | null;

type ExpressionNode =
  | { readonly kind: 'literal'; readonly value: LiteralValue }
  | { readonly kind: 'variable'; readonly name: string }
  | { readonly kind: 'object'; readonly entries: readonly ObjectEntry[] }
  | { readonly kind: 'array'; readonly items: readonly ExpressionNode[] }
  | { readonly kind: 'unary'; readonly operand: ExpressionNode }
  | {
      readonly kind: 'binary';
      readonly operator: '==' | '!=' | '&&' | '||';
      readonly left: ExpressionNode;
      readonly right: ExpressionNode;
    }
  | {
      readonly kind: 'ternary';
      readonly test: ExpressionNode;
      readonly consequent: ExpressionNode;
      readonly alternate: ExpressionNode;
    };

interface ObjectEntry {
  readonly key: string;
  readonly value: ExpressionNode;
}

class ReasoningMapSyntaxError extends Error {}

class ReasoningMapParser {
  private pos = 0;
  private nodes = 0;

  constructor(private readonly source: string) {}

  parse(): ExpressionNode {
    const node = this.parseExpression(0);
    this.skipWhitespace();
    if (this.pos !== this.source.length) {
      throw new ReasoningMapSyntaxError(`Unexpected token at position ${this.pos}`);
    }
    return node;
  }

  private guardDepth(depth: number): void {
    if (depth > MAX_AST_DEPTH) {
      throw new ReasoningMapSyntaxError('Reasoning parameter map is nested too deeply');
    }
  }

  private noteNode<T extends ExpressionNode>(node: T): T {
    this.nodes += 1;
    if (this.nodes > MAX_AST_NODES) {
      throw new ReasoningMapSyntaxError('Reasoning parameter map has too many nodes');
    }
    return node;
  }

  private parseExpression(depth: number): ExpressionNode {
    this.guardDepth(depth);
    return this.parseTernary(depth);
  }

  private parseTernary(depth: number): ExpressionNode {
    const test = this.parseOr(depth);
    this.skipWhitespace();
    if (!this.consume('?')) return test;
    const consequent = this.parseExpression(depth + 1);
    this.skipWhitespace();
    if (!this.consume(':')) {
      throw new ReasoningMapSyntaxError(`Expected ":" at position ${this.pos}`);
    }
    const alternate = this.parseExpression(depth + 1);
    return this.noteNode({ kind: 'ternary', test, consequent, alternate });
  }

  private parseOr(depth: number): ExpressionNode {
    let left = this.parseAnd(depth);
    for (;;) {
      this.skipWhitespace();
      if (!this.consume('||')) return left;
      const right = this.parseAnd(depth);
      left = this.noteNode({ kind: 'binary', operator: '||', left, right });
    }
  }

  private parseAnd(depth: number): ExpressionNode {
    let left = this.parseEquality(depth);
    for (;;) {
      this.skipWhitespace();
      if (!this.consume('&&')) return left;
      const right = this.parseEquality(depth);
      left = this.noteNode({ kind: 'binary', operator: '&&', left, right });
    }
  }

  private parseEquality(depth: number): ExpressionNode {
    let left = this.parseUnary(depth);
    for (;;) {
      this.skipWhitespace();
      if (this.consume('==')) {
        left = this.noteNode({
          kind: 'binary',
          operator: '==',
          left,
          right: this.parseUnary(depth),
        });
        continue;
      }
      if (this.consume('!=')) {
        left = this.noteNode({
          kind: 'binary',
          operator: '!=',
          left,
          right: this.parseUnary(depth),
        });
        continue;
      }
      return left;
    }
  }

  private parseUnary(depth: number): ExpressionNode {
    this.skipWhitespace();
    if (this.peek() === '!' && this.peek(1) !== '=') {
      this.pos += 1;
      return this.noteNode({ kind: 'unary', operand: this.parseUnary(depth + 1) });
    }
    return this.parsePrimary(depth);
  }

  private parsePrimary(depth: number): ExpressionNode {
    this.skipWhitespace();
    const ch = this.peek();
    if (ch === '') {
      throw new ReasoningMapSyntaxError('Unexpected end of reasoning parameter map');
    }
    if (ch === '{') return this.parseObject(depth);
    if (ch === '[') return this.parseArray(depth);
    if (ch === '(') {
      this.pos += 1;
      const inner = this.parseExpression(depth + 1);
      this.skipWhitespace();
      if (!this.consume(')')) {
        throw new ReasoningMapSyntaxError(`Expected ")" at position ${this.pos}`);
      }
      return inner;
    }
    if (ch === '"' || ch === "'") {
      return this.noteNode({ kind: 'literal', value: this.parseString() });
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      return this.noteNode({ kind: 'literal', value: this.parseNumber() });
    }
    const identifier = this.parseIdentifier();
    if (identifier === 'true') return this.noteNode({ kind: 'literal', value: true });
    if (identifier === 'false') return this.noteNode({ kind: 'literal', value: false });
    if (identifier === 'null') return this.noteNode({ kind: 'literal', value: null });
    return this.noteNode({ kind: 'variable', name: identifier });
  }

  private parseObject(depth: number): ExpressionNode {
    this.pos += 1; // {
    const entries: ObjectEntry[] = [];
    for (;;) {
      this.skipWhitespace();
      if (this.consume('}')) return this.noteNode({ kind: 'object', entries });
      const ch = this.peek();
      if (ch === '"' || ch === "'") {
        entries.push({ key: this.parseString(), value: this.parseObjectValue(depth) });
      } else {
        entries.push({ key: this.parseIdentifier(), value: this.parseObjectValue(depth) });
      }
      this.skipWhitespace();
      if (this.consume(',')) {
        this.skipWhitespace();
        if (this.consume('}')) return this.noteNode({ kind: 'object', entries });
        continue;
      }
      if (this.consume('}')) return this.noteNode({ kind: 'object', entries });
      throw new ReasoningMapSyntaxError(`Expected "," or "}" at position ${this.pos}`);
    }
  }

  private parseObjectValue(depth: number): ExpressionNode {
    this.skipWhitespace();
    if (!this.consume(':')) {
      throw new ReasoningMapSyntaxError(`Expected ":" at position ${this.pos}`);
    }
    return this.parseExpression(depth + 1);
  }

  private parseArray(depth: number): ExpressionNode {
    this.pos += 1; // [
    const items: ExpressionNode[] = [];
    for (;;) {
      this.skipWhitespace();
      if (this.consume(']')) return this.noteNode({ kind: 'array', items });
      items.push(this.parseExpression(depth + 1));
      this.skipWhitespace();
      if (this.consume(',')) {
        this.skipWhitespace();
        if (this.consume(']')) return this.noteNode({ kind: 'array', items });
        continue;
      }
      if (this.consume(']')) return this.noteNode({ kind: 'array', items });
      throw new ReasoningMapSyntaxError(`Expected "," or "]" at position ${this.pos}`);
    }
  }

  private parseIdentifier(): string {
    this.skipWhitespace();
    const start = this.pos;
    const ch = this.peek();
    if (!/[A-Za-z_$]/.test(ch)) {
      throw new ReasoningMapSyntaxError(`Expected identifier at position ${this.pos}`);
    }
    this.pos += 1;
    while (this.pos < this.source.length && /[A-Za-z0-9_$]/.test(this.source[this.pos] ?? '')) {
      this.pos += 1;
    }
    return this.source.slice(start, this.pos);
  }

  private parseString(): string {
    const quote = this.peek();
    this.pos += 1;
    let out = '';
    while (this.pos < this.source.length) {
      const ch = this.source[this.pos]!;
      this.pos += 1;
      if (ch === quote) return out;
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      const escape = this.source[this.pos];
      if (escape === undefined) break;
      this.pos += 1;
      switch (escape) {
        case '"':
          out += '"';
          break;
        case "'":
          out += "'";
          break;
        case '\\':
          out += '\\';
          break;
        case '/':
          out += '/';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'u': {
          const hex = this.source.slice(this.pos, this.pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new ReasoningMapSyntaxError(`Invalid unicode escape at position ${this.pos}`);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          this.pos += 4;
          break;
        }
        default:
          throw new ReasoningMapSyntaxError(`Invalid escape at position ${this.pos}`);
      }
    }
    throw new ReasoningMapSyntaxError('Unterminated string literal');
  }

  private parseNumber(): number {
    const rest = this.source.slice(this.pos);
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
    if (!match) {
      throw new ReasoningMapSyntaxError(`Invalid number at position ${this.pos}`);
    }
    this.pos += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) {
      throw new ReasoningMapSyntaxError('Non-finite numbers are not allowed');
    }
    return value;
  }

  private skipWhitespace(): void {
    while (this.pos < this.source.length && /\s/.test(this.source[this.pos] ?? '')) {
      this.pos += 1;
    }
  }

  private peek(offset = 0): string {
    return this.source[this.pos + offset] ?? '';
  }

  private consume(token: string): boolean {
    if (!this.source.startsWith(token, this.pos)) return false;
    this.pos += token.length;
    return true;
  }
}

function normalizedComparable(value: unknown): unknown {
  if (typeof value === 'string' && OFF_ALIASES.has(value)) return 'disabled';
  return value;
}

function evaluateNode(node: ExpressionNode, variables: Readonly<Record<string, unknown>>): unknown {
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'variable':
      if (!Object.prototype.hasOwnProperty.call(variables, node.name)) {
        throw new ReasoningMapSyntaxError(`Unknown variable "${node.name}"`);
      }
      return variables[node.name];
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const entry of node.entries) {
        if (FORBIDDEN_KEYS.has(entry.key)) continue;
        out[entry.key] = evaluateNode(entry.value, variables);
      }
      return out;
    }
    case 'array':
      return node.items.map((item) => evaluateNode(item, variables));
    case 'unary':
      return !evaluateNode(node.operand, variables);
    case 'binary': {
      if (node.operator === '&&') {
        return (
          Boolean(evaluateNode(node.left, variables)) &&
          Boolean(evaluateNode(node.right, variables))
        );
      }
      if (node.operator === '||') {
        return (
          Boolean(evaluateNode(node.left, variables)) ||
          Boolean(evaluateNode(node.right, variables))
        );
      }
      const left = normalizedComparable(evaluateNode(node.left, variables));
      const right = normalizedComparable(evaluateNode(node.right, variables));
      return node.operator === '==' ? left === right : left !== right;
    }
    case 'ternary':
      return evaluateNode(node.test, variables)
        ? evaluateNode(node.consequent, variables)
        : evaluateNode(node.alternate, variables);
  }
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new ReasoningMapSyntaxError('Non-finite values are not allowed');
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      out[key] = sanitizeJsonValue(item);
    }
    return out;
  }
  throw new ReasoningMapSyntaxError('Unsupported value in reasoning parameter map');
}

/**
 * Evaluates the small declarative `reasoningParamMap` expression language used by model
 * catalog entries (object literals, ternaries, `&&`/`||`/`==`/`!=`, and `reasoningLevel`).
 * This is a bounded interpreter with no `eval`/`new Function`; invalid input fails closed
 * (`undefined`) so a malformed user mapping can never corrupt provider requests.
 */
const MAX_PARSE_CACHE_ENTRIES = 256;
const astCache = new Map<string, ExpressionNode | null>();

function parseCached(expression: string): ExpressionNode | null {
  const cached = astCache.get(expression);
  if (cached !== undefined) return cached;
  let ast: ExpressionNode | null;
  try {
    ast = new ReasoningMapParser(expression).parse();
  } catch {
    ast = null;
  }
  if (astCache.size >= MAX_PARSE_CACHE_ENTRIES) {
    const oldest = astCache.keys().next().value;
    if (oldest !== undefined) astCache.delete(oldest);
  }
  astCache.set(expression, ast);
  return ast;
}

export const REASONING_PARAM_MAP_CACHE_LIMIT = MAX_PARSE_CACHE_ENTRIES;

export function reasoningParamMapCacheSize(): number {
  return astCache.size;
}

export function clearReasoningParamMapCache(): void {
  astCache.clear();
}

export interface ReasoningParamMapOptions {
  /** Model-declared off alias (`disabled`/`none`/`off`) used for direct interval values. */
  readonly offAlias?: string | undefined;
}

export function evaluateReasoningParamMap(
  expression: string,
  reasoningLevel: string,
  options: ReasoningParamMapOptions = {},
): Record<string, unknown> | undefined {
  if (expression.length > MAX_EXPRESSION_CHARS) return undefined;
  try {
    const ast = parseCached(expression);
    if (ast === null) return undefined;
    const offAlias =
      options.offAlias !== undefined && OFF_ALIASES.has(options.offAlias)
        ? options.offAlias
        : CANONICAL_OFF_LEVEL;
    const normalizedLevel = OFF_ALIASES.has(reasoningLevel) ? offAlias : reasoningLevel;
    const value = evaluateNode(ast, { reasoningLevel: normalizedLevel });
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) return undefined;
    }
    const cleaned = sanitizeJsonValue(value);
    if (cleaned === null || typeof cleaned !== 'object' || Array.isArray(cleaned)) return undefined;
    return cleaned as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
