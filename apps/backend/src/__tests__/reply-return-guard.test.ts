// #632 — Fastify runs the handler after an async hook or handler that only
// calls `reply.send()` whenever an onSend hook waits. Every async function must
// `return reply…send(…)` and, after awaiting `authenticate`/`requireAdmin`,
// `return reply` when `reply.sent`. Flags a bare `reply.send`, `redirect`,
// `sendFile` or `callNotFound`. Ceiling: matches the identifier `reply` only
// and does not follow helpers that send; their callers are covered by the
// runtime tests in auth-refusal-return.test.ts, app-proxy.test.ts and
// agent-routes.test.ts (`ensureAgentPvc`).
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('..', import.meta.url));
// Helpers that send and return to a caller that returns the reply.
const ALLOWED = new Set(['agents/routes.ts#ensureAgentPvc', 'apps/proxy.ts#forwardHttp']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

function enclosingAsync(node: ts.Node): ts.SignatureDeclaration | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined && !ts.isFunctionLike(current)) current = current.parent;
  if (current === undefined) return undefined;
  const flags = ts.getCombinedModifierFlags(current as ts.Declaration);
  return (flags & ts.ModifierFlags.Async) !== 0 ? current : undefined;
}

function functionName(fn: ts.SignatureDeclaration): string {
  if (fn.name !== undefined) return fn.name.getText();
  const parent = fn.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
    return parent.name.getText();
  }
  return '<anonymous>';
}

const SENDING_METHODS = new Set(['send', 'redirect', 'sendFile', 'callNotFound']);

function isBareSend(node: ts.Node): boolean {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return false;
  const callee = node.expression.expression;
  if (!ts.isPropertyAccessExpression(callee) || !SENDING_METHODS.has(callee.name.text))
    return false;
  let root: ts.Expression = callee;
  while (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root)) root = root.expression;
  return ts.isIdentifier(root) && root.text === 'reply';
}

function isBareReturn(node: ts.Statement): boolean {
  if (ts.isReturnStatement(node)) return node.expression === undefined;
  const [only] = ts.isBlock(node) ? node.statements : [];
  return (
    ts.isBlock(node) && node.statements.length === 1 && only !== undefined && isBareReturn(only)
  );
}

function isSentCheckReturningNothing(node: ts.Node): boolean {
  return (
    ts.isIfStatement(node) &&
    node.expression.getText() === 'reply.sent' &&
    isBareReturn(node.thenStatement)
  );
}

it('no async function in the backend sends a reply without returning it (#632)', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node): void => {
      if (isBareSend(node) || isSentCheckReturningNothing(node)) {
        const fn = enclosingAsync(node);
        if (fn !== undefined) {
          const key = `${relative(SRC, file)}#${functionName(fn)}`;
          if (!ALLOWED.has(key)) {
            const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
            offenders.push(`${key}:${line}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(offenders).toEqual([]);
});
