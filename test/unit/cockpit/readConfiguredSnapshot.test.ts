import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readConfiguredSnapshot,
  readScannedDirectory,
} from '../../../src/cockpit/readConfiguredSnapshot';
import { OVERSIZE } from '../../../src/cockpit/snapshotDisk';
import { scanSnapshotDirectory } from '../../../src/core/cockpit/scanSnapshotDirectory';
import { IdHasher } from '../../../src/security/IdHasher';

const hasher = new IdHasher('test-salt-0123456789');
const time = Date.parse('2026-07-04T12:00:00Z');
const body = (offset: number) =>
  JSON.stringify({
    timestamp: new Date(time + offset).toISOString(),
    model: { id: 'claude-fable-5' },
    rate_limits: { five_hour: { used_percentage: 43 } },
  });

async function select(history: number, live: number) {
  let index = 0;
  let reads = 0;
  const scan = await scanSnapshotDirectory(
    {
      monotonicNow: () => 0,
      openDirectory: async () => ({
        read: async () =>
          index === history + live
            ? null
            : { name: 'abcdef00-' + String(index++).padStart(8, '0') + '.json' },
        close: async () => {},
      }),
      inspect: async (name) => {
        const n = Number(name.slice(9, 17));
        return { dev: 1n, ino: BigInt(n), mtimeMs: time - (n < history ? 100000 : 0) };
      },
    },
    time,
  );
  const result = await readScannedDirectory(
    scan,
    async () => body(++reads === 1 ? 0 : -400000),
    hasher,
    time,
  );
  return { reads, result };
}

suite('Selected snapshot observations', () => {
  test('Historical matches never displace one or two live writers and the oldest contributor anchors the merge', async () => {
    for (const n of [1, 2, 32]) {
      const { reads, result } = await select(n <= 2 ? 1024 : 0, n);
      assert.equal(reads, n);
      assert.equal(result.status, n === 1 ? 'snapshot_dir_loaded' : 'snapshot_dir_multi_writer');
      assert.equal(result.candidate?.producedAtMs, n === 1 ? time : time - 400000);
      assert.equal(result.presence, n);
    }
    for (const [history, active, status] of [
      [1024, 3, 'snapshot_dir_too_many_files'],
      [0, 33, 'snapshot_dir_too_many_active'],
    ] as const) {
      const { reads, result } = await select(history, active);
      assert.equal(result.status, status);
      assert.equal(result.candidate, undefined);
      assert.equal(reads, 0);
    }
  });

  test('An oversized writer counts but prevents any new aggregate', async () => {
    const entry = { dev: 1n, ino: 2n, mtimeMs: time };
    const result = await readScannedDirectory(
      {
        status: 'complete',
        historical: 0,
        futureDated: 0,
        active: [
          { ...entry, name: 'first' },
          { ...entry, name: 'second' },
        ],
      },
      async ({ name }) => (name === 'first' ? body(0) : OVERSIZE),
      hasher,
      time,
    );
    assert.equal(result.presence, 2);
    assert.equal(result.status, 'snapshot_too_large');
    assert.equal(result.candidate, undefined);
  });

  test('Both modes enforce actual byte limits and refuse a provider root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'snapshot-bound-'));
    try {
      const provider = join(root, '.claude');
      await mkdir(provider);
      const read = (path: string) => readConfiguredSnapshot(path, hasher, () => new Date());
      assert.equal((await read(provider)).status, 'snapshot_dir_unreadable');
      const path = join(root, '01234567-01234567.json');
      await writeFile(path, body(0).padEnd(65536));
      assert.equal((await read(path)).status, 'statusline_snapshot_loaded');
      assert.equal((await read(root)).status, 'snapshot_dir_loaded');
      await writeFile(path, body(0).padEnd(65537));
      for (const location of [root, path]) {
        const result = await read(location);
        assert.equal(result.status, 'snapshot_too_large');
        assert.equal(result.candidate, undefined);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
