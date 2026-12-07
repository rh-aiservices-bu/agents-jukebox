import { describe, expect, it } from 'vitest';

import {
  HARNESS_INTERFACES,
  HARNESS_SERVICE_NAME_PATTERN,
  hasControlChar,
  isChatCatalogDeclared,
  isExposureDeclared,
  isHarnessInterface,
  isValidSessionCommand,
} from '../index.js';

describe('hasControlChar', () => {
  it('accepts empty and plain ASCII text', () => {
    expect(hasControlChar('')).toBe(false);
    expect(hasControlChar('abc')).toBe(false);
  });

  it('rejects C0 controls and DEL', () => {
    expect(hasControlChar('\x00')).toBe(true);
    expect(hasControlChar('\x1f')).toBe(true);
    expect(hasControlChar('\x7f')).toBe(true);
    expect(hasControlChar('a\tb')).toBe(true);
  });

  it('accepts C1 controls — the presence parser owns that stricter variant', () => {
    // NEL and APC: C1 belongs to agents/presence/parser.ts, not this helper.
    expect(hasControlChar('\u0085')).toBe(false);
    expect(hasControlChar('\u009f')).toBe(false);
  });

  it('accepts non-ASCII text, including astral characters', () => {
    expect(hasControlChar('é')).toBe(false);
    expect(hasControlChar('😀')).toBe(false);
  });
});

// #322 — the gateway routing label caps a sandbox service name at 19
// characters; the console rule is the intersection and must not accept a
// value that fails at the agent's first start.
describe('exposure service name', () => {
  it('accepts a 19-character lowercase DNS label and rejects 20', () => {
    expect(HARNESS_SERVICE_NAME_PATTERN.test('a'.repeat(19))).toBe(true);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('a'.repeat(20))).toBe(false);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('web-2')).toBe(true);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('Web')).toBe(false);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('-web')).toBe(false);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('web-')).toBe(false);
  });

  it('a 20-character legacy name declares no exposure (degrades, never fails at start)', () => {
    expect(isExposureDeclared({ exposedPort: 8080, serviceName: 'a'.repeat(20) })).toBe(false);
    expect(isExposureDeclared({ exposedPort: 8080, serviceName: 'a'.repeat(19) })).toBe(true);
  });
});

// #354 — the session command's dedicated token grammar and bounds (the DB
// columns are unbounded text[]; the write path enforces this predicate).
describe('isValidSessionCommand', () => {
  it('accepts bare words and flags with an optional value', () => {
    expect(isValidSessionCommand(['opencode', 'acp'])).toBe(true);
    expect(isValidSessionCommand(['--model', 'x'])).toBe(true);
    expect(isValidSessionCommand(['--flag=value'])).toBe(true);
    expect(isValidSessionCommand(['-x'])).toBe(true);
    // #351's pattern is a deliberate superset of the spec's grammar.
    expect(isValidSessionCommand(['a/b', 'm@2024:1'])).toBe(true);
  });

  it('bounds tokens and the row', () => {
    expect(isValidSessionCommand(Array.from({ length: 8 }, () => 'a'))).toBe(true);
    expect(isValidSessionCommand(Array.from({ length: 9 }, () => 'a'))).toBe(false);
    expect(isValidSessionCommand(['a'.repeat(64)])).toBe(true);
    expect(isValidSessionCommand(['a'.repeat(65)])).toBe(false);
    // 4 tokens x 64 bytes = 256 (the row bound), 257 is over.
    expect(isValidSessionCommand(Array.from({ length: 4 }, () => 'a'.repeat(64)))).toBe(true);
    expect(
      isValidSessionCommand([...Array.from({ length: 3 }, () => 'a'.repeat(64)), 'a'.repeat(65)]),
    ).toBe(false);
  });

  it('rejects shell metacharacters, empty entries and non-arrays', () => {
    for (const bad of ['a b', 'a;b', 'a|b', '$HOME', '`id`', "'x'", '"x"', 'name=value', '']) {
      expect(isValidSessionCommand([bad])).toBe(false);
    }
    expect(isValidSessionCommand([])).toBe(false);
    expect(isValidSessionCommand('opencode acp')).toBe(false);
    expect(isValidSessionCommand(null)).toBe(false);
  });
});

describe('isChatCatalogDeclared', () => {
  it('is true only for chat + a bounded valid command', () => {
    expect(
      isChatCatalogDeclared({
        interfaces: ['terminal', 'chat'],
        sessionCommand: ['opencode', 'acp'],
      }),
    ).toBe(true);
    expect(isChatCatalogDeclared({ interfaces: ['terminal'], sessionCommand: ['opencode'] })).toBe(
      false,
    );
    // #378 — the hmbox row's declaration is a valid chat surface.
    expect(
      isChatCatalogDeclared({
        interfaces: ['terminal', 'chat'],
        sessionCommand: ['/usr/local/bin/hmbox-session'],
      }),
    ).toBe(true);
    expect(isChatCatalogDeclared({ interfaces: ['chat'], sessionCommand: [] })).toBe(false);
    expect(isChatCatalogDeclared({ interfaces: ['chat'], sessionCommand: ['a;b'] })).toBe(false);
    expect(
      isChatCatalogDeclared({
        interfaces: ['chat'],
        sessionCommand: Array.from({ length: 9 }, () => 'a'),
      }),
    ).toBe(false);
  });
});

describe('harness interfaces', () => {
  it('accepts exactly chat, terminal and web', () => {
    for (const value of HARNESS_INTERFACES) {
      expect(isHarnessInterface(value)).toBe(true);
    }
    expect(isHarnessInterface('web')).toBe(true);
    expect(isHarnessInterface('foo')).toBe(false);
    expect(isHarnessInterface('CHAT')).toBe(false);
    expect(isHarnessInterface(null)).toBe(false);
  });
});
