import { randomBytes } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { TrustCliStartedBy } from 'agentrail-core';

import { detectAgent, type Environment } from './agents.js';
import { detectCi } from './ci.js';
import { scopedMachineId, systemMachineId } from './machine.js';

export function detectCliStartedBy(
  env: Environment = process.env,
): TrustCliStartedBy {
  if (detectAgent(env) !== null) return 'agent';
  if (detectCi(env) !== null || env.CI === 'true' || env.CI === '1')
    return 'ci';
  return process.stdin.isTTY && process.stdout.isTTY ? 'terminal' : 'script';
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function saltOf(directory: string): string {
  const path = join(directory, 'machine-salt');
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(directory, '.machine-'));
  try {
    const candidate = join(temporary, 'salt');
    writeFileSync(candidate, randomBytes(32).toString('hex'), { mode: 0o600 });
    try {
      linkSync(candidate, path);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    return readFileSync(path, 'utf8');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Return a machine fingerprint salted with a private, persistent per-user value. */
export function getCliMachineId(
  directory = join(
    process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
    'agentrail',
  ),
): string | undefined {
  const systemId = systemMachineId(process.platform);
  if (systemId === undefined) return undefined;
  const salt = saltOf(directory);
  if (!/^[a-f0-9]{64}$/u.test(salt))
    throw new Error('Invalid Agentrail machine salt.');
  return scopedMachineId(systemId, salt);
}

export function getCliTrustHeaders(
  env?: Environment,
  directory?: string,
): Record<string, string> {
  const id = getCliMachineId(directory);
  return {
    'X-Agentrail-CLI-Started-By': detectCliStartedBy(env),
    ...(id === undefined ? {} : { 'X-Agentrail-CLI-Machine-Id': id }),
  };
}
