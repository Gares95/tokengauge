import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type DirectoryScanDeps,
  scanSnapshotDirectory,
} from '../../../src/core/cockpit/scanSnapshotDirectory';

const now = 1_800_000_000_000;
const filename = (n: number) => `01234567-${n.toString(16).padStart(8, '0')}.json`;
const names = (size: number) => Array.from({ length: size }, (_, i) => filename(i));
function fixture(list: string[], age: (name: string) => number) {
  const calls = { entries: 0, stats: 0, closed: 0, concurrent: 0, peak: 0, clock: 0 };
  const deps: DirectoryScanDeps = {
    monotonicNow: () => calls.clock,
    openDirectory: async () => ({
      read: async () => (calls.entries < list.length ? { name: list[calls.entries++] } : null),
      close: async () => {
        calls.closed++;
      },
    }),
    inspect: async (name) => {
      calls.stats++;
      calls.peak = Math.max(calls.peak, ++calls.concurrent);
      await Promise.resolve();
      calls.concurrent--;
      return { dev: 1n, ino: 2n, mtimeMs: now - age(name) };
    },
  };
  return { calls, deps };
}

suite('Snapshot directory scan', () => {
  test('Historical files never hide one or two active writers, including at the exact cap', async () => {
    for (const history of [200, 1000, 1024]) {
      for (const live of [1, 2]) {
        const list = names(history + live);
        const expected = list.slice(-live);
        for (let seed = 1; seed <= 20; seed++) {
          let state = seed;
          for (let i = list.length - 1; i > 0; i--) {
            state = (state * 16807) % 2147483647;
            const j = state % (i + 1);
            [list[i], list[j]] = [list[j], list[i]];
          }
          const { calls, deps } = fixture([...list, 'ignored'], (n) =>
            expected.includes(n) ? 0 : 90001,
          );
          const scan = await scanSnapshotDirectory(deps, now);
          assert.equal(scan.status, 'complete');
          assert.deepEqual(
            scan.active.map((e) => e.name),
            expected,
          );
          assert.equal(scan.historical, history);
          assert.equal(calls.stats, list.length);
          assert.equal(calls.peak, 8);
          assert.equal(calls.closed, 1);
        }
      }
    }
  });

  test('One above the matching cap rejects the entire listing before any metadata inspection', async () => {
    const { calls, deps } = fixture(names(1027), () => 0);
    assert.deepEqual(await scanSnapshotDirectory(deps, now), {
      status: 'snapshot_dir_too_many_files',
    });
    assert.equal(calls.stats, 0);
  });

  test('Unrelated and near-miss names count only toward the total entry bound', async () => {
    const list = [
      filename(0),
      filename(10).toUpperCase(),
      filename(0) + 'x',
      filename(0) + '.tmp',
      filename(0).replace('0', '０'),
    ];
    while (list.length < 4096) list.push('other' + list.length);
    const exact = fixture(list, () => 0);
    assert.equal((await scanSnapshotDirectory(exact.deps, now)).status, 'complete');
    assert.equal(exact.calls.stats, 1);
    const over = fixture([...list, 'one', 'two'], () => 0);
    assert.equal(
      (await scanSnapshotDirectory(over.deps, now)).status,
      'snapshot_dir_too_many_entries',
    );
    assert.equal(over.calls.entries, 4097);
    assert.equal(over.calls.closed, 1);
    assert.equal(over.calls.stats, 0);
  });

  test('Only 32 active writers are admissible, never a partial set', async () => {
    for (const n of [32, 33]) {
      const { deps } = fixture(names(n), () => 0);
      assert.equal(
        (await scanSnapshotDirectory(deps, now)).status,
        n === 32 ? 'complete' : 'snapshot_dir_too_many_active',
      );
    }
  });

  test('Orders by mtime and includes both age boundaries', async () => {
    const ages = [90000, -5001, 90001, -5000, 0, -3600000];
    const list = names(ages.length);
    const { deps } = fixture(list, (name) => ages[list.indexOf(name)]);
    const scan = await scanSnapshotDirectory(deps, now);
    assert.equal(scan.status, 'complete');
    assert.deepEqual(
      scan.active.map((e) => e.name),
      [list[3], list[4], list[0]],
    );
    assert.equal(scan.historical, 1);
    assert.equal(scan.futureDated, 2);
  });

  test('A delayed enumeration closes the handle without another read or stat', async () => {
    const { deps, calls } = fixture(names(2), () => 0);
    const dir = await deps.openDirectory();
    const scan = await scanSnapshotDirectory(
      {
        ...deps,
        openDirectory: async () => ({
          ...dir,
          read: async () => {
            calls.clock = 500;
            return dir.read();
          },
        }),
      },
      now,
    );
    assert.equal(scan.status, 'snapshot_dir_scan_incomplete');
    assert.equal(calls.closed, 1);
    assert.equal(calls.entries, 1);
    assert.equal(calls.stats, 0);
  });

  test('Last metadata result at expiry is discarded and no further work starts', async () => {
    for (const [size, elapsed] of [
      [1, 499],
      [1, 500],
      [20, 501],
    ]) {
      const { deps, calls } = fixture(names(size), () => 0);
      const scan = await scanSnapshotDirectory(
        {
          ...deps,
          inspect: async (name) => {
            const result = await deps.inspect(name);
            calls.clock = elapsed;
            return result;
          },
        },
        now,
      );
      assert.equal(scan.status, elapsed < 500 ? 'complete' : 'snapshot_dir_scan_incomplete');
      assert.equal(calls.stats, Math.min(8, size));
      assert.equal(calls.concurrent, 0);
    }
  });

  test('The directory lister is asynchronous', () => {
    const source = readFileSync(
      join(__dirname, '../../../../src/core/cockpit/scanSnapshotDirectory.ts'),
      'utf8',
    );
    assert.doesNotMatch(source, /\b\w+Sync\b|['"](?:node:)?fs['"]/);
  });
});
