type Token =
  | { readonly type: 'ident'; readonly value: string }
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'number'; readonly value: number }
  | { readonly type: 'op'; readonly value: string }
  | { readonly type: 'punct'; readonly value: string };

type AstNode =
  | { readonly kind: 'literal'; readonly value: unknown }
  | { readonly kind: 'ident'; readonly name: string }
  | { readonly kind: 'list'; readonly items: readonly AstNode[] }
  | { readonly kind: 'member'; readonly target: AstNode; readonly prop: string }
  | {
      readonly kind: 'call';
      readonly callee: AstNode;
      readonly args: readonly AstNode[];
    }
  | { readonly kind: 'unary'; readonly op: '!' | '-'; readonly operand: AstNode }
  | {
      readonly kind: 'binary';
      readonly op: '&&' | '||' | '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in';
      readonly left: AstNode;
      readonly right: AstNode;
    };

const MAX_REGEX_LENGTH = 160;

export class CelSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CelSyntaxError';
  }
}

export function tokenizeCel(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    const two = input.slice(i, i + 2);
    if (
      two === '&&' ||
      two === '||' ||
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>='
    ) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }

    if (ch === '!' || ch === '<' || ch === '>') {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }

    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === ',' || ch === '.') {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let str = '';
      let closed = false;
      while (i < input.length) {
        const cur = input[i]!;
        if (cur === '\\') {
          const next = input[i + 1];
          if (next === undefined) {
            throw new CelSyntaxError('Unterminated escape sequence in string literal');
          }
          if (next === 'n') str += '\n';
          else if (next === 't') str += '\t';
          else if (next === 'r') str += '\r';
          else str += next;
          i += 2;
          continue;
        }
        if (cur === quote) {
          closed = true;
          i += 1;
          break;
        }
        str += cur;
        i += 1;
      }
      if (!closed) {
        throw new CelSyntaxError('Unterminated string literal');
      }
      tokens.push({ type: 'string', value: str });
      continue;
    }

    if (
      /[0-9]/.test(ch) ||
      (ch === '-' && /[0-9]/.test(input[i + 1] ?? '') && tokens.at(-1)?.type !== 'ident')
    ) {
      let end = i + (ch === '-' ? 1 : 0);
      let seenDot = false;
      while (end < input.length) {
        const c = input[end]!;
        if (c === '.' && !seenDot && /[0-9]/.test(input[end + 1] ?? '')) {
          seenDot = true;
          end += 1;
        } else if (/[0-9]/.test(c)) {
          end += 1;
        } else {
          break;
        }
      }
      const num = Number(input.slice(i, end));
      if (!Number.isFinite(num)) {
        throw new CelSyntaxError(`Invalid number literal: ${input.slice(i, end)}`);
      }
      tokens.push({ type: 'number', value: num });
      i = end;
      continue;
    }

    if (ch === '-') {
      tokens.push({ type: 'op', value: '-' });
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < input.length && /[A-Za-z0-9_]/.test(input[end]!)) {
        end += 1;
      }
      const word = input.slice(i, end);
      if (word === 'in') {
        tokens.push({ type: 'op', value: 'in' });
      } else {
        tokens.push({ type: 'ident', value: word });
      }
      i = end;
      continue;
    }

    throw new CelSyntaxError(`Unexpected character "${ch}" at index ${i}`);
  }

  return tokens;
}

