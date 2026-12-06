import { describe, expect, it } from 'vitest';
import {
  detectCliStartedBy,
  getCliMachineId,
  getCliTrustHeaders,
} from '../src/index.js';

describe('CLI trust headers', () => {
  it('detects an agent ahead of CI and distinguishes unattended scripts', () => {
    expect(detectCliStartedBy({ CODEX_THREAD_ID: 'example', CI: 'true' })).toBe(
      'agent',
    );
    expect(detectCliStartedBy({ GITHUB_ACTIONS: 'true' })).toBe('ci');
    expect(detectCliStartedBy({})).toBe(
      process.stdin.isTTY && process.stdout.isTTY ? 'terminal' : 'script',
    );
  });

  it('returns a stable, product-scoped machine ID', () => {
    const first = getCliMachineId('example-cli');
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      getCliTrustHeaders({ scope: 'example-cli', env: { CI: 'true' } }),
    ).toEqual({
      'X-Agentrail-CLI-Machine-Id': first,
      'X-Agentrail-CLI-Started-By': 'ci',
    });
    expect(getCliMachineId('other-cli')).not.toBe(first);
  });
});
