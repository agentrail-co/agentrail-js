import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { arch, hostname, networkInterfaces } from 'node:os';

/**
 * The machine a CLI runs on, as Actor Trust reads it (the header's `mid`,
 * the event's `cli.machineId`): SHA-256 over a stable per-machine identifier
 * and the CLI's session scope, as 64 hex characters. The raw identifier never
 * leaves the process, two companies' CLIs never send one value, nothing is
 * written to disk, and no OS subprocess is spawned.
 *
 * On Linux and FreeBSD, the OS keeps a readable file (`/etc/machine-id`,
 * `/var/lib/dbus/machine-id`, or `/etc/hostid`). On macOS and Windows, a
 * deterministic host digest is derived in-process from `node:os` (hardware
 * MAC addresses, hostname, and architecture).
 */

/** What a system's machine id is written in: hex digits, and the dashes of a UUID. */
const SYSTEM_ID = /^[0-9a-f-]{16,64}$/iu;

function codeOf(error: unknown): string | undefined {
  return error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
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

/** In-process host identifier when the OS does not expose a machine-id file. */
function hostFallbackId(): string | undefined {
  const macs = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    if (entries === undefined) continue;
    for (const entry of entries) {
      if (
        !entry.internal &&
        entry.mac.length > 0 &&
        entry.mac !== '00:00:00:00:00:00'
      ) {
        macs.add(entry.mac.toLowerCase());
      }
    }
  }
  const host = hostname().trim().toLowerCase();
  if (macs.size === 0 && host.length === 0) return undefined;
  const parts = [...macs].sort();
  return createHash('sha256')
    .update(`${host}\0${arch()}\0${parts.join(',')}`)
    .digest('hex');
}

/** A stable identifier for this machine, read in-process without disk writes or subprocesses. */
export function systemMachineId(platform: NodeJS.Platform): string | undefined {
  switch (platform) {
    case 'linux':
      return (
        firstLine('/etc/machine-id') ??
        firstLine('/var/lib/dbus/machine-id') ??
        hostFallbackId()
      );
    case 'freebsd':
      return firstLine('/etc/hostid') ?? hostFallbackId();
    case 'darwin':
    case 'win32':
      return hostFallbackId();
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

/** The header's machine id for `systemId` and the CLI's scope; undefined for no id, or one that is invalid. */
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

/** This machine's id for the CLI's scope, without disk writes or subprocesses. */
export function machineIdOf(
  platform: NodeJS.Platform,
  scope: string,
): string | undefined {
  return scopedMachineId(systemMachineId(platform), scope);
}
