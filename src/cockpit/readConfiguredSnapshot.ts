import type { BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type DirectoryObservation,
  evaluateActiveWriters,
  type SnapshotObservation,
} from '../core/cockpit/readSnapshotDirectory';
import { readStatuslineSnapshotCandidate } from '../core/cockpit/readStatuslineSnapshot';
import type { DirectoryScan, SnapshotMetadata } from '../core/cockpit/scanSnapshotDirectory';
import type { IdHasher } from '../security/IdHasher';
import { OVERSIZE, readSnapshotBody, type SnapshotBody, scanOnDisk } from './snapshotDisk';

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
  const result = evaluateActiveWriters(bodies, hasher, nowMs);
  if (result.presence > 0 && !result.candidate) {
    return {
      mode: 'directory',
      ...counts,
      status: 'snapshot_dir_unusable',
      presence: result.presence,
      activeWriters: 0,
    };
  }
  return { mode: 'directory', ...counts, ...result };
}

export async function readConfiguredSnapshot(
  path: string,
  hasher: IdHasher,
  now: () => Date,
): Promise<SnapshotObservation> {
  const missing = { mode: 'file', status: 'statusline_snapshot_missing' } as const;
  let resolved: string;
  let info: BigIntStats;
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
