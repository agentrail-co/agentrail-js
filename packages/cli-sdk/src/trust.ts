import type { TrustCliStartedBy } from 'agentrail-core';

import { detectAgent, type Environment } from './agents.js';
import { detectCi } from './ci.js';
import { machineIdOf } from './machine.js';

export function detectCliStartedBy(
  env: Environment = process.env,
): TrustCliStartedBy {
  if (detectAgent(env) !== null) return 'agent';
  if (detectCi(env) !== null || env.CI === 'true' || env.CI === '1')
    return 'ci';
  return process.stdin.isTTY && process.stdout.isTTY ? 'terminal' : 'script';
}

/** Read a product-scoped machine hash without writing to disk. */
export function getCliMachineId(scope: string): string | undefined {
  if (scope.trim().length === 0)
    throw new TypeError('Agentrail requires a non-empty CLI machine scope.');
  return machineIdOf(process.platform, scope);
}

export interface CliTrustHeaderOptions {
  readonly scope: string;
  readonly env?: Environment;
}

export function getCliTrustHeaders({
  scope,
  env,
}: CliTrustHeaderOptions): Record<string, string> {
  const id = getCliMachineId(scope);
  return {
    'X-Agentrail-CLI-Started-By': detectCliStartedBy(env),
    ...(id === undefined ? {} : { 'X-Agentrail-CLI-Machine-Id': id }),
  };
}
