// #365 (M25 25.2) — offering definition validation.
//
// The fixtures are the Record Store v0.2 `examples/` copied verbatim (they are
// fictional: nothing here fetches, builds or deploys what they name). Every
// negative asserts the named refusal rule; rules the vendored schema enforces
// are refused as `schema` and the schemas README records that mapping.

import { readFileSync } from 'node:fs';

import type { Offering, OfferingCatalog, OfferingRule } from '@agents-jukebox/shared';
import { describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';

import { loadOfferingSchemas } from '../offerings/schemas.js';
import { DEFAULT_OFFERING_MAX_DOCUMENT_BYTES, OfferingError } from '../offerings/types.js';
import {
  inputPatternChoicePoints,
  isSafeInputPattern,
  unsupportedOfferingRequirements,
  validateCatalogDocument,
  validateOfferingDocument,
  validateSupportedRequirements,
} from '../offerings/validate.js';

const MAX_BYTES = DEFAULT_OFFERING_MAX_DOCUMENT_BYTES;

const EXAMPLES = [
  { directory: 'coding-assistant', id: 'paul', version: '1.3.1' },
  { directory: 'data-analysis-assistant', id: 'ringo', version: '1.1.1' },
  { directory: 'research-assistant', id: 'george', version: '1.2.1' },
] as const;

function fixture(relative: string): string {
  return readFileSync(new URL(`./fixtures/offerings/${relative}`, import.meta.url), 'utf8');
}

function offeringText(example: (typeof EXAMPLES)[number]): string {
  return fixture(`${example.directory}/agent.yaml`);
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`fixture is missing item ${index}`);
  }
  return item;
}

function mutateOffering(text: string, change: (offering: Offering) => void): string {
  const offering = parse(text) as Offering;
  change(offering);
  return stringify(offering);
}

function mutateCatalog(text: string, change: (catalog: OfferingCatalog) => void): string {
  const catalog = parse(text) as OfferingCatalog;
  change(catalog);
  return stringify(catalog);
}

function refusal(run: () => unknown): OfferingError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OfferingError);
    return error as OfferingError;
  }
  throw new Error('expected the offering to be refused');
}

function expectRules(run: () => unknown, rules: OfferingRule[]): void {
  const error = refusal(run);
  expect(error.code).toBe('offering_invalid');
  for (const rule of rules) {
    expect(error.rules).toContain(rule);
  }
}

describe('valid offering documents', () => {
  it('the three Record Store example offerings validate with their catalogue identity', () => {
    for (const example of EXAMPLES) {
      const offering = validateOfferingDocument(offeringText(example), {
        maxBytes: MAX_BYTES,
        expected: { id: example.id, version: example.version },
      });
      expect(offering.metadata.id).toBe(example.id);
      expect(offering.release.version).toBe(example.version);
      expect(offering.apiVersion).toBe('record-store/v1alpha2');
    }
  });

  it('a document supplied without an expected identity still validates', () => {
    const text = offeringText(EXAMPLES[0]);
    const offering = validateOfferingDocument(text, { maxBytes: MAX_BYTES });
    expect(offering.metadata.id).toBe('paul');
  });

  it('a live catalogue validates and keeps its entries', () => {
    const catalog = validateCatalogDocument(
      mutateCatalog(fixture('catalog.yaml'), (value) => {
        value.mode = 'live';
      }),
      { maxBytes: MAX_BYTES },
    );
    expect(catalog.mode).toBe('live');
    expect(catalog.offerings.map((entry) => entry.id)).toEqual(['george', 'paul', 'ringo']);
  });
});

describe('header and schema refusals', () => {
  it('refuses the example catalogue mode', () => {
    expectRules(
      () => validateCatalogDocument(fixture('catalog.yaml'), { maxBytes: MAX_BYTES }),
      ['catalog_mode_example'],
    );
  });

  it('refuses a duplicate catalogue offering id', () => {
    const text = mutateCatalog(fixture('catalog.yaml'), (catalog) => {
      catalog.mode = 'live';
      const copy = structuredClone(at(catalog.offerings, 0));
      copy.source.path = 'examples/offerings/duplicate/agent.yaml';
      catalog.offerings.push(copy);
    });
    expectRules(
      () => validateCatalogDocument(text, { maxBytes: MAX_BYTES }),
      ['catalog_id_duplicate'],
    );
  });

  it('refuses an unknown apiVersion (a v0.1 definition is not read as v0.2)', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      Object.assign(offering, { apiVersion: 'record-store/v1alpha1' });
    });
    expectRules(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }), ['api_version']);
  });

  it('refuses an unknown kind', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      Object.assign(offering, { kind: 'AgentCatalog' });
    });
    expectRules(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }), ['kind']);
  });

  it('refuses an unknown top-level key', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      Object.assign(offering, { vulnerabilityScan: 'required' });
    });
    expectRules(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }), ['schema']);
  });

  it('refuses a readWrite path of / and a relative policy path (schema rules)', () => {
    for (const change of [
      (offering: Offering) => {
        offering.openshell.policy.filesystem.readWrite.push('/');
      },
      (offering: Offering) => {
        offering.openshell.policy.filesystem.readOnly.push('relative/path');
      },
    ]) {
      const text = mutateOffering(offeringText(EXAMPLES[0]), change);
      expectRules(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }), ['schema']);
    }
  });
});

