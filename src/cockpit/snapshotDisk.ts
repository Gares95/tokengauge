import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  MAX_SNAPSHOT_BYTES,
  type SnapshotMetadata,
  scanSnapshotDirectory,
} from '../core/cockpit/scanSnapshotDirectory';

export const OVERSIZE = Symbol('oversize');
export type SnapshotBody = string | typeof OVERSIZE | undefined;

export async function inspectSnapshot(path: string): Promise<SnapshotMetadata | undefined> {
  try {
    const file = await lstat(path, { bigint: true });
    if (!file.isFile()) return undefined;
    return { dev: file.dev, ino: file.ino, mtimeMs: Number(file.mtimeMs) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readSnapshotBody(
  path: string,
  expected: SnapshotMetadata,
  openFile: (
    location: string,
    flags: number,
  ) => Promise<{
    stat(options: {
      bigint: true;
    }): Promise<{ dev: bigint; ino: bigint; size: bigint; isFile(): boolean }>;
    read(
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }> = open,
): Promise<SnapshotBody> {
  let oversized = false;
  try {
    const file = await openFile(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const current = await file.stat({ bigint: true });
      if (!current.isFile() || current.dev !== expected.dev || current.ino !== expected.ino) return;
      if (current.size > BigInt(MAX_SNAPSHOT_BYTES)) {
        oversized = true;
        return OVERSIZE;
      }
      // A regular file can grow after fstat. One extra byte detects overflow even on short reads.
      const bytes = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return bytes.toString('utf8', 0, offset);
        offset += bytesRead;
      }
      oversized = true;
      return OVERSIZE;
    } finally {
      await file.close();
    }
  } catch {
    // A close failure must not downgrade an overflow into an ordinary unusable writer.
    return oversized ? OVERSIZE : undefined;
  }
}

export async function scanOnDisk(root: string, nowMs: number) {
  return scanSnapshotDirectory(
    {
      monotonicNow: () => performance.now(),
      openDirectory: async () => {
        if (basename(root).toLowerCase() === '.claude') throw new Error('Unsupported directory');
        return opendir(root);
      },
      inspect: (name) => inspectSnapshot(join(root, name)),
    },
    nowMs,
  );
}