class CelParser {
  private pos = 0;
  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    const tok = this.tokens[this.pos];
    if (!tok) {
      throw new CelSyntaxError('Unexpected end of expression');
    }
    this.pos += 1;
    return tok;
  }

  private matchPunct(val: string): boolean {
    const tok = this.peek();
    if (tok?.type === 'punct' && tok.value === val) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private matchOp(ops: readonly string[]): string | null {
    const tok = this.peek();
    if (tok?.type === 'op' && ops.includes(tok.value)) {
      this.pos += 1;
      return tok.value;
    }
    return null;
  }

  parse(): AstNode {
    const node = this.parseOr();
    if (this.pos < this.tokens.length) {
      throw new CelSyntaxError(`Unexpected token: ${JSON.stringify(this.tokens[this.pos])}`);
    }
    return node;
  }

  private parseOr(): AstNode {
    let left = this.parseAnd();
    while (this.matchOp(['||'])) {
      const right = this.parseAnd();
      left = { kind: 'binary', op: '||', left, right };
    }
    return left;
  }

  private parseAnd(): AstNode {
    let left = this.parseEquality();
    while (this.matchOp(['&&'])) {
      const right = this.parseEquality();
      left = { kind: 'binary', op: '&&', left, right };
    }
    return left;
  }

  private parseEquality(): AstNode {
    let left = this.parseRelational();
    for (;;) {
      const op = this.matchOp(['==', '!=']);
      if (!op) break;
      const right = this.parseRelational();
      left = { kind: 'binary', op: op as '==' | '!=', left, right };
    }
    return left;
  }

  private parseRelational(): AstNode {
    let left = this.parseUnary();
    for (;;) {
      const op = this.matchOp(['<', '<=', '>', '>=', 'in']);
      if (!op) break;
      const right = this.parseUnary();
      left = {
        kind: 'binary',
        op: op as '<' | '<=' | '>' | '>=' | 'in',
        left,
        right,
      };
    }
    return left;
  }

  private parseUnary(): AstNode {
    const op = this.matchOp(['!', '-']);
    if (op) {
      return { kind: 'unary', op: op as '!' | '-', operand: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): AstNode {
    let node = this.parsePrimary();
    for (;;) {
      if (this.matchPunct('.')) {
        const propTok = this.consume();
        if (propTok.type !== 'ident') {
          throw new CelSyntaxError('Expected property identifier after "."');
        }
        node = { kind: 'member', target: node, prop: propTok.value };
        continue;
      }
      if (this.matchPunct('(')) {
        const args: AstNode[] = [];
        if (!this.matchPunct(')')) {
          do {
            args.push(this.parseOr());
          } while (this.matchPunct(','));
          if (!this.matchPunct(')')) {
            throw new CelSyntaxError('Expected closing ")" in call expression');
          }
        }
        node = { kind: 'call', callee: node, args };
        continue;
      }
      break;
    }
    return node;
  }

  private parsePrimary(): AstNode {
    const tok = this.consume();
    if (tok.type === 'string' || tok.type === 'number') {
      return { kind: 'literal', value: tok.value };
    }
    if (tok.type === 'ident') {
      if (tok.value === 'true') return { kind: 'literal', value: true };
      if (tok.value === 'false') return { kind: 'literal', value: false };
      if (tok.value === 'null') return { kind: 'literal', value: null };
      return { kind: 'ident', name: tok.value };
    }
    if (tok.type === 'punct' && tok.value === '(') {
      const expr = this.parseOr();
      if (!this.matchPunct(')')) {
        throw new CelSyntaxError('Expected closing ")"');
      }
      return expr;
    }
    if (tok.type === 'punct' && tok.value === '[') {
      const items: AstNode[] = [];
      if (!this.matchPunct(']')) {
        do {
          items.push(this.parseOr());
        } while (this.matchPunct(','));
        if (!this.matchPunct(']')) {
          throw new CelSyntaxError('Expected closing "]" in list literal');
        }
      }
      return { kind: 'list', items };
    }
    throw new CelSyntaxError(`Unexpected token in primary position: ${JSON.stringify(tok)}`);
  }
}

function isSafePattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_REGEX_LENGTH) {
    return false;
  }
  // Reject nested quantifiers to guard against catastrophic backtracking.
  if (/(\+|\*|\})\)[+*?]/.test(pattern)) {
    return false;
  }
  return true;
}

