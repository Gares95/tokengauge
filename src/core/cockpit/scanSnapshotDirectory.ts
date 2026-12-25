export const ACTIVE_WRITER_TTL_MS = 90_000;
export const SNAPSHOT_FILE_PATTERN = /^[0-9a-f]{8,64}-[0-9a-f]{8,64}\.json$/;

export const MAX_DIR_ENTRIES = 4096;
export const MAX_STAT_ENTRIES = 1026;
export const MAX_ACTIVE_READS = 32;
export const MAX_SNAPSHOT_BYTES = 64 * 1024;
export const SCAN_BUDGET_MS = 500;
export const FUTURE_MTIME_TOLERANCE_MS = 5000;
const CONCURRENCY = 8;

export interface SnapshotMetadata {
  readonly mtimeMs: number;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface DirectoryScanDeps {
  readonly openDirectory: () => Promise<{
    read(): Promise<{ name: string } | null>;
    close(): Promise<void>;
  }>;
  readonly inspect: (name: string) => Promise<SnapshotMetadata | undefined>;
  readonly monotonicNow: () => number;
}

export type DirectoryFailure =
  | 'snapshot_dir_unreadable'
  | 'snapshot_dir_too_many_entries'
  | 'snapshot_dir_too_many_files'
  | 'snapshot_dir_too_many_active'
  | 'snapshot_dir_scan_incomplete';

export type DirectoryScan =
  | { status: DirectoryFailure }
  | {
      status: 'complete';
      active: readonly (SnapshotMetadata & { name: string })[];
      historical: number;
      futureDated: number;
    };

export async function scanSnapshotDirectory(
  deps: DirectoryScanDeps,
  nowMs: number,
): Promise<DirectoryScan> {
  const deadline = deps.monotonicNow() + SCAN_BUDGET_MS;
  const expired = () => deps.monotonicNow() >= deadline;
  const timeout = { status: 'snapshot_dir_scan_incomplete' } as const;
  const names: string[] = [];
  let entries = 0;
  try {
    const dir = await deps.openDirectory();
    try {
      while (true) {
        if (expired()) return timeout;
        const entry = await dir.read();
        if (expired()) return timeout;
        if (!entry) break;
        if (++entries > MAX_DIR_ENTRIES) return { status: 'snapshot_dir_too_many_entries' };
        if (SNAPSHOT_FILE_PATTERN.test(entry.name) && names.length <= MAX_STAT_ENTRIES) {
          names.push(entry.name);
        }
      }
    } finally {
      await dir.close();
    }
  } catch {
    return expired() ? timeout : { status: 'snapshot_dir_unreadable' };
  }

  if (expired()) return timeout;
  // Establish completeness before inspecting even one timestamp.
  if (names.length > MAX_STAT_ENTRIES) return { status: 'snapshot_dir_too_many_files' };
  const active: (SnapshotMetadata & { name: string })[] = [];
  let historical = 0;
  let futureDated = 0;
  let next = 0;
  let failed = false;
  async function worker() {
    while (!failed && next < names.length && !expired()) {
      const name = names[next++];
      try {
        const file = await deps.inspect(name);
        if (expired() || failed) return;
        if (!file) continue;
        const age = nowMs - file.mtimeMs;
        if (age < -FUTURE_MTIME_TOLERANCE_MS) futureDated++;
        else if (age > ACTIVE_WRITER_TTL_MS) historical++;
        else active.push({ ...file, name });
      } catch {
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(names.length, CONCURRENCY) }, worker));
  if (expired() || failed) return timeout;
  if (active.length > MAX_ACTIVE_READS) return { status: 'snapshot_dir_too_many_active' };
  active.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (expired()) return timeout;
  return { status: 'complete', active, historical, futureDated };
}