describe('cross-field refusals', () => {
  it('refuses an id that does not match the reference', () => {
    expectRules(
      () =>
        validateOfferingDocument(offeringText(EXAMPLES[0]), {
          maxBytes: MAX_BYTES,
          expected: { id: 'george', version: '1.3.1' },
        }),
      ['id_mismatch'],
    );
  });

  it('refuses a version that does not match the reference', () => {
    expectRules(
      () =>
        validateOfferingDocument(offeringText(EXAMPLES[0]), {
          maxBytes: MAX_BYTES,
          expected: { id: 'paul', version: '9.9.9' },
        }),
      ['version_mismatch'],
    );
  });

  it('refuses duplicate connection ids', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      at(offering.configuration.connections, 1).id = at(offering.configuration.connections, 0).id;
    });
    expectRules(
      () => validateOfferingDocument(text, { maxBytes: MAX_BYTES }),
      ['connection_id_duplicate'],
    );
  });

  it('refuses duplicate skill ids', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      at(offering.contents.skills, 1).id = at(offering.contents.skills, 0).id;
    });
    expectRules(
      () => validateOfferingDocument(text, { maxBytes: MAX_BYTES }),
      ['skill_id_duplicate'],
    );
  });

  it('refuses a primary interface that is not in the supported list', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      offering.runtime.interface.primary = 'terminal';
      offering.runtime.interface.supported = ['chat'];
    });
    expectRules(
      () => validateOfferingDocument(text, { maxBytes: MAX_BYTES }),
      ['interface_primary'],
    );
  });

  it('refuses more than 256 policy paths across both lists', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      for (let index = 0; index < 249; index += 1) {
        offering.openshell.policy.filesystem.readOnly.push(`/tmp/extra-${index}`);
      }
    });
    expectRules(
      () => validateOfferingDocument(text, { maxBytes: MAX_BYTES }),
      ['policy_path_count'],
    );
  });

  it('refuses a policy path duplicated across readOnly and readWrite', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      offering.openshell.policy.filesystem.readOnly.push(
        at(offering.openshell.policy.filesystem.readWrite, 0),
      );
    });
    expectRules(
      () => validateOfferingDocument(text, { maxBytes: MAX_BYTES }),
      ['policy_path_duplicate'],
    );
  });

  it('refuses a required input that is not a declared property', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      offering.configuration.inputSchema.required.push('notDeclared');
    });
    expectRules(
      () => validateOfferingDocument(text, { maxBytes: MAX_BYTES }),
      ['input_schema_required'],
    );
  });

  it('refuses a default that does not validate against its property schema', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      const goal = offering.configuration.inputSchema.properties.goal;
      if (goal === undefined) {
        throw new Error('fixture is missing the goal input');
      }
      goal.default = 'an-unlisted-goal';
    });
    expectRules(
      () => validateOfferingDocument(text, { maxBytes: MAX_BYTES }),
      ['input_schema_default'],
    );
  });

  it('refuses an embedded input schema that does not compile', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      const goal = offering.configuration.inputSchema.properties.goal;
      if (goal === undefined) {
        throw new Error('fixture is missing the goal input');
      }
      // Inside the safe subset (our scanner accepts it), but not valid regex.
      goal.pattern = 'a{2,1}';
    });
    expectRules(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }), ['input_schema']);
  });

  it('names every contract rule even when the schema refuses the document first', () => {
    // These shapes are also enforced by the vendored schema; the pre-schema
    // contract scan keeps the named rules reachable and tested, so a future
    // schema refresh that relaxes one still refuses the document by name.
    const cases: Array<{ rule: OfferingRule; change: (offering: Offering) => void }> = [
      {
        rule: 'model_connection',
        change: (offering) => {
          at(offering.configuration.connections, 0).kind = 'tool';
        },
      },
      {
        rule: 'connection_binding_ref',
        change: (offering) => {
          delete at(offering.configuration.connections, 1).bindingRef;
        },
      },
      {
        rule: 'allowed_hosts',
        change: (offering) => {
          offering.configuration.defaults.allowedHosts = ['*.example.com'];
        },
      },
      {
        rule: 'network_policies',
        change: (offering) => {
          Object.assign(offering.openshell.policy, { networkPolicies: { allow: [] } });
        },
      },
      {
        rule: 'policy_path',
        change: (offering) => {
          offering.openshell.policy.filesystem.readOnly.push('relative/path');
        },
      },
    ];
    for (const testCase of cases) {
      const text = mutateOffering(offeringText(EXAMPLES[0]), testCase.change);
      const error = refusal(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }));
      expect(error.code).toBe('offering_invalid');
      expect(error.rules).toContain(testCase.rule);
      expect(error.rules).toContain('schema');
    }
  });
});

