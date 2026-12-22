// The generation-owning lifecycle through its production module, with a fake
// `prepare` whose promises the test resolves by hand and fake runtimes that
// count their dispose calls.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type CockpitLoopLifecycle,
  createCockpitLoopLifecycle,
} from '../../../src/cockpit/CockpitLoopLifecycle';
import { findRepoRoot } from '../../_helpers/repoRoot';

interface FakeRuntime {
  readonly settings: number;
  disposeCalls: number;
  dispose(): void;
}

interface PendingPrepare {
  // Resolves with a factory that builds a runtime from the settings read when
  // this prepare started.
  build(): void;
  empty(): void;
  fail(error?: Error): void;
}

interface Rig {
  readonly lifecycle: CockpitLoopLifecycle<FakeRuntime>;
  readonly prepares: PendingPrepare[];
  readonly created: FakeRuntime[];
  readonly failures: unknown[];
  readonly log: string[];
  settings: number;
  live(): number;
  maxLive(): number;
}

function rig(): Rig {
  const prepares: PendingPrepare[] = [];
  const created: FakeRuntime[] = [];
  const failures: unknown[] = [];
  const log: string[] = [];
  let live = 0;
  let maxLive = 0;
  const state: Rig = {
    prepares,
    created,
    failures,
    log,
    settings: 0,
    live: () => live,
    maxLive: () => maxLive,
    lifecycle: createCockpitLoopLifecycle<FakeRuntime>({
      prepare: () => {
        const settings = state.settings;
        log.push(`prepare ${settings}`);
        return new Promise((resolve, reject) => {
          prepares.push({
            build: () =>
              resolve(() => {
                log.push(`factory ${settings}`);
                const runtime: FakeRuntime = {
                  settings,
                  disposeCalls: 0,
                  dispose() {
                    runtime.disposeCalls += 1;
                    if (runtime.disposeCalls === 1) live -= 1;
                    log.push(`dispose ${settings}`);
                  },
                };
                created.push(runtime);
                live += 1;
                maxLive = Math.max(maxLive, live);
                return runtime;
              }),
            empty: () => resolve(undefined),
            fail: (error = new Error('setup failed')) => reject(error),
          });
        });
      },
      onInvalidated: () => {
        log.push('invalidated');
      },
      onSetupFailed: (error) => {
        failures.push(error);
        log.push('setup failed');
      },
    }),
  };
  return state;
}

function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settled<T>(pending: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await pending };
  } catch (error) {
    return { error };
  }
}

