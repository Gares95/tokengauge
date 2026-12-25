// Run from a fresh, isolated scratch directory. The script accepts no source path.
// Always measure the full workload, even beyond a proposed production cutoff.
import assert from 'node:assert/strict';
import { lstat, mkdtemp, opendir, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { availableParallelism, release } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const sizes = [32, 256, 1024, 4096];
const workers = 8;
const samples = 9;
const pattern = /^[0-9a-f]{8,64}-[0-9a-f]{8,64}\.json$/;
const anchor = Date.UTC(2025, 0, 1);
const recent = new Date(anchor - 1000);
const old = new Date(anchor - 3_600_000);

async function each(items, visit) {
  let index = 0;
  const results = await Promise.allSettled(
    Array.from({ length: workers }, async () => {
      while (index < items.length) {
        const item = items[index++];
        await visit(item);
      }
    }),
  );
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

async function measure(dir, fixtures, active) {
  const names = [];
  const found = [];
  let entries = 0;
  let stats = 0;
  const start = performance.now();
  for await (const entry of await opendir(dir)) {
    entries++;
    if (pattern.test(entry.name)) names.push(entry.name);
  }
  const listed = performance.now();
  assert.equal(entries, fixtures.size);
  assert.equal(names.length, fixtures.size);
  await each(names, async (name) => {
    assert.ok(fixtures.has(name));
    const st = await lstat(join(dir, name));
    stats++;
    assert.ok(st.isFile());
    if (anchor - st.mtimeMs <= 90_000) found.push(name);
  });
  const inspected = performance.now();
  found.sort();
  const end = performance.now();
  assert.equal(stats, fixtures.size);
  assert.deepEqual(found, active);
  return [listed - start, inspected - listed, end - start].map((ms) => Number(ms.toFixed(3)));
}

async function benchmark(size) {
  const dir = await mkdtemp(join(process.cwd(), 'synthetic-'));
  const names = Array.from(
    { length: size },
    (_, i) => `0000000000000000-${i.toString(16).padStart(16, '0')}.json`,
  );
  const fixtures = new Set(names);
  const created = [];
  const active = names.slice(-2);
  try {
    await each(names, async (name) => {
      const file = join(dir, name);
      await writeFile(file, '{}\n', { flag: 'wx', mode: 0o600 });
      created.push(file);
      const time = active.includes(name) ? recent : old;
      await utimes(file, time, time);
    });
    await measure(dir, fixtures, active);
    const timings = [];
    for (let i = 0; i < samples; i++) timings.push(await measure(dir, fixtures, active));
    console.log(JSON.stringify({ entries: size, matches: size, stats: size, active: 2, timings }));
  } finally {
    await each(created, (file) => unlink(file));
    await rmdir(dir);
  }
}

async function main() {
  assert.equal(process.argv.length, 2);
  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      parallelism: availableParallelism(),
      release: release(),
      node: process.version,
      pool: process.env.UV_THREADPOOL_SIZE ?? 'default',
      workers,
      warmups: 1,
      samples,
      milliseconds: ['enumerate', 'metadata', 'total'],
    }),
  );
  for (const size of sizes) await benchmark(size);
}

main().catch((error) => {
  const code = String(error.code);
  console.error('Synthetic benchmark failed', /^[A-Z_]+$/.test(code) ? code : 'UNKNOWN');
  process.exitCode = 1;
});
