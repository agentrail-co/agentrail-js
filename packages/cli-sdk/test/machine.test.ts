import { describe, expect, it } from 'vitest';

import {
  machineIdOf,
  scopedMachineId,
  systemMachineId,
} from '../src/machine.js';

import {
  instrument,
  plainEnvironment,
  startApi,
  temporaryFolder,
} from './support/api.js';

const SYSTEM_ID = '4C4C4544-0042-3510-8051-B4C04F4E4D32';

describe('the machine id', () => {
  // Fails if someone sends the system's id as it is, or unscoped: it would
  // leave the machine, and two companies' CLIs would send one value that
  // matches the same machine across them.
  it('is a hash of the system’s id and the CLI’s scope', () => {
    const acme = scopedMachineId(SYSTEM_ID, 'acme');
    expect(acme).toMatch(/^[0-9a-f]{64}$/u);
    expect(scopedMachineId(SYSTEM_ID.toLowerCase(), 'acme')).toBe(acme);
    expect(scopedMachineId(SYSTEM_ID, 'globex')).not.toBe(acme);
    expect(acme).not.toContain(SYSTEM_ID.toLowerCase().replaceAll('-', ''));
    expect(scopedMachineId('', 'acme')).toBeUndefined();
    expect(scopedMachineId('not an id', 'acme')).toBeUndefined();
  });

  // Fails if someone stops putting the machine id on the header: the edge
  // and the server SDKs would have none to give Actor Trust.
  it('goes on every request a run makes, where the system keeps one', async () => {
    const api = await startApi();
    const sdk = instrument({
      name: 'acme',
      origins: [api.origin],
      env: plainEnvironment(temporaryFolder()),
    });
    await fetch(`${api.origin}/v1`);
    sdk.close();
    const errors: Error[] = [];
    const expected = machineIdOf(process.platform, 'acme', (error) => {
      errors.push(error);
    });
    expect(errors).toEqual([]);
    expect(api.headers()[0]?.machineId).toBe(expected);
    // On the machines this runs on (Linux CI, macOS), the system keeps one.
    expect(systemMachineId(process.platform, () => undefined)).toBeDefined();
  });
});
