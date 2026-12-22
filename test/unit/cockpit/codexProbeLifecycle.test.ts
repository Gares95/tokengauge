// Codex probe lifecycle across the refresh loop, through the production
// cockpit runtime and the production probe run, with real Node fake
// app-server processes behind the guarded spawn.
//
// Turning the probe off, hiding the Codex card, changing any cockpit setting,
// and deactivating the extension all reach the probe through the same path:
// the extension disposes the runtime (on rebuild, or via
// context.subscriptions on deactivation). These tests therefore pin what
// disposal must do to a probe that is still in flight: request its child's
// termination, send nothing more, post nothing, and never let a rebuilt
// runtime's probe attempt own the probe while the old one still does.
//
// A child whose termination was requested may still be running when the next
// child starts: the runner signals and returns without waiting for its exit.
// That process-lifetime overlap is allowed; an active preceding child is not.
// A termination request is never taken as the child having exited, and says
// nothing about work on the provider's side.

import * as assert from 'node:assert/strict';
import type { SpawnOptions } from 'node:child_process';
import { getEventListeners } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type CockpitRuntime, createCockpitRuntime } from '../../../src/cockpit/CockpitRuntime';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import type { AgentId } from '../../../src/core/usage/NativeUsageTaxonomy';
import {
  createGuardedProbeRun,
  createGuardedSpawn,
  type FakeAppServerBehaviour,
  type GuardedChild,
  type GuardedSpawn,
} from '../../_helpers/fakeCodexSpawn';

const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];
const APP_SERVER_START = { requested: 'codex', mapped: 'fake-app-server' };
const RATE_LIMITS_LINE = 'method account/rateLimits/read';
const POLL_STEP_MS = 25;
const POLL_BOUND_MS = 5_000;
const CLOSE_BOUND_MS = 2_000;
const PROCESS_TEST_TIMEOUT_MS = 20_000;

let root = '';
let guard: GuardedSpawn | undefined;
let runtimes: CockpitRuntime[] = [];

// `active`: no successful termination request and no `close`.
// `termination-requested`: a successful request, no `close` yet.
type PrecedingChildState = 'active' | 'termination-requested' | 'closed';

function terminationRequested(entry: GuardedChild): boolean {
  return entry.terminationRequests.some((request) => request.succeeded);
}

function classify(entry: GuardedChild): PrecedingChildState {
  if (entry.isClosed()) return 'closed';
  return terminationRequested(entry) ? 'termination-requested' : 'active';
}

interface Attempt {
  readonly signal: AbortSignal;
  settled: boolean;
}

// An attempt is live until its runProbe call settles or its signal aborts.
function isLive(attempt: Attempt): boolean {
  return !attempt.settled && !attempt.signal.aborted;
}

interface StartRecord {
  readonly preceding: readonly PrecedingChildState[];
  // Preceding children without a successful termination request.
  readonly notRequested: number;
  // Preceding attempts neither settled nor invalidated.
  readonly liveAttempts: number;
}

interface Fake {
  readonly guard: GuardedSpawn;
  // One record per child start, taken just before the child starts.
  readonly atStart: StartRecord[];
  // For each probe attempt: the other attempts still live when it began.
  readonly liveAtAttempt: number[];
  readonly onProbe: (signal: AbortSignal, attempt: Promise<readonly SourceCandidate[]>) => void;
}

function makeFake(behaviour: FakeAppServerBehaviour): Fake {
  const fake = createGuardedSpawn({
    root,
    plan: { codex: { kind: 'app-server', behaviour } },
    allowedEnvKeys: ALLOWED_ENV_KEYS,
  });
  guard = fake;
  const attempts: Attempt[] = [];
  const atStart: StartRecord[] = [];
  const liveAtAttempt: number[] = [];
  const recordingSpawn = (command: string, args: readonly string[], options: SpawnOptions) => {
    const preceding = fake.children.map(classify);
    const notRequested = fake.children.filter((entry) => !terminationRequested(entry)).length;
    const liveAttempts = attempts.slice(0, -1).filter(isLive).length;
    atStart.push({ preceding, notRequested, liveAttempts });
    return fake.spawn(command, args, options);
  };
  const onProbe = (signal: AbortSignal, pending: Promise<readonly SourceCandidate[]>): void => {
    liveAtAttempt.push(attempts.filter(isLive).length);
    const attempt: Attempt = { signal, settled: false };
    attempts.push(attempt);
    const markSettled = (): void => {
      attempt.settled = true;
    };
    pending.then(markSettled, markSettled);
  };
  return {
    guard: { ...fake, spawn: recordingSpawn as unknown as GuardedSpawn['spawn'] },
    atStart,
    liveAtAttempt,
    onProbe,
  };
}

