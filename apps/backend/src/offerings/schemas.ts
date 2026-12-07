// The vendored Record Store schemas (#365, M25 25.2).
//
// Copied verbatim from `rh-aiservices-bu/record-store` at the commit recorded
// in `schemas/README.md` and validated as JSON Schema draft 2020-12 at first
// use. The files are read from disk — not imported — because `tsc` does not
// copy JSON into `dist/`; the package build copies `src/offerings/schemas/`
// beside the compiled module (the migrations pattern). A missing or broken
// schema fails at boot, never at the first request.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Ajv2020, type AnySchemaObject, type ValidateFunction } from 'ajv/dist/2020.js';
import * as ajvFormats from 'ajv-formats';

// ajv-formats ships an ESM-style `export default` inside a CommonJS package;
// under NodeNext TypeScript types the default import as the module namespace.
// Node's CJS interop binds the real plugin function (verified against
// dist/index.js `exports.default`), and this one boundary gives it its type.
type AddFormats = (ajv: Ajv2020, options?: ajvFormats.FormatsPluginOptions) => void;
const addFormatsModule = ajvFormats as unknown as { default: AddFormats };
const addFormats = addFormatsModule.default;

export const OFFERING_SCHEMA_FILES = {
  agent: 'agent.schema.json',
  catalog: 'catalog.schema.json',
  'provisioning-request': 'provisioning-request.schema.json',
  'provisioning-response': 'provisioning-response.schema.json',
} as const;

export type OfferingSchemaName = keyof typeof OFFERING_SCHEMA_FILES;

const SCHEMA_IDS: Record<OfferingSchemaName, string> = {
  agent: 'urn:record-store:agent',
  catalog: 'urn:record-store:catalog',
  'provisioning-request': 'urn:record-store:provisioning-request',
  'provisioning-response': 'urn:record-store:provisioning-response',
};

export interface OfferingSchemaSet {
  ajv: Ajv2020;
  validate: Record<OfferingSchemaName, ValidateFunction>;
}

/** The vendored schema directory, beside the running module (src or dist). */
export function offeringSchemaDirectory(): URL {
  return new URL('./schemas/', import.meta.url);
}

let loaded: OfferingSchemaSet | undefined;

/**
 * One fresh Ajv for a single validation's embedded task-input schemas.
 * Ajv's compile cache is keyed by schema object identity, and a document's
 * `configuration.inputSchema` is a new object on every request; compiling
 * those on the shared schema instance would grow its cache without bound.
 * The per-validation instance is discarded when the validation ends.
 *
 * `strict` keeps a typo in a future schema refresh from passing silently;
 * `strictTypes`/`strictRequired` are off because the vendored v0.2 agent
 * schema uses `contains` inside an `if` without repeating `type: "array"`,
 * and `required: ["web"]` in a `then` without a matching `properties` — both
 * warnings about a schema we must not edit.
 */
export function createOfferingValidatorAjv(): Ajv2020 {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    strictTypes: false,
    strictRequired: false,
  });
  addFormats(ajv);
  return ajv;
}

/** Compile the four schemas once per process; fail loud if any is unusable. */
export function loadOfferingSchemas(): OfferingSchemaSet {
  if (loaded !== undefined) {
    return loaded;
  }
  // One instance so the provisioning schemas' `urn:record-store:agent` ref
  // resolves to the vendored agent schema by `$id`; `addSchema` validates
  // every schema against draft 2020-12 by default.
  const ajv = createOfferingValidatorAjv();

  const directory = offeringSchemaDirectory();
  for (const name of Object.keys(OFFERING_SCHEMA_FILES) as OfferingSchemaName[]) {
    const file = OFFERING_SCHEMA_FILES[name];
    const path = fileURLToPath(new URL(file, directory));
    let schema: unknown;
    try {
      schema = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    } catch {
      throw new Error(`offering schema ${file} is missing or not valid JSON`);
    }
    if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
      throw new Error(`offering schema ${file} is not a JSON object`);
    }
    if (!('$id' in schema) || schema.$id !== SCHEMA_IDS[name]) {
      throw new Error(`offering schema ${file} has an unexpected $id`);
    }
    // ajv re-checks the document on addSchema; this cast only bridges the
    // generic `object` from JSON.parse to ajv's schema parameter type.
    const schemaObject = schema as AnySchemaObject;
    ajv.addSchema(schemaObject);
  }

  const validate = {} as Record<OfferingSchemaName, ValidateFunction>;
  for (const name of Object.keys(OFFERING_SCHEMA_FILES) as OfferingSchemaName[]) {
    const compiled = ajv.getSchema(SCHEMA_IDS[name]);
    if (compiled === undefined) {
      throw new Error(`offering schema ${OFFERING_SCHEMA_FILES[name]} did not compile`);
    }
    validate[name] = compiled;
  }

  loaded = { ajv, validate };
  return loaded;
}
