// #382 (M27 27.5) — the in-repository data-analysis example offering.
//
// Anti-rot tests for `examples/offerings/data-analysis/`: the real validator
// and deployment acceptance checks, every declared path and SKILL.md
// frontmatter, and the software-manifest/Containerfile agreement. Offline;
// no fetch, no build, no cluster.

import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { validateOfferingImage } from '../offerings/accept.js';
import { createOfferings } from '../offerings/index.js';
import { DEFAULT_OFFERINGS_CONFIG } from '../offerings/types.js';
import { unsupportedOfferingRequirements } from '../offerings/validate.js';
import { composeAgentPolicy } from '../policy/filesystem.js';
import { validateOfferingBaseline } from '../policy/offering-baseline.js';

const ROOT = new URL('../../../../', import.meta.url);

function read(path: string): string {
  return readFileSync(new URL(path, ROOT), 'utf8');
}

function frontmatter(text: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (match === null) {
    throw new Error('SKILL.md has no YAML frontmatter');
  }
  return parse(match[1] as string) as Record<string, unknown>;
}

describe('#382 data-analysis example offering', () => {
  it('the data-analysis example validates and keeps its release contract', async () => {
    const offerings = createOfferings(DEFAULT_OFFERINGS_CONFIG);
    const text = read('examples/offerings/data-analysis/agent.yaml');
    const { offering, provenance } = await offerings.resolveOffering({ document: text });

    expect(offering.metadata).toEqual({
      id: 'data-analysis',
      name: 'Data Analysis',
      role: 'Data Analysis Assistant',
      maintainerTeam: 'data-and-analytics',
    });
    expect(offering.release.version).toBe('1.0.0');
    expect(offering.runtime.harness).toBe('hmbox');
    expect(offering.runtime.interface).toEqual({ primary: 'chat', supported: ['chat'] });

    // No network opening: the only egress is the console-composed model rule.
    expect(offering.openshell.policy.networkPolicies).toEqual({});
    expect(offering.configuration.defaults.allowedHosts).toEqual([]);
    expect(offering.configuration.allowAdditionalHostRequests).toBe(false);

    // One organization model connection, no personal credential.
    expect(offering.configuration.connections).toHaveLength(1);
    const connection = offering.configuration.connections.at(0);
    expect(connection).toMatchObject({
      id: 'model',
      kind: 'model',
      source: 'organization',
      bindingRef: 'org-model-default',
      required: true,
    });
    expect(offering.configuration.connections.some((entry) => entry.source === 'user')).toBe(false);

    const version = read('images/hmbox/version').trim();
    const imagePattern = new RegExp(
      `^quay\\.io/rh-aiservices-bu/agents-jukebox-images/hmbox:${version.replaceAll('.', '\\.')}-[a-z0-9._-]+@sha256:[0-9a-f]{64}$`,
    );
    expect(offering.runtime.image).toMatch(imagePattern);
    expect(() =>
      validateOfferingImage(offering.runtime.image, DEFAULT_OFFERINGS_CONFIG.approvedRegistries),
    ).not.toThrow();
    expect(
      unsupportedOfferingRequirements(offering, {
        harnesses: ['hmbox'],
        interfaces: ['chat'],
      }),
    ).toEqual([]);
    expect(() =>
      validateOfferingBaseline(offering.openshell.policy, composeAgentPolicy({})),
    ).not.toThrow();

    expect(provenance.image).toBe(offering.runtime.image);
    expect(provenance.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(provenance.skillRevisions).toHaveLength(2);
    expect(provenance.skillRevisions.map((skill) => skill.id)).toEqual([
      'tabular-analysis',
      'analysis-report',
    ]);
    for (const skill of provenance.skillRevisions) {
      expect(skill.revision).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it('every declared path and skill file exists in the repository', async () => {
    const offerings = createOfferings(DEFAULT_OFFERINGS_CONFIG);
    const { offering } = await offerings.resolveOffering({
      document: read('examples/offerings/data-analysis/agent.yaml'),
    });

    const declared = [
      offering.contents.instructions,
      offering.build.containerfile,
      offering.build.softwareManifest,
      'examples/offerings/data-analysis/README.md',
      'examples/offerings/data-analysis/sample-sales.csv',
    ];
    for (const path of declared) {
      expect(existsSync(new URL(path, ROOT)), path).toBe(true);
    }

    const scriptBySkill: Record<string, string> = {
      'tabular-analysis': 'profile.py',
      'analysis-report': 'build_report.py',
    };
    for (const skill of offering.contents.skills) {
      const base = skill.source.directory;
      expect(existsSync(new URL(`${base}/SKILL.md`, ROOT)), `${base}/SKILL.md`).toBe(true);
      const script = scriptBySkill[skill.id];
      if (script === undefined) {
        throw new Error(`unexpected skill id in the example: ${skill.id}`);
      }
      expect(existsSync(new URL(`${base}/scripts/${script}`, ROOT)), script).toBe(true);

      const document = frontmatter(readFileSync(new URL(`${base}/SKILL.md`, ROOT), 'utf8'));
      expect(document.name).toBe(skill.id);
      expect(document.version).toBe(skill.version);
      expect(typeof document.description).toBe('string');
      expect((document.description as string).trim().length).toBeGreaterThan(0);
    }
  });

  it('the image manifest agrees with the Containerfile pins', () => {
    const manifest = parse(read('images/hmbox/software.lock.yaml')) as {
      baseImage: string;
      packages: Array<{ name: string; version: string }>;
    };
    expect(manifest.baseImage).toMatch(
      /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+:[a-z0-9._-]+@sha256:[0-9a-f]{64}$/,
    );

    const containerfile = read('images/hmbox/Containerfile');
    const versionOf = new Map(manifest.packages.map((entry) => [entry.name, entry.version]));
    for (const name of ['pandas', 'numpy', 'matplotlib', 'openpyxl']) {
      const version = versionOf.get(name);
      if (version === undefined) {
        throw new Error(`software.lock.yaml is missing ${name}`);
      }
      expect(containerfile).toContain(`"${name}==${version}"`);
    }
    expect(versionOf.get('hermes-agent')).toBe(read('images/hmbox/version').trim());
  });
});