function assertOneActiveAttemptAtEveryStart(fake: Fake, starts: number): void {
  assert.deepEqual(
    fake.liveAtAttempt,
    Array.from({ length: starts }, () => 0),
    'a probe attempt began while another attempt was neither settled nor invalidated',
  );
  const active = fake.atStart.flatMap((record, index) =>
    record.preceding.includes('active')
      ? [`start ${index + 1}: ${record.preceding.join(', ')}`]
      : [],
  );
  assert.deepEqual(
    active,
    [],
    `a replacement started while a preceding child was active: ${active.join('; ')}`,
  );
  assert.deepEqual(
    fake.atStart.map((record) => record.preceding.length),
    Array.from({ length: starts }, (_, index) => index),
  );
  assert.deepEqual(
    fake.atStart.map((record) => record.notRequested),
    Array.from({ length: starts }, () => 0),
    'a replacement started before a preceding child had a successful termination request',
  );
  assert.deepEqual(
    fake.atStart.map((record) => record.liveAttempts),
    Array.from({ length: starts }, () => 0),
    'a replacement started while a preceding attempt was neither settled nor invalidated',
  );
}

// Bounded per child; then, with the log complete, nothing may have been sent
// to a child after its termination request.
async function assertEveryChildCloses(fake: GuardedSpawn): Promise<void> {
  for (const [index, entry] of fake.children.entries()) {
    const closed = await waitFor(() => entry.isClosed(), CLOSE_BOUND_MS);
    assert.ok(closed, `child ${index + 1} did not close within ${CLOSE_BOUND_MS} ms`);
    const request = entry.terminationRequests.find((candidate) => candidate.succeeded);
    assert.ok(request !== undefined, `child ${index + 1}: no successful termination request`);
    // No log after close: the child was terminated before it wrote anything.
    const log = fs.existsSync(entry.logPath) ? fs.readFileSync(entry.logPath) : Buffer.alloc(0);
    const linesAfter = log.subarray(request.logBytes).toString('utf8').split('\n');
    const methodsAfter = linesAfter.filter((line) => line.startsWith('method '));
    assert.deepEqual(
      methodsAfter,
      [],
      `child ${index + 1}: a request after its termination request`,
    );
  }
}

function codexDisabledBlocker(): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: Date.now(),
    scope: { provider: 'openai', agent: 'codex' },
    unavailableReason: 'codex_probe_disabled',
  };
}

interface RuntimeOptions {
  readonly guard: GuardedSpawn;
  readonly probeEnabled: boolean;
  readonly posts: unknown[];
  readonly configuredAgents?: readonly AgentId[];
  readonly onSpawnAttempt?: () => void;
  readonly onProbe?: (signal: AbortSignal, attempt: Promise<readonly SourceCandidate[]>) => void;
}

function makeRuntime(options: RuntimeOptions): CockpitRuntime {
  const probeRun = createGuardedProbeRun(options.guard, {
    probeEnabled: () => options.probeEnabled,
    onSpawnAttempt: options.onSpawnAttempt ?? (() => {}),
  });
  const runtime = createCockpitRuntime({
    snapshotPaths: [],
    configuredAgents: options.configuredAgents ?? ['claude-code', 'codex'],
    gather: () => (options.probeEnabled ? [] : [codexDisabledBlocker()]),
    runProbe: (signal) => {
      const attempt = probeRun(signal);
      options.onProbe?.(signal, attempt);
      return attempt;
    },
    probeEnabled: options.probeEnabled,
    pollIntervalSeconds: 15,
    post: (viewModels) => {
      options.posts.push(viewModels);
    },
    diagnostics: { record: () => {} },
    now: () => new Date(),
    // The background poll is not under test; refreshes are driven explicitly.
    setIntervalFn: () => ({}),
    clearIntervalFn: () => {},
  });
  runtimes.push(runtime);
  return runtime;
}