suite('CockpitLoopLifecycle', () => {
  test('LC-1 two ensure() calls share one prepare', async () => {
    const r = rig();
    const first = r.lifecycle.ensure();
    const second = r.lifecycle.ensure();
    await turn();
    assert.equal(r.prepares.length, 1);
    r.prepares[0].build();
    const [a, b] = await Promise.all([first, second]);
    assert.ok(a !== undefined);
    assert.equal(a, b);
    assert.equal(r.created.length, 1);
    assert.equal(r.lifecycle.current(), a);
  });

  test('LC-2 settingsChanged() during the first build: the first factory never runs and the newer generation builds', async () => {
    const r = rig();
    const first = r.lifecycle.ensure();
    await turn();
    r.settings = 1;
    r.lifecycle.settingsChanged();
    assert.equal(r.prepares.length, 2, 'the change starts the newer build at once');
    r.prepares[0].build();
    await turn();
    assert.equal(r.created.length, 0, 'the obsolete factory never ran');
    r.prepares[1].build();
    const runtime = await first;
    assert.equal(runtime?.settings, 1, 'the first caller follows the newer generation');
    assert.equal(r.lifecycle.current(), runtime);
    assert.deepEqual(
      r.created.map((created) => created.settings),
      [1],
    );
  });

  test('LC-3 out-of-order completion: the older prepare resolving last never runs its factory', async () => {
    const r = rig();
    const first = r.lifecycle.ensure();
    await turn();
    r.settings = 2;
    r.lifecycle.settingsChanged();
    const second = r.lifecycle.ensure();
    r.prepares[1].build();
    const newer = await second;
    r.prepares[0].build();
    await turn();
    assert.equal(r.created.length, 1);
    assert.equal(r.lifecycle.current(), newer);
    assert.equal(newer?.settings, 2);
    assert.equal(await first, newer);
    assert.ok(!r.log.includes('factory 0'), 'generation 1 constructed nothing');
  });

  test('LC-4 a late rejection from an obsolete generation reports nothing and leaves the newer build and runtime alone', async () => {
    const r = rig();
    const first = settled(r.lifecycle.ensure());
    await turn();
    r.settings = 1;
    r.lifecycle.settingsChanged();
    r.prepares[0].fail();
    await turn();
    assert.deepEqual(r.failures, [], 'no onSetupFailed for the obsolete generation');
    const third = r.lifecycle.ensure();
    assert.equal(r.prepares.length, 2, 'the newer build is still the shared one');
    r.prepares[1].build();
    const runtime = await third;
    assert.equal(runtime?.settings, 1);
    assert.deepEqual(await first, { value: runtime });

    // And after the newer runtime exists.
    const r2 = rig();
    const old = settled(r2.lifecycle.ensure());
    await turn();
    r2.lifecycle.settingsChanged();
    const newer = r2.lifecycle.ensure();
    r2.prepares[1].build();
    const current = await newer;
    assert.ok(current !== undefined);
    r2.prepares[0].fail();
    await turn();
    assert.deepEqual(r2.failures, []);
    assert.equal(r2.lifecycle.current(), current);
    assert.deepEqual(await old, { value: current });
    assert.equal(await r2.lifecycle.ensure(), current);
    assert.equal(r2.prepares.length, 2);
  });

  test('LC-5 a failed build reports once and is not memoized: the next ensure() prepares again', async () => {
    const r = rig();
    const first = settled(r.lifecycle.ensure());
    await turn();
    const error = new Error('salt unavailable');
    r.prepares[0].fail(error);
    assert.deepEqual(await first, { error });
    assert.deepEqual(r.failures, [error]);
    assert.equal(r.lifecycle.current(), undefined);

    r.settings = 7;
    const retry = r.lifecycle.ensure();
    assert.equal(r.prepares.length, 2, 'the retry runs prepare again');
    r.prepares[1].build();
    const runtime = await retry;
    assert.equal(runtime?.settings, 7, 'the retry reads the current settings');
    assert.equal(r.failures.length, 1);
  });

  test('LC-6 ten rapid settingsChanged() calls: one factory, the last generation, each earlier runtime disposed once', async () => {
    const r = rig();
    const first = r.lifecycle.ensure();
    await turn();
    r.prepares[0].build();
    const initial = await first;
    assert.ok(initial !== undefined);
    for (let change = 1; change <= 10; change += 1) {
      r.settings = change;
      r.lifecycle.settingsChanged();
    }
    for (const pending of r.prepares) pending.build();
    const last = await r.lifecycle.ensure();
    await turn();
    assert.equal(last?.settings, 10);
    assert.deepEqual(
      r.created.map((created) => created.settings),
      [0, 10],
      'exactly one factory ran after the changes, for the last generation',
    );
    assert.equal(initial.disposeCalls, 1);
    assert.equal(last?.disposeCalls, 0);
    assert.equal(r.maxLive(), 1, 'at most one runtime was ever alive');
    assert.equal(r.live(), 1);
  });

  test('LC-7 dispose() during a build: the factory never runs, and later ensure() resolves undefined without preparing', async () => {
    const r = rig();
    const first = r.lifecycle.ensure();
    await turn();
    r.lifecycle.dispose();
    r.prepares[0].build();
    assert.equal(await first, undefined);
    assert.equal(await r.lifecycle.ensure(), undefined);
    assert.equal(r.created.length, 0);
    assert.equal(r.prepares.length, 1);
    r.lifecycle.settingsChanged();
    assert.equal(r.prepares.length, 1, 'a settings change after dispose starts nothing');

    // A failure after dispose is not reported either.
    const r2 = rig();
    const pending = settled(r2.lifecycle.ensure());
    await turn();
    r2.lifecycle.dispose();
    r2.prepares[0].fail();
    assert.deepEqual(await pending, { value: undefined });
    assert.deepEqual(r2.failures, []);
  });

  test('LC-8 settingsChanged() disposes the current runtime and calls onInvalidated() synchronously, before prepare runs again', async () => {
    const r = rig();
    const first = r.lifecycle.ensure();
    await turn();
    r.prepares[0].build();
    const old = await first;
    r.log.length = 0;
    r.settings = 1;
    r.lifecycle.settingsChanged();
    // No await between the change and these checks.
    assert.deepEqual(r.log, ['dispose 0', 'invalidated', 'prepare 1']);
    assert.equal(old?.disposeCalls, 1);
    assert.equal(r.lifecycle.current(), undefined);
  });

  test('LC-9 settingsChanged() before any ensure() starts no build', async () => {
    const r = rig();
    r.lifecycle.settingsChanged();
    r.lifecycle.settingsChanged();
    await turn();
    assert.equal(r.prepares.length, 0);
    assert.equal(r.lifecycle.current(), undefined);
  });

  test('LC-10 after settingsChanged() and a failing prepare, the old runtime stays disposed and current() is undefined', async () => {
    const r = rig();
    const first = r.lifecycle.ensure();
    await turn();
    r.prepares[0].build();
    const old = await first;
    r.lifecycle.settingsChanged();
    r.prepares[1].fail();
    await turn();
    assert.equal(old?.disposeCalls, 1);
    assert.equal(r.lifecycle.current(), undefined);
    assert.equal(r.failures.length, 1);
    assert.deepEqual(
      r.created.map((created) => created.settings),
      [0],
    );
  });

  test('LC-11 the lifecycle module has no timers and no vscode import', () => {
    const source = fs.readFileSync(
      path.join(findRepoRoot(), 'src', 'cockpit', 'CockpitLoopLifecycle.ts'),
      'utf8',
    );
    assert.equal(/setTimeout|setInterval/.test(source), false);
    assert.equal(/from ['"]vscode['"]|require\(['"]vscode['"]\)/.test(source), false);
  });
});