function evalNode(node: AstNode, ctx: Readonly<Record<string, unknown>>): unknown {
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'ident':
      return Object.hasOwn(ctx, node.name) ? ctx[node.name] : undefined;
    case 'list':
      return node.items.map((item) => evalNode(item, ctx));
    case 'member': {
      const target = evalNode(node.target, ctx);
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        const rec = target as Record<string, unknown>;
        return Object.hasOwn(rec, node.prop) ? rec[node.prop] : undefined;
      }
      return undefined;
    }
    case 'unary': {
      const val = evalNode(node.operand, ctx);
      if (node.op === '!') return !val;
      return typeof val === 'number' ? -val : NaN;
    }
    case 'binary': {
      if (node.op === '&&') {
        return Boolean(evalNode(node.left, ctx)) && Boolean(evalNode(node.right, ctx));
      }
      if (node.op === '||') {
        return Boolean(evalNode(node.left, ctx)) || Boolean(evalNode(node.right, ctx));
      }
      const left = evalNode(node.left, ctx);
      const right = evalNode(node.right, ctx);
      switch (node.op) {
        case '==':
          return left === right;
        case '!=':
          return left !== right;
        case '<':
          return typeof left === 'number' && typeof right === 'number' && left < right;
        case '<=':
          return typeof left === 'number' && typeof right === 'number' && left <= right;
        case '>':
          return typeof left === 'number' && typeof right === 'number' && left > right;
        case '>=':
          return typeof left === 'number' && typeof right === 'number' && left >= right;
        case 'in': {
          if (Array.isArray(right)) return right.includes(left);
          if (typeof right === 'string' && typeof left === 'string') return right.includes(left);
          return false;
        }
        default:
          return false;
      }
    }
    case 'call': {
      if (node.callee.kind === 'ident') {
        const fn = node.callee.name;
        if (fn === 'has') {
          if (node.args.length !== 1) return false;
          const arg = node.args[0]!;
          return evalNode(arg, ctx) !== undefined && evalNode(arg, ctx) !== null;
        }
        if (fn === 'size') {
          if (node.args.length !== 1) return 0;
          const val = evalNode(node.args[0]!, ctx);
          if (typeof val === 'string' || Array.isArray(val)) return val.length;
          if (val && typeof val === 'object') return Object.keys(val).length;
          return 0;
        }
        throw new CelSyntaxError(`Unsupported global CEL function: ${fn}`);
      }

      if (node.callee.kind === 'member') {
        const receiver = evalNode(node.callee.target, ctx);
        const method = node.callee.prop;
        const argVal = node.args.length > 0 ? evalNode(node.args[0]!, ctx) : undefined;

        if (method === 'startsWith') {
          return typeof receiver === 'string' && typeof argVal === 'string'
            ? receiver.toLowerCase().startsWith(argVal.toLowerCase())
            : false;
        }
        if (method === 'endsWith') {
          return typeof receiver === 'string' && typeof argVal === 'string'
            ? receiver.toLowerCase().endsWith(argVal.toLowerCase())
            : false;
        }
        if (method === 'contains') {
          return typeof receiver === 'string' && typeof argVal === 'string'
            ? receiver.toLowerCase().includes(argVal.toLowerCase())
            : false;
        }
        if (method === 'matches') {
          if (typeof receiver !== 'string' || typeof argVal !== 'string') return false;
          if (!isSafePattern(argVal)) return false;
          try {
            return new RegExp(argVal, 'i').test(receiver);
          } catch {
            return false;
          }
        }
        throw new CelSyntaxError(`Unsupported CEL method: .${method}()`);
      }

      throw new CelSyntaxError('Invalid CEL call target');
    }
  }
}

const astCache = new Map<string, AstNode>();

/**
 * Evaluates a safe deterministic Restricted CEL expression against a plain object context.
 * Never invokes `eval` or `new Function`.
 */
export function evaluateCelExpression(
  expression: string,
  context: Readonly<Record<string, unknown>>,
): boolean {
  const trimmed = expression.trim();
  if (!trimmed) return true;

  let ast = astCache.get(trimmed);
  if (!ast) {
    const tokens = tokenizeCel(trimmed);
    ast = new CelParser(tokens).parse();
    astCache.set(trimmed, ast);
  }
  return Boolean(evalNode(ast, context));
}

export function validateCelExpression(expression: string): {
  readonly valid: boolean;
  readonly error?: string | undefined;
} {
  try {
    const trimmed = expression.trim();
    if (!trimmed) return { valid: true };
    const tokens = tokenizeCel(trimmed);
    new CelParser(tokens).parse();
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Invalid CEL expression',
    };
  }
}
