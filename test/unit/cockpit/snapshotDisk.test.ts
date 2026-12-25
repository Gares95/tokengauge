import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  inspectSnapshot,
  OVERSIZE,
  readSnapshotBody,
  scanOnDisk,
} from '../../../src/cockpit/snapshotDisk';

suite('Snapshot disk boundary', () => {
  let root: string;
  let dir: string;
  let path: string;
  setup(async () => {
    root = await mkdtemp(join(tmpdir(), 'snapshot-disk-'));
    dir = join(root, 'writers');
    await mkdir(dir);
    path = join(dir, '01234567-01234567.json');
    await writeFile(path, '{}');
  });
  teardown(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('Does not use synchronous filesystem operations', () => {
    const source = readFileSync(join(__dirname, '../../../../src/cockpit/snapshotDisk.ts'), 'utf8');
    assert.doesNotMatch(source, /\b\w+Sync\b/);
  });

  test('Enforces 64 KiB, the first excess byte and a large file', async () => {
    for (const size of [65536, 65537, 10 * 1024 * 1024]) {
      await writeFile(path, Buffer.alloc(size, 97));
      const info = await inspectSnapshot(path);
      assert.ok(info);
      assert.equal(
        await readSnapshotBody(path, info),
        size === 65536 ? 'a'.repeat(size) : OVERSIZE,
      );
    }
  });

  test('A growing file with short reads stops after one overflow byte and closes', async () => {
    const info = await inspectSnapshot(path);
    assert.ok(info);
    let bytes = 0;
    let closed = false;
    const result = await readSnapshotBody(path, info, async () => ({
      stat: async () => ({ ...info, size: 2n, isFile: () => true }),
      read: async (_buffer, offset, length) => {
        assert.equal(offset, bytes);
        assert.equal(length, 65537 - bytes);
        const bytesRead = Math.min(8000, length);
        bytes += bytesRead;
        return { bytesRead };
      },
      close: async () => {
        closed = true;
      },
    }));
    assert.equal(result, OVERSIZE);
    assert.equal(bytes, 65537);
    assert.ok(closed);
  });

  test('A missing or nonregular entry cannot contribute a snapshot', async () => {
    const info = await inspectSnapshot(path);
    assert.ok(info);
    await unlink(path);
    assert.equal(await inspectSnapshot(path), undefined);
    assert.equal(await readSnapshotBody(path, info), undefined);
    await mkdir(path);
    await writeFile(join(path, '01234567-01234567.json'), '{}');
    assert.equal(await inspectSnapshot(path), undefined);
    assert.equal(await readSnapshotBody(path, info), undefined);
    const scan = await scanOnDisk(dir, Date.now());
    assert.equal(scan.status, 'complete');
    assert.deepEqual(scan.active, []);
  });

  test('Rejects an exchanged regular file and an injected followed link before reading', async () => {
    const info = await inspectSnapshot(path);
    assert.ok(info);
    await rename(path, join(root, 'old'));
    await writeFile(path, 'replacement');
    assert.equal(await readSnapshotBody(path, info), undefined);
    for (const change of [
      { dev: info.dev + 1n },
      { ino: info.ino + 1n },
      { isFile: () => false },
    ]) {
      let reads = 0;
      let closes = 0;
      assert.equal(
        await readSnapshotBody(path, info, async () => ({
          stat: async () => ({ ...info, size: 2n, isFile: () => true, ...change }),
          read: async () => {
            reads++;
            return { bytesRead: 0 };
          },
          close: async () => {
            closes++;
          },
        })),
        undefined,
      );
      assert.equal(reads, 0);
      assert.equal(closes, 1);
    }
  });

  test('Supports a selected directory link and rejects linked or exchanged entries', async function () {
    const alias = join(root, 'alias');
    const other = join(root, 'other');
    const info = await inspectSnapshot(path);
    assert.ok(info);
    await writeFile(other, '{}');
    const link = async (target: string, name: string, type: 'file' | 'dir') => {
      try {
        await symlink(target, name, type);
      } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM')
          throw error;
        console.warn('Windows symlink creation denied (EPERM)');
        this.skip();
      }
    };
    await link(dir, alias, 'dir');
    await link(other, join(dir, '01234567-11111111.json'), 'file');
    const scan = await scanOnDisk(alias, Date.now());
    assert.equal(scan.status, 'complete');
    assert.equal(scan.active.length, 1);
    await unlink(path);
    await link(other, path, 'file');
    assert.equal(await inspectSnapshot(path), undefined);
    assert.equal(await readSnapshotBody(path, info), undefined);
  });

  if (process.platform !== 'win32') {
    test('An exchanged FIFO opens nonblocking and is never read', async () => {
      const info = await inspectSnapshot(path);
      assert.ok(info);
      await unlink(path);
      const fifo = process.env.TOKENGAUGE_TEST_FIFO ?? path;
      if (fifo === path) execFileSync('mkfifo', [path]);
      assert.ok((await lstat(fifo)).isFIFO());
      let opened = false;
      const result = await readSnapshotBody(path, info, async (_, flags) => {
        assert.ok(flags & constants.O_NONBLOCK);
        const fd = await open(fifo, flags);
        opened = true;
        return fd;
      });
      assert.ok(opened);
      assert.equal(result, undefined);
    });
  }
});
