import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The machine a CLI runs on, as Actor Trust reads it (the header's `mid`,
 * the event's `cli.machineId`): SHA-256 over the id the operating system
 * already keeps for the machine and the CLI's session scope, as 64 hex
 * characters. The system's id never leaves the process, two companies' CLIs
 * never send one value, and nothing is written to the machine.
 *
 * The system's id: `/etc/machine-id` (systemd's, or D-Bus's copy) on Linux,
 * `/etc/hostid` on FreeBSD, the `IOPlatformUUID` macOS reports through
 * `ioreg`, and Windows's `MachineGuid`. No maintained package reads these
 * for every platform (`node-machine-id`, the one in wide use, was last
 * published in 2019, and hashes without a scope), so they are read here.
 */

/** The longest a system command may take before the header goes without the id. */
const COMMAND_TIMEOUT_MS = 1_000;

/** What a system's machine id is written in: hex digits, and the dashes of a UUID. */
const SYSTEM_ID = /^[0-9a-f-]{16,64}$/u;

/** A machine id this SDK could not read where the system keeps one. */
export class MachineIdError extends Error {
  override readonly name = 'AgentrailMachineIdError';
}

function codeOf(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** A file's first line; undefined where there is no such file or it may not be read. */
function firstLine(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').split('\n')[0];
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM')
      return undefined;
    throw error;
  }
}

/** A system command's output; undefined, and told, where it did not run or answer in time. */
function output(
  command: string,
  args: readonly string[],
  report: (error: Error) => void,
): string | undefined {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch (error) {
    // Not there, not allowed, too slow, or it failed: the CLI goes on.
    if (!(error instanceof Error)) throw error;
    report(
      new MachineIdError(
        `Could not read the machine id with ${command}; the header goes without it.`,
        { cause: error },
      ),
    );
    return undefined;
  }
}

/** The id the operating system keeps for this machine, as it gives it; undefined where it keeps none this reads. */
export function systemMachineId(
  platform: NodeJS.Platform,
  report: (error: Error) => void,
): string | undefined {
  switch (platform) {
    case 'linux':
      return (
        firstLine('/etc/machine-id') ?? firstLine('/var/lib/dbus/machine-id')
      );
    case 'freebsd':
      return firstLine('/etc/hostid');
    case 'darwin':
      return /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]+)"/u.exec(
        output(
          '/usr/sbin/ioreg',
          ['-rd1', '-c', 'IOPlatformExpertDevice'],
          report,
        ) ?? '',
      )?.[1];
    case 'win32':
      return /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]+)/u.exec(
        output(
          'reg',
          [
            'query',
            'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography',
            '/v',
            'MachineGuid',
          ],
          report,
        ) ?? '',
      )?.[1];
    case 'aix':
    case 'android':
    case 'haiku':
    case 'openbsd':
    case 'sunos':
    case 'cygwin':
    case 'netbsd':
      return undefined;
  }
}

/** The header's machine id for `systemId` and the CLI's scope; undefined for no id, or one that is no system's. */
export function scopedMachineId(
  systemId: string | undefined,
  scope: string,
): string | undefined {
  const normalized = systemId?.trim().toLowerCase();
  if (normalized === undefined || !SYSTEM_ID.test(normalized)) return undefined;
  return createHash('sha256')
    .update(`agentrail-cli-machine\0${scope}\0${normalized}`)
    .digest('hex');
}

/** This machine's id for the CLI's scope, read from the system; undefined where it keeps none. */
export function machineIdOf(
  platform: NodeJS.Platform,
  scope: string,
  report: (error: Error) => void,
): string | undefined {
  return scopedMachineId(systemMachineId(platform, report), scope);
}
