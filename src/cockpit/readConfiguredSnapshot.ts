import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  evaluateActiveWriters,
  type SnapshotDirectoryReadResult,
} from '../core/cockpit/readSnapshotDirectory';
import {
  readStatuslineSnapshotCandidate,
  type StatuslineSnapshotReadResult,
} from '../core/cockpit/readStatuslineSnapshot';
import type {
  DirectoryFailure,
  DirectoryScan,
  SnapshotMetadata,
} from '../core/cockpit/scanSnapshotDirectory';
import type { IdHasher } from '../security/IdHasher';
import { OVERSIZE, readSnapshotBody, type SnapshotBody, scanOnDisk } from './snapshotDisk';

export type DirectoryObservation = {
  mode: 'directory';
  historical?: number;
  futureDated?: number;
} & (
  | SnapshotDirectoryReadResult
  | { status: DirectoryFailure | 'snapshot_too_large'; presence?: number; candidate?: never }
);

export type SnapshotObservation =
  | DirectoryObservation
  | ({ mode: 'file' } & (
      | StatuslineSnapshotReadResult
      | { status: 'snapshot_too_large'; candidate?: never }
    ));

export async function readScannedDirectory(
  scan: DirectoryScan,
  read: (entry: SnapshotMetadata & { name: string }) => Promise<SnapshotBody>,
  hasher: IdHasher,
  nowMs: number,
): Promise<DirectoryObservation> {
  if (scan.status !== 'complete') return { mode: 'directory', status: scan.status };
  const counts = { historical: scan.historical, futureDated: scan.futureDated };
  const bodies: (string | undefined)[] = [];
  for (const entry of scan.active) {
    const body = await read(entry);
    if (body === OVERSIZE) {
      return {
        mode: 'directory',
        status: 'snapshot_too_large',
        presence: scan.active.length,
        ...counts,
      };
    }
    bodies.push(body);
  }
  return { mode: 'directory', ...counts, ...evaluateActiveWriters(bodies, hasher, nowMs) };
}

export async function readConfiguredSnapshot(
  path: string,
  hasher: IdHasher,
  now: () => Date,
): Promise<SnapshotObservation> {
  const missing = { mode: 'file', status: 'statusline_snapshot_missing' } as const;
  let resolved: string;
  let info;
  try {
    // Resolve only the explicitly selected path. Child entries are always inspected with lstat.
    resolved = await realpath(path);
    info = await lstat(resolved, { bigint: true });
  } catch {
    return missing;
  }
  if (info.isDirectory()) {
    const nowMs = now().getTime();
    return readScannedDirectory(
      await scanOnDisk(resolved, nowMs),
      (entry) => readSnapshotBody(join(resolved, entry.name), entry),
      hasher,
      nowMs,
    );
  }
  if (!info.isFile()) return missing;
  const body = await readSnapshotBody(resolved, {
    dev: info.dev,
    ino: info.ino,
    mtimeMs: Number(info.mtimeMs),
  });
  if (body === OVERSIZE) return { mode: 'file', status: 'snapshot_too_large' };
  if (body === undefined) return missing;
  return {
    mode: 'file',
    ...readStatuslineSnapshotCandidate(resolved, { readFile: () => body, hasher, now }),
  };
}