async function waitFor(condition: () => boolean, boundMs = POLL_BOUND_MS): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_STEP_MS));
  }
  return condition();
}

function logLines(entry: GuardedChild): string[] {
  if (!fs.existsSync(entry.logPath)) return [];
  return fs.readFileSync(entry.logPath, 'utf8').split('\n').filter(Boolean);
}

function hasLogged(fake: GuardedSpawn, index: number, line: string): boolean {
  const entry = fake.children[index];
  return entry !== undefined && logLines(entry).includes(line);
}

async function settle<T>(pending: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await pending };
  } catch (error) {
    return { error };
  }
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

suite('Codex probe lifecycle across loop disposal', () => {
  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-runtime-'));
    guard = undefined;
    runtimes = [];
  });

  teardown(async () => {
    const current = guard;
    guard = undefined;
    for (const runtime of runtimes) runtime.dispose();
    runtimes = [];
    try {
      // A killed child reports close asynchronously; the wait is bounded.
      await current?.waitForChildrenClosed();
      current?.assertClean();
    } finally {
      current?.killRemaining();
      await current?.waitForChildrenClosed();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('Disposing the loop mid-probe kills the child, sends nothing more, and posts nothing', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const { guard: fake } = makeFake('hang-ratelimits');
    const posts: unknown[] = [];
    const runtime = makeRuntime({ guard: fake, probeEnabled: true, posts });
    const waiting = await waitFor(() => hasLogged(fake, 0, RATE_LIMITS_LINE));
    assert.ok(waiting, 'the startup probe never reached account/rateLimits/read');
    const [child] = fake.children;
    const atAbort = logLines(child);

    runtime.dispose();
    await child.closed;
    await nextTurn();

    // Read after close: nothing can still write to the log.
    assert.deepEqual(logLines(child), atAbort, 'no account/rateLimits/read after disposal');
    assert.equal(posts.length, 0);
    assert.deepEqual(fake.starts, [APP_SERVER_START]);
  });

  for (const posture of ['probe disabled', 'Codex card hidden'] as const) {
    test(`Rebuild to "${posture}" mid-probe: the old probe stops and nothing new is spawned`, async function () {
      this.timeout(PROCESS_TEST_TIMEOUT_MS);
      const { guard: fake } = makeFake('hang-ratelimits');
      let spawnAttempts = 0;
      const onSpawnAttempt = (): void => {
        spawnAttempts += 1;
      };
      const oldPosts: unknown[] = [];
      const newPosts: unknown[] = [];
      const oldRuntime = makeRuntime({
        guard: fake,
        probeEnabled: true,
        posts: oldPosts,
        onSpawnAttempt,
      });
      const waiting = await waitFor(() => hasLogged(fake, 0, RATE_LIMITS_LINE));
      assert.ok(waiting, 'the startup probe never reached account/rateLimits/read');
      const [child] = fake.children;
      const atAbort = logLines(child);

      // What a settings change does: dispose, rebuild.
      oldRuntime.dispose();
      const newRuntime = makeRuntime({
        guard: fake,
        probeEnabled: false,
        posts: newPosts,
        onSpawnAttempt,
        ...(posture === 'Codex card hidden' ? { configuredAgents: ['claude-code'] } : {}),
      });
      await newRuntime.loop.refresh('manual');
      await child.closed;

      assert.deepEqual(logLines(child), atAbort, 'no account/rateLimits/read after opt-out');
      assert.deepEqual(fake.starts, [APP_SERVER_START], 'the rebuilt runtime must spawn nothing');
      assert.equal(spawnAttempts, 1);
      assert.equal(oldPosts.length, 0, 'the old runtime must not post');
      assert.ok(newPosts.length > 0, 'the rebuilt runtime still renders its cards');
    });
  }

  test('A settings rebuild with the probe still on never keeps two active probe attempts', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const ownership = makeFake('hang-ratelimits');
    const fake = ownership.guard;
    const oldPosts: unknown[] = [];
    const oldRuntime = makeRuntime({
      guard: fake,
      probeEnabled: true,
      posts: oldPosts,
      onProbe: ownership.onProbe,
    });
    const waiting = await waitFor(() => hasLogged(fake, 0, RATE_LIMITS_LINE));
    assert.ok(waiting, 'the startup probe never reached account/rateLimits/read');

    // e.g. the poll interval changed: the rebuilt runtime probes immediately.
    oldRuntime.dispose();
    const oldPostsAtDispose = oldPosts.length;
    const newRuntime = makeRuntime({
      guard: fake,
      probeEnabled: true,
      posts: [],
      onProbe: ownership.onProbe,
    });
    const reprobed = await waitFor(() => fake.children.length === 2);
    assert.ok(reprobed, 'the rebuilt runtime probes at once');

    assertOneActiveAttemptAtEveryStart(ownership, 2);
    newRuntime.dispose();
    await assertEveryChildCloses(fake);
    assert.equal(oldPosts.length, oldPostsAtDispose, 'the old runtime must not post');
    assert.deepEqual(fake.starts, [APP_SERVER_START, APP_SERVER_START]);
  });

  // Repeated Refresh clicks are serialized by the loop's refresh chain. Each
  // one still forces its own probe (the documented, cadence-exempt manual
  // behavior), one active attempt at a time.
  test('Repeated manual refreshes probe one at a time and request termination of every child', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const ownership = makeFake('reply');
    const fake = ownership.guard;
    const posts: unknown[] = [];
    const runtime = makeRuntime({
      guard: fake,
      probeEnabled: true,
      posts,
      onProbe: ownership.onProbe,
    });
    await Promise.all([
      runtime.loop.refresh('manual'),
      runtime.loop.refresh('manual'),
      runtime.loop.refresh('manual'),
    ]);

    assert.equal(fake.starts.length, 4, 'startup probe + one probe per manual refresh');
    assertOneActiveAttemptAtEveryStart(ownership, 4);
    await assertEveryChildCloses(fake);
    assert.equal(posts.length, 4);
  });

  test('Ten probes through one runtime leave no abort listener on the loop signal', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const { guard: fake } = makeFake('reply');
    const signals: AbortSignal[] = [];
    const runtime = makeRuntime({
      guard: fake,
      probeEnabled: true,
      posts: [],
      onProbe: (signal) => {
        signals.push(signal);
      },
    });
    // Settles the startup probe; a poll inside the cadence floor does not probe.
    await runtime.loop.refresh('poll');
    for (let probe = 1; probe <= 10; probe += 1) {
      if (probe > 1) await runtime.loop.refresh('manual');
      assert.equal(signals.length, probe);
      assert.equal(getEventListeners(signals[0], 'abort').length, 0, `after probe ${probe}`);
    }
    assert.equal(new Set(signals).size, 1, 'every probe gets the loop signal');
    assert.equal(fake.starts.length, 10);
  });

  test('The loop signal reaches the probe: an abort while the fake hangs at initialize rejects the attempt and the child closes', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const { guard: fake } = makeFake('hang-initialize');
    const attempts: Promise<{ value: unknown } | { error: unknown }>[] = [];
    const runtime = makeRuntime({
      guard: fake,
      probeEnabled: true,
      posts: [],
      onProbe: (_signal, attempt) => {
        attempts.push(settle(attempt));
      },
    });
    const waiting = await waitFor(() => hasLogged(fake, 0, 'method initialize'));
    assert.ok(waiting, 'the startup probe never sent initialize');

    runtime.dispose();
    assert.equal(attempts.length, 1);
    const outcome = await attempts[0];
    assert.ok('error' in outcome, 'the aborted attempt must reject');
    assert.equal((outcome.error as Error).name, 'AbortError');
    const [child] = fake.children;
    await child.closed;

    const methods = logLines(child).filter((line) => line.startsWith('method '));
    assert.deepEqual(methods, ['method initialize'], 'nothing may be sent after the abort');
    assert.deepEqual(fake.starts, [APP_SERVER_START]);
  });
});