describe('task-input regex safety', () => {
  it('accepts the contract examples and simple linear patterns', () => {
    for (const pattern of [
      '^https://',
      '^[a-z0-9-]+$',
      '\\d{1,3}',
      '(ab)+$',
      'colou?r',
      `^${'a?'.repeat(16)}b$`,
    ]) {
      expect(isSafeInputPattern(pattern), pattern).toBe(true);
    }
  });

  it('refuses catastrophic or unsupported constructs', () => {
    for (const pattern of [
      '(a+)+$',
      '(a|aa)+$',
      '(?=x)',
      '(?<name>x)',
      '(?>x)',
      '\\1',
      '\\k<name>',
      'a{10000}',
      '[',
      `^${'a?'.repeat(17)}b$`,
      `^${'a?'.repeat(125)}b$`,
      '^(a|a)',
      '^(a|a)'.repeat(25),
      '^(a|a)'.repeat(42),
      'a{1,}',
      'x'.repeat(257),
    ]) {
      expect(isSafeInputPattern(pattern), pattern).toBe(false);
    }
  });

  it("refuses the reviewer's alternation chains with a long default", () => {
    for (const repetitions of [25, 42]) {
      const pattern = '^(a|a)'.repeat(repetitions);
      expect(isSafeInputPattern(pattern)).toBe(false);
      const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
        offering.configuration.inputSchema.properties.x = {
          type: 'string',
          pattern,
          default: `${'a'.repeat(2047)}!`,
        };
      });
      const error = refusal(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }));
      expect(error.code).toBe('offering_invalid');
      expect(error.rules).toEqual(['unsafe_pattern']);
    }
  });

  it('bounds the choice points of group-free optional chains', () => {
    expect(inputPatternChoicePoints(`^${'a?'.repeat(16)}b$`)).toBe(16);
    expect(inputPatternChoicePoints(`^${'a?'.repeat(17)}b$`)).toBe(17);
    expect(inputPatternChoicePoints('a{1,3}')).toBe(2);
    expect(inputPatternChoicePoints('a{2}')).toBe(0);
  });

  it("refuses the reviewer's 26-optional chain with a 2047-char default", () => {
    const pattern = `^${'a?'.repeat(26)}b$`;
    expect(isSafeInputPattern(pattern)).toBe(false);
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      offering.configuration.inputSchema.properties.x = {
        type: 'string',
        pattern,
        default: `${'a'.repeat(2047)}!`,
      };
    });
    const error = refusal(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }));
    expect(error.code).toBe('offering_invalid');
    expect(error.rules).toEqual(['unsafe_pattern']);
  });

  it('caps a pattern-matched default at 256 chars and the summed work at 1M', () => {
    const pattern = `^${'a?'.repeat(16)}b$`;
    const tooLong = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      offering.configuration.inputSchema.properties.x = {
        type: 'string',
        pattern,
        default: 'a'.repeat(257),
      };
    });
    expectRules(
      () => validateOfferingDocument(tooLong, { maxBytes: MAX_BYTES }),
      ['input_schema_default'],
    );

    const tooMuchWork = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      offering.configuration.inputSchema.properties.x = {
        type: 'string',
        pattern,
        default: 'a'.repeat(100),
      };
    });
    expectRules(
      () => validateOfferingDocument(tooMuchWork, { maxBytes: MAX_BYTES }),
      ['input_schema_default'],
    );
  });

  it('refuses a catastrophic embedded pattern before compiling or matching it', () => {
    const text = mutateOffering(offeringText(EXAMPLES[0]), (offering) => {
      offering.configuration.inputSchema.properties.x = {
        type: 'string',
        pattern: '(a+)+$',
        default: `${'a'.repeat(60)}!`,
      };
    });
    const error = refusal(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }));
    expect(error.code).toBe('offering_invalid');
    expect(error.rules).toEqual(['unsafe_pattern']);
  });
});

