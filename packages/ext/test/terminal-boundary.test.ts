/**
 * S2/S17 boundary: one module owns terminal launch and control. Only the terminal service
 * (`terminal-runtime.ts`) may call the core's launch/control RPC methods; every other module
 * reaches a terminal through the service's control port.
 *
 * The scan is deliberately syntactic: it catches a regression where a subagent module imports a
 * client again and drives a pane directly, without trying to reimplement TypeScript's type checker.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC = resolve(repoRoot, 'packages/ext/src');

/** Core terminal launch, control and observation methods. Documents are not in this set. */
const TERMINAL_METHODS = [
  'run', 'send', 'keys', 'interrupt', 'kill', 'remove', 'waitTerminal',
  'machineExec', 'fileRead', 'fileWrite', 'fileEdit', 'putFile',
  'getTerminal', 'listTerminals', 'watchChildren', 'read', 'descendants',
  'placementLabels', 'setLabels',
] as const;

/** The one module allowed to call them, plus the transport that implements them. */
const ALLOWED = new Set(['terminal-runtime.ts', 'core-client.ts']);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

/** Strip line and block comments so prose naming a method is not a call. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

test('terminal boundary: only the terminal service calls core launch/control/observation methods', () => {
  const methods = TERMINAL_METHODS.join('|');
  // A receiver that is a core client: `client`, `h.client`, `deps.client`, `ctx.client`, or any
  // `*.client`. Calls on the service's control port use `control.<method>` and are not matched.
  const call = new RegExp(
    `(?:^|[^A-Za-z0-9_$])(?:[A-Za-z_$][\\w$]*\\.)*client\\s*\\.\\s*(${methods})\\s*\\(`,
    'g',
  );
  const violations: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const name = relative(SRC, file).replace(/\\/g, '/');
    if (ALLOWED.has(name)) continue;
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const match of text.matchAll(call)) {
      const before = text.slice(0, match.index ?? 0);
      const line = before.split('\n').length;
      violations.push(`${name}:${line} calls ${match[1]} on a core client`);
    }
  }
  assert.deepEqual(violations, [], `terminal launch/control bypasses the terminal service:\n${violations.join('\n')}`);
});
