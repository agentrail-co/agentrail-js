import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  detectCliStartedBy,
  getCliMachineId,
  getCliTrustHeaders,
} from '../src/index.js';

it('detects an agent ahead of CI and distinguishes unattended scripts', () => {
  expect(detectCliStartedBy({ CODEX_THREAD_ID: 'example', CI: 'true' })).toBe(
    'agent',
  );
  expect(detectCliStartedBy({ GITHUB_ACTIONS: 'true' })).toBe('ci');
  expect(detectCliStartedBy({})).toBe(
    process.stdin.isTTY && process.stdout.isTTY ? 'terminal' : 'script',
  );
});

it('persists a private salt and produces different identifiers in separate config directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentrail-trust-'));
  try {
    const directory = join(root, 'first');
    const first = getCliMachineId(directory);
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(getCliTrustHeaders({ CI: 'true' }, directory)).toEqual({
      'X-Agentrail-CLI-Machine-Id': first,
      'X-Agentrail-CLI-Started-By': 'ci',
    });
    expect(getCliMachineId(join(root, 'second'))).not.toBe(first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
