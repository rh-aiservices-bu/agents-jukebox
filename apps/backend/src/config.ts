import { readFileSync } from 'node:fs';

export interface BackendConfig {
  gateway: string; // OPENSHELL_GATEWAY, required, e.g. https://127.0.0.1:18080
  clientCert: Buffer; // OPENSHELL_CLIENT_CERT — PEM file PATH, read to Buffer
  clientKey: Buffer; // OPENSHELL_CLIENT_KEY — PEM file PATH, read to Buffer
  caCert?: Buffer; // OPENSHELL_CA_CERT — optional PEM file PATH
  workspace: string; // OPENSHELL_WORKSPACE, default 'default'
  cloneTemplate: string; // OPENSHELL_CLONE_TEMPLATE, default 'repos-clone'
  gitProviderName: string; // GIT_PROVIDER_NAME, required — provider NAME only, never material
  reposRoot: string; // REPOS_ROOT, default '/sandbox/repos' — same root #22's list route scans
  port: number; // PORT, default 3000
}

function requiredEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`required environment variable ${name} is missing or empty`);
  }
  return value;
}

function readPemFile(env: Record<string, string | undefined>, name: string): Buffer | undefined {
  const path = env[name];
  if (path === undefined || path.trim().length === 0) {
    return undefined;
  }
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`${name} file ${path} is not readable: ${(err as Error).message}`);
  }
  if (content.trim().length === 0) {
    throw new Error(`${name} file ${path} is empty`);
  }
  return Buffer.from(content);
}

export function loadConfig(env: Record<string, string | undefined>): BackendConfig {
  const portRaw = env.PORT ?? '3000';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT value ${portRaw} is not a valid port number`);
  }

  const clientCert = readPemFile(env, 'OPENSHELL_CLIENT_CERT');
  const clientKey = readPemFile(env, 'OPENSHELL_CLIENT_KEY');
  if (clientCert === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_CERT is missing or empty');
  }
  if (clientKey === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_KEY is missing or empty');
  }

  return {
    gateway: requiredEnv(env, 'OPENSHELL_GATEWAY'),
    clientCert,
    clientKey,
    caCert: readPemFile(env, 'OPENSHELL_CA_CERT'),
    workspace: env.OPENSHELL_WORKSPACE ?? 'default',
    cloneTemplate: env.OPENSHELL_CLONE_TEMPLATE ?? 'repos-clone',
    gitProviderName: requiredEnv(env, 'GIT_PROVIDER_NAME'),
    reposRoot: env.REPOS_ROOT ?? '/sandbox/repos',
    port,
  };
}