describe('safe parsing bounds', () => {
  it('refuses a document over the configured byte cap before parsing', () => {
    const oversized = `${offeringText(EXAMPLES[0])}\n# ${'x'.repeat(2048)}`;
    expectRules(
      () => validateOfferingDocument(oversized, { maxBytes: 1024 }),
      ['document_too_large'],
    );
  });

  it('refuses an anchor bomb instead of expanding it', () => {
    const aliases = Array.from({ length: 101 }, () => '*a').join(', ');
    const bomb = `apiVersion: record-store/v1alpha2\nkind: AgentOffering\na: &a {k: v}\nb: [${aliases}]\n`;
    expectRules(() => validateOfferingDocument(bomb, { maxBytes: MAX_BYTES }), ['yaml']);
  });

  it('refuses an unknown YAML tag silently and without document text', () => {
    const sentinel = 'leaked-tag-sentinel';
    const text = `${offeringText(EXAMPLES[0])}\nx: !!unknown ${sentinel}\n`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const error = refusal(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }));
      expect(error.code).toBe('offering_invalid');
      expect(error.rules).toEqual(['yaml']);
      expect(error.message).toBe('offering document uses unsupported YAML constructs');
      expect(error.message).not.toContain('!!unknown');
      expect(error.message).not.toContain(sentinel);
      // The library's tag warning quotes the document; none of it may be
      // printed (invariant 3) or returned.
      expect(warn).not.toHaveBeenCalled();
      for (const call of stderr.mock.calls) {
        const rendered = call.map((part) => String(part)).join(' ');
        expect(rendered).not.toContain('!!unknown');
        expect(rendered).not.toContain(sentinel);
      }
    } finally {
      warn.mockRestore();
      stderr.mockRestore();
    }
  });

  it('refuses a duplicate key (strict YAML)', () => {
    const text = `${offeringText(EXAMPLES[0])}\nmetadata:\n  id: paul\n`;
    expectRules(() => validateOfferingDocument(text, { maxBytes: MAX_BYTES }), ['yaml']);
  });

  it('refuses a document that is not a mapping', () => {
    expectRules(
      () => validateOfferingDocument('- just\n- a list\n', { maxBytes: MAX_BYTES }),
      ['schema'],
    );
  });
});

describe('deployment support', () => {
  const offering = (): Offering =>
    validateOfferingDocument(offeringText(EXAMPLES[0]), { maxBytes: MAX_BYTES });

  it('names every unsupported requirement with its value', () => {
    const missing = unsupportedOfferingRequirements(offering(), {
      harnesses: ['ccbox'],
      interfaces: ['chat'],
    });
    expect(missing).toEqual([
      { requirement: 'runtime.harness', value: 'ocbox' },
      { requirement: 'runtime.interface.supported', value: 'terminal' },
    ]);
  });

  it('throws offering_unsupported with the first named requirement', () => {
    let error: OfferingError | undefined;
    try {
      validateSupportedRequirements(offering(), {
        harnesses: ['ccbox'],
        interfaces: ['chat', 'terminal'],
      });
    } catch (caught) {
      error = caught as OfferingError;
    }
    expect(error).toBeInstanceOf(OfferingError);
    expect(error?.code).toBe('offering_unsupported');
    expect(error?.requirement).toBe('runtime.harness');
    expect(error?.value).toBe('ocbox');
  });

  it('accepts a fully supported offering', () => {
    expect(() =>
      validateSupportedRequirements(offering(), {
        harnesses: ['ocbox'],
        interfaces: ['chat', 'terminal'],
      }),
    ).not.toThrow();
  });
});

describe('vendored schemas', () => {
  it('loads and compiles all four schemas', () => {
    const { validate } = loadOfferingSchemas();
    expect(Object.keys(validate).sort()).toEqual([
      'agent',
      'catalog',
      'provisioning-request',
      'provisioning-response',
    ]);
  });

  it('does not grow the shared schema validator across repeated validations', () => {
    const { ajv } = loadOfferingSchemas();
    // Ajv does not type its compile cache; reading the internal Map proves the
    // per-document embedded schemas compile on a throwaway instance.
    const compileCache = (ajv as unknown as { _cache: Map<unknown, unknown> })._cache;
    const before = compileCache.size;
    for (let index = 0; index < 20; index += 1) {
      validateOfferingDocument(offeringText(EXAMPLES[0]), { maxBytes: MAX_BYTES });
    }
    expect(compileCache.size).toBe(before);
  });

  it('validates the Record Store provisioning request and response examples', () => {
    const { validate } = loadOfferingSchemas();
    expect(validate['provisioning-request'](parse(fixture('provisioning-request.yaml')))).toBe(
      true,
    );
    expect(validate['provisioning-response'](parse(fixture('provisioning-response.yaml')))).toBe(
      true,
    );
  });

  it('resolves the request schema reference to the agent schema by $id', () => {
    const { ajv } = loadOfferingSchemas();
    const request = parse(fixture('provisioning-request.yaml')) as Record<string, unknown>;
    expect(ajv.validate('urn:record-store:provisioning-request', request)).toBe(true);
    expect(ajv.validate('urn:record-store:agent', parse(offeringText(EXAMPLES[0])))).toBe(true);
  });
});
