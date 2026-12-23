// Consent withdrawal, failed setups and out-of-order setups through the real
// lifecycle, the real cockpit runtime and the production probe run against
// guarded Node fake app-servers. `prepare` is built the way extension.ts builds
// it: asynchronous work first, then the settings read, then a synchronous
// factory; interim cards come from the production interim-card handlers that
// extension.ts wires in.
//
// A child whose termination was requested may still be running when its
// replacement starts; that process-lifetime overlap is allowed. Two attempts
// owning the probe at once are not. A termination request is never taken as
// the child having exited, and nothing here says that work on the provider's
// side stopped.

import * as assert from 'node:assert/strict';
import type { SpawnOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCodexProbeAttemptRecorder } from '../../../src/adapters/codex/CodexProbeAttemptRecorder';
import type { CodexChildCleanup } from '../../../src/adapters/codex/spawnCodexAppServer';
import {
  type CockpitLoopLifecycle,
  createCockpitLoopLifecycle,
} from '../../../src/cockpit/CockpitLoopLifecycle';
import { type CockpitRuntime, createCockpitRuntime } from '../../../src/cockpit/CockpitRuntime';
import {
  createInterimCardHandlers,
  type InterimCardSettings,
} from '../../../src/cockpit/cockpitInterimCards';
import {
  cardsCarryCodexValue,
  type GaugeCardViewModel,
} from '../../../src/cockpit/GaugeCardViewModel';
import {
  codexProbeVisibleForCockpit,
  visibleAgentsForCardVisibility,
} from '../../../src/cockpit/providerCardVisibility';
import type { CockpitFieldReason } from '../../../src/core/cockpit/CockpitState';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import {
  cleanupEvidenceSeen,
  createGuardedProbeRun,
  createGuardedSpawn,
  type FakeAppServerBehaviour,
  type GuardedChild,
  type GuardedSpawn,
  type RecordedAttemptCall,
  type RecordingAttemptRecorder,
  recordAttemptCalls,
} from '../../_helpers/fakeCodexSpawn';

const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];
const APP_SERVER_START = { requested: 'codex', mapped: 'fake-app-server' };
const RATE_LIMITS_LINE = 'method account/rateLimits/read';
const POLL_STEP_MS = 25;
const POLL_BOUND_MS = 5_000;
// The runner's own bound for confirming a child's cleanup.
const CLEANUP_BOUND_MS = 2_000;
const PROCESS_TEST_TIMEOUT_MS = 30_000;
const SNAPSHOT_SETTING = 'statusline-snapshot.json';
// The fake's reply carries absolute reset times; a wall clock one hour before
// its 5-hour reset keeps both Codex windows current.
const FIXTURE_NOW_MS = 1_781_212_269_000 - 3_600_000;
const now = (): Date => new Date(FIXTURE_NOW_MS);

interface Settings {
  readonly probe: boolean;
  readonly claudeVisible: boolean;
  readonly codexVisible: boolean;
  readonly claudeSnapshotPath: string | undefined;
  readonly pollIntervalSeconds: number;
}

const PROBE_ON: Settings = {
  probe: true,
  claudeVisible: true,
  codexVisible: true,
  claudeSnapshotPath: SNAPSHOT_SETTING,
  pollIntervalSeconds: 15,
};

interface Post {
  // The setup whose runtime posted, or the interim post that replaced it.
  readonly by: number | 'interim' | 'failed';
  readonly cards: GaugeCardViewModel[];
}

interface Built {
  readonly setup: number;
  readonly settings: Settings;
  readonly runtime: CockpitRuntime;
}

interface Gate {
  readonly promise: Promise<void>;
  open(): void;
  fail(): void;
}

interface Harness {
  settings: Settings;
  readonly lifecycle: CockpitLoopLifecycle<CockpitRuntime>;
  readonly posts: Post[];
  readonly built: Built[];
  readonly gates: Gate[];
  readonly failures: unknown[];
  // Setups (1-based, in prepare order) whose asynchronous part rejects.
  readonly failingSetups: Set<number>;
  spawnAttempts(): number;
  change(next: Partial<Settings>): void;
}

let root = '';
let guard: GuardedSpawn | undefined;
let harnesses: Harness[] = [];

function gate(): Gate {
  let open = (): void => {};
  let fail = (): void => {};
  const promise = new Promise<void>((resolve, reject) => {
    open = () => resolve();
    fail = () => reject(new Error('setup failed'));
  });
  return { promise, open, fail };
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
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

function logBytes(entry: GuardedChild): number {
  return fs.existsSync(entry.logPath) ? fs.statSync(entry.logPath).size : 0;
}

function methodsAfter(entry: GuardedChild, offset: number): string[] {
  const log = fs.existsSync(entry.logPath) ? fs.readFileSync(entry.logPath) : Buffer.alloc(0);
  return log
    .subarray(offset)
    .toString('utf8')
    .split('\n')
    .filter((line) => line.startsWith('method '));
}

function hasLogged(fake: GuardedSpawn, index: number, line: string): boolean {
  const entry = fake.children[index];
  return entry !== undefined && logLines(entry).includes(line);
}

function makeGuard(behaviour: FakeAppServerBehaviour): GuardedSpawn {
  const fake = createGuardedSpawn({
    root,
    plan: { codex: { kind: 'app-server', behaviour } },
    allowedEnvKeys: ALLOWED_ENV_KEYS,
  });
  guard = fake;
  return fake;
}

function claudeStatusline(): SourceCandidate {
  return {
    sourceTier: 'statusline_snapshot',
    producedAtMs: FIXTURE_NOW_MS,
    scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4' },
    confidence: 'high',
    session: { usedPct: 42 },
    model: 'claude-opus-4',
  };
}

function blocker(agent: 'claude-code' | 'codex', reason: CockpitFieldReason): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: 0,
    scope: { provider: agent === 'codex' ? 'openai' : 'anthropic', agent },
    unavailableReason: reason,
  };
}

function makeHarness(
  fake: GuardedSpawn,
  options: { readonly recorder?: RecordingAttemptRecorder; readonly manual?: boolean } = {},
): Harness {
  const recorder = options.recorder ?? createCodexProbeAttemptRecorder({ now });
  const posts: Post[] = [];
  const built: Built[] = [];
  const gates: Gate[] = [];
  const failures: unknown[] = [];
  const failingSetups = new Set<number>();
  let setups = 0;
  let spawnAttempts = 0;
  let lastPosted: { cards: GaugeCardViewModel[]; claudeSnapshotPath: unknown } | undefined;

  let interimBy: 'interim' | 'failed' = 'interim';
  const interimCards = createInterimCardHandlers({
    readSettings: () => ({
      'tokenGauge.display.cards.claude.visible': h.settings.claudeVisible,
      'tokenGauge.display.cards.codex.visible': h.settings.codexVisible,
      'tokenGauge.providers.codex.nativeStatusProbe': h.settings.probe,
      'tokenGauge.claude.statuslineSnapshotPath': h.settings.claudeSnapshotPath,
    }),
    post: (cards, claudeSnapshotPath) => {
      lastPosted = { cards, claudeSnapshotPath };
      posts.push({ by: interimBy, cards });
    },
    diagnostics: { record: () => {} },
    now,
    previous: () => lastPosted,
  });

  const h: Harness = {
    settings: PROBE_ON,
    posts,
    built,
    gates,
    failures,
    failingSetups,
    spawnAttempts: () => spawnAttempts,
    change(next) {
      h.settings = { ...h.settings, ...next };
      h.lifecycle.settingsChanged();
    },
    lifecycle: createCockpitLoopLifecycle<CockpitRuntime>({
      prepare: async () => {
        setups += 1;
        const setup = setups;
        const pending = gate();
        gates.push(pending);
        if (options.manual !== true) {
          void nextTurn().then(() => (failingSetups.has(setup) ? pending.fail() : pending.open()));
        }
        // Stands in for the imports and the salt the extension awaits.
        await pending.promise;
        const settings = h.settings;
        const visibility = { claude: settings.claudeVisible, codex: settings.codexVisible };
        const probeEnabled = codexProbeVisibleForCockpit(settings.probe, visibility);
        const claudeConfigured = visibility.claude && settings.claudeSnapshotPath !== undefined;
        const codexDisabled = visibility.codex && !probeEnabled;
        return () => {
          const runtime = createCockpitRuntime({
            snapshotPaths: [],
            configuredAgents: visibleAgentsForCardVisibility(visibility),
            gather: () => [
              ...(claudeConfigured ? [claudeStatusline()] : []),
              ...(codexDisabled ? [blocker('codex', 'codex_probe_disabled')] : []),
            ],
            runProbe: createGuardedProbeRun(fake, {
              probeEnabled: () => probeEnabled,
              recorder,
              now,
              onSpawnAttempt: () => {
                spawnAttempts += 1;
              },
            }),
            probeEnabled,
            pollIntervalSeconds: settings.pollIntervalSeconds,
            post: (cards) => {
              lastPosted = { cards, claudeSnapshotPath: settings.claudeSnapshotPath };
              posts.push({ by: setup, cards });
            },
            diagnostics: { record: () => {} },
            now,
            // The background poll is not under test.
            setIntervalFn: () => ({}),
            clearIntervalFn: () => {},
          });
          built.push({ setup, settings, runtime });
          return runtime;
        };
      },
      onInvalidated: () => {
        interimBy = 'interim';
        interimCards.onInvalidated();
      },
      onSetupFailed: (error) => {
        failures.push(error);
        interimBy = 'failed';
        interimCards.onSetupFailed(error);
      },
    }),
  };
  harnesses.push(h);
  return h;
}

function recordingRecorder(
  onCall: (call: RecordedAttemptCall) => void = () => {},
): RecordingAttemptRecorder {
  return recordAttemptCalls(createCodexProbeAttemptRecorder({ now: () => new Date(0) }), onCall);
}

function lastCleanup(
  recorder: RecordingAttemptRecorder,
  attempt: number,
): CodexChildCleanup | 'none' {
  return recorder.cleanupReports(attempt).at(-1) ?? 'none';
}

function codexCard(post: Post | undefined): GaugeCardViewModel {
  const card = post?.cards.find((candidate) => candidate.agent === 'codex');
  assert.ok(card, 'expected a Codex card');
  return card;
}

function claudeCard(post: Post | undefined): GaugeCardViewModel {
  const card = post?.cards.find((candidate) => candidate.agent === 'claude-code');
  assert.ok(card, 'expected a Claude card');
  return card;
}

suite('Cockpit loop lifecycle through the runtime and guarded fake app-servers', () => {
  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cockpit-lifecycle-'));
    guard = undefined;
    harnesses = [];
  });

  teardown(async () => {
    const current = guard;
    guard = undefined;
    for (const h of harnesses) h.lifecycle.dispose();
    harnesses = [];
    try {
      await current?.waitForChildrenClosed();
      current?.assertClean();
    } finally {
      current?.killRemaining();
      await current?.waitForChildrenClosed();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('LR-1 consent withdrawn mid-probe: in the same turn the old runtime is disposed and the attempt cancelled; the rate-limit request is never sent; a failing replacement changes nothing', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const fake = makeGuard('hang-ratelimits');
    const hooks: ((call: RecordedAttemptCall) => void)[] = [];
    const recorder = recordingRecorder((call) => {
      for (const hook of hooks) hook(call);
    });
    const h = makeHarness(fake, { recorder });

    interface AtWithdrawal {
      readonly current: CockpitRuntime | undefined;
      readonly oldPollActive: boolean;
      readonly outcome: string;
      readonly stage: string;
      readonly terminationRequested: boolean;
      readonly codexReason: string | undefined;
      readonly postsBefore: number;
    }
    let atWithdrawal: AtWithdrawal | undefined;
    // Withdraw as soon as the child has started, before any reply from it can be
    // read: the probe is in flight but has not sent its rate-limit request.
    hooks.push((call) => {
      if (call.method !== 'childStarted' || call.attempt !== 1) return;
      process.nextTick(() => {
        const old = h.built[0]?.runtime;
        const postsBefore = h.posts.length;
        h.failingSetups.add(2);
        h.change({ probe: false });
        const snapshot = recorder.snapshot();
        atWithdrawal = {
          current: h.lifecycle.current(),
          oldPollActive: old?.loop.diagnosticsSnapshot().pollActive ?? true,
          outcome: snapshot.outcome,
          stage: snapshot.stage,
          terminationRequested:
            fake.children[0]?.terminationRequests.some((request) => request.succeeded) ?? false,
          codexReason: codexCard(h.posts.at(-1)).reason,
          postsBefore,
        };
      });
    });

    const first = await h.lifecycle.ensure();
    assert.ok(first !== undefined);
    const withdrawn = await waitFor(() => atWithdrawal !== undefined);
    assert.ok(withdrawn, 'the startup probe never started its child');
    assert.deepEqual(atWithdrawal, {
      current: undefined,
      oldPollActive: false,
      outcome: 'cancelled',
      stage: 'spawned',
      terminationRequested: true,
      codexReason: 'codex_probe_disabled',
      postsBefore: 0,
    });

    // The replacement's setup rejects.
    const failed = await waitFor(() => h.failures.length === 1);
    assert.ok(failed, 'the replacement setup never failed');
    const [child] = fake.children;
    await child.closed;
    await nextTurn();

    assert.ok(!logLines(child).includes(RATE_LIMITS_LINE), 'the rate-limit request was sent');
    assert.equal(h.lifecycle.current(), undefined);
    assert.equal(first.loop.diagnosticsSnapshot().pollActive, false);
    assert.equal(recorder.snapshot().outcome, 'cancelled');
    assert.deepEqual(
      h.posts.map((post) => post.by),
      ['interim', 'failed'],
      'the old runtime never posted',
    );
    assert.equal(codexCard(h.posts.at(-1)).reason, 'codex_probe_disabled');
    assert.deepEqual(fake.starts, [APP_SERVER_START]);
    assert.equal(h.spawnAttempts(), 1);
    assert.equal(recorder.begun(), 1, 'no further probe attempt');
    assert.deepEqual(
      h.built.map((entry) => entry.setup),
      [1],
    );
  });

  test('LR-2 failed replacement setup with consent on: interim Codex unavailable, Claude kept as last-known, no empty list, the old loop never posts again', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const fake = makeGuard('reply');
    const h = makeHarness(fake);
    const old = await h.lifecycle.ensure();
    assert.ok(old !== undefined);
    const posted = await waitFor(() => h.posts.some((post) => post.by === 1));
    assert.ok(posted, 'the first runtime never posted');
    const shown = h.posts.at(-1);
    assert.equal(claudeCard(shown).session.usedPct, 42);
    assert.equal(typeof codexCard(shown).session.usedPct, 'number', 'a Codex value was shown');
    const startsBefore = fake.starts.length;
    const postsBefore = h.posts.length;

    h.failingSetups.add(2);
    h.change({ pollIntervalSeconds: 12 });
    const failed = await waitFor(() => h.failures.length === 1);
    assert.ok(failed, 'the replacement setup never failed');
    // A disposed loop's refresh settles without posting.
    await old.loop.refresh('manual');
    await nextTurn();

    const after = h.posts.slice(postsBefore);
    assert.deepEqual(
      after.map((post) => post.by),
      ['interim', 'failed'],
    );
    for (const post of h.posts) assert.ok(post.cards.length > 0, 'an empty card list was posted');
    const last = after.at(-1);
    const codex = codexCard(last);
    assert.equal(codex.reason, 'codex_native_status_unavailable');
    assert.equal(codex.session.usedPct, undefined, 'no Codex value carried');
    assert.equal(codex.weekly.usedPct, undefined, 'no Codex value carried');
    const claude = claudeCard(last);
    assert.equal(claude.session.usedPct, 42);
    assert.equal(claude.session.state, 'degraded');
    assert.equal(claude.reason, 'native_temporarily_unavailable');
    assert.equal(claude.freshness, 'degraded');
    assert.equal(h.lifecycle.current(), undefined);
    assert.equal(fake.starts.length, startsBefore, 'nothing probes after the failed setup');
  });

  test('LR-3 five rapid settings changes while a probe is in flight: one active attempt at a time, termination requested before each replacement, superseded attempts publish nothing, cleanup confirmed within the bound', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const owned = makeGuard('hang-ratelimits');
    const invalidatedAt = new Map<number, number>();
    const confirmations: { attempt: number; evidence: boolean; elapsedMs: number }[] = [];
    const recorder = recordingRecorder((call) => {
      if (call.method !== 'cleanup' || call.value !== 'confirmed') return;
      const entry = owned.children[call.attempt - 1];
      const since = invalidatedAt.get(call.attempt);
      confirmations.push({
        attempt: call.attempt,
        evidence: entry !== undefined && cleanupEvidenceSeen(owned, entry),
        elapsedMs: since === undefined ? Number.NaN : performance.now() - since,
      });
    });

    interface AtStart {
      readonly preceding: readonly ('active' | 'termination-requested' | 'closed')[];
      readonly cleanup: readonly (CodexChildCleanup | 'none')[];
      readonly started: readonly boolean[];
      readonly failedRequests: number;
    }
    const atStart: AtStart[] = [];
    const spawn = (command: string, args: readonly string[], options: SpawnOptions) => {
      atStart.push({
        preceding: owned.children.map((entry) => {
          if (entry.isClosed()) return 'closed';
          return entry.terminationRequests.some((request) => request.succeeded)
            ? 'termination-requested'
            : 'active';
        }),
        cleanup: owned.children.map((_, index) => lastCleanup(recorder, index + 1)),
        started: owned.children.map((_, index) => recorder.childStarted(index + 1)),
        failedRequests: owned.children
          .flatMap((entry) => entry.terminationRequests)
          .filter((request) => !request.succeeded).length,
      });
      return owned.spawn(command, args, options);
    };
    const fake: GuardedSpawn = { ...owned, spawn: spawn as unknown as GuardedSpawn['spawn'] };
    const h = makeHarness(fake, { recorder });

    // Bytes each child had logged when its runtime was invalidated.
    const logAtInvalidation = new Map<number, number>();
    const invalidateCurrent = (pollIntervalSeconds: number): void => {
      const attempt = recorder.begun();
      const entry = owned.children[attempt - 1];
      if (entry !== undefined && !invalidatedAt.has(attempt)) {
        logAtInvalidation.set(attempt, logBytes(entry));
        invalidatedAt.set(attempt, performance.now());
      }
      h.change({ pollIntervalSeconds });
    };

    await h.lifecycle.ensure();
    const inFlight = async (index: number): Promise<void> => {
      const waiting = await waitFor(() => hasLogged(owned, index, RATE_LIMITS_LINE));
      assert.ok(waiting, `probe ${index + 1} never reached account/rateLimits/read`);
    };
    await inFlight(0);
    invalidateCurrent(14);
    await inFlight(1);
    invalidateCurrent(13);
    await inFlight(2);
    invalidateCurrent(12);
    await inFlight(3);
    // Two changes in the same turn: the first of them never builds.
    invalidateCurrent(11);
    invalidateCurrent(10);
    await inFlight(4);
    const postsBeforeEnd = h.posts.length;

    // Only the last settings' runtime is active.
    const current = h.lifecycle.current();
    assert.ok(current !== undefined);
    assert.deepEqual(
      h.built.map((entry) => entry.settings.pollIntervalSeconds),
      [15, 14, 13, 12, 10],
    );
    assert.equal(h.built.at(-1)?.runtime, current);
    for (const entry of h.built.slice(0, -1)) {
      assert.equal(entry.runtime.loop.diagnosticsSnapshot().pollActive, false);
    }
    assert.equal(current.loop.diagnosticsSnapshot().pollActive, true);

    // At most one active, non-cancelled attempt: every earlier attempt was
    // cancelled or finished before the next one began.
    const begins = recorder.calls
      .map((call, index) => ({ call, index }))
      .filter(({ call }) => call.method === 'begin');
    assert.equal(begins.length, 5);
    for (const { call, index } of begins) {
      const earlier = recorder.calls.slice(0, index);
      for (let attempt = 1; attempt < call.attempt; attempt += 1) {
        const ended = earlier.some(
          (prior) =>
            prior.attempt === attempt && (prior.method === 'cancel' || prior.method === 'finish'),
        );
        assert.ok(ended, `attempt ${attempt} was still active when attempt ${call.attempt} began`);
      }
    }

    // Before each replacement start, every preceding child had a successful
    // termination request and was cleaning up.
    assert.deepEqual(
      atStart.map((record) => record.preceding.length),
      [0, 1, 2, 3, 4],
    );
    for (const [index, record] of atStart.entries()) {
      assert.ok(!record.preceding.includes('active'), `start ${index + 1}: ${record.preceding}`);
      assert.deepEqual(
        record.started,
        record.preceding.map(() => true),
      );
      for (const cleanup of record.cleanup) {
        assert.ok(['pending', 'confirmed'].includes(cleanup), `start ${index + 1}: ${cleanup}`);
      }
      assert.equal(record.failedRequests, 0);
    }

    logAtInvalidation.set(5, logBytes(owned.children[4]));
    invalidatedAt.set(5, performance.now());
    h.lifecycle.dispose();

    // Every child closes, each cleanup is confirmed on evidence within the
    // runner's bound, and no request reached a child after its invalidation.
    const numbers = [1, 2, 3, 4, 5];
    const ended = await waitFor(() =>
      numbers.every((attempt) =>
        ['confirmed', 'unconfirmed'].includes(lastCleanup(recorder, attempt)),
      ),
    );
    assert.ok(ended, 'an attempt never reported the end of its cleanup');
    assert.deepEqual(
      numbers.map((attempt) => lastCleanup(recorder, attempt)),
      numbers.map(() => 'confirmed'),
    );
    assert.deepEqual(confirmations.map((entry) => entry.attempt).sort(), numbers);
    for (const entry of confirmations) {
      assert.ok(entry.evidence, `attempt ${entry.attempt}: confirmed without cleanup evidence`);
      assert.ok(
        entry.elapsedMs < CLEANUP_BOUND_MS,
        `attempt ${entry.attempt}: confirmed after ${entry.elapsedMs} ms`,
      );
    }
    for (const [index, entry] of owned.children.entries()) {
      const closed = await waitFor(() => entry.isClosed(), CLEANUP_BOUND_MS);
      assert.ok(closed, `child ${index + 1} did not close within ${CLEANUP_BOUND_MS} ms`);
      const request = entry.terminationRequests.find((candidate) => candidate.succeeded);
      assert.ok(request !== undefined, `child ${index + 1}: no successful termination request`);
      assert.deepEqual(methodsAfter(entry, request.logBytes), [], `child ${index + 1}`);
      const offset = logAtInvalidation.get(index + 1);
      assert.ok(offset !== undefined);
      assert.deepEqual(methodsAfter(entry, offset), [], `child ${index + 1} after invalidation`);
    }

    // Superseded attempts publish nothing and never change the newest record.
    assert.ok(
      h.posts.every((post) => typeof post.by !== 'number'),
      'a superseded runtime posted',
    );
    for (const entry of h.built.slice(0, -1)) await entry.runtime.loop.refresh('manual');
    assert.equal(h.posts.length, postsBeforeEnd, 'a disposed runtime posted');
    for (const call of recorder.calls) {
      if (call.attempt === call.latest) continue;
      const label = `attempt ${call.attempt} ${call.method} after attempt ${call.latest}`;
      assert.deepEqual(call.after, call.before, `${label} changed the snapshot`);
      if (call.method === 'cleanup') assert.equal(call.recorded, false, `${label} was recorded`);
    }
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'cancelled');
    assert.equal(snapshot.childCleanup, 'confirmed', "the newest attempt's own cleanup");
    assert.deepEqual(owned.violations, []);
    assert.deepEqual(
      owned.starts,
      numbers.map(() => APP_SERVER_START),
    );
  });

  test('LR-4 a retry after a failed setup, with consent switched off in between, starts no app-server', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const fake = makeGuard('reply');
    const recorder = recordingRecorder();
    const h = makeHarness(fake, { recorder });
    await h.lifecycle.ensure();
    const posted = await waitFor(() => h.posts.some((post) => post.by === 1));
    assert.ok(posted, 'the first runtime never posted');
    assert.deepEqual(fake.starts, [APP_SERVER_START]);

    h.failingSetups.add(2);
    h.change({ pollIntervalSeconds: 12 });
    const failed = await waitFor(() => h.failures.length === 1);
    assert.ok(failed, 'the replacement setup never failed');

    h.change({ probe: false });
    const retried = await h.lifecycle.ensure();
    assert.ok(retried !== undefined);
    await retried.loop.refresh('manual');
    const again = await h.lifecycle.ensure();
    assert.equal(again, retried);
    await again?.loop.refresh('manual');

    assert.deepEqual(fake.starts, [APP_SERVER_START], 'the retried runtime started no app-server');
    assert.equal(h.spawnAttempts(), 1);
    assert.equal(recorder.begun(), 1);
    assert.deepEqual(
      h.built.map((entry) => [entry.setup, entry.settings.probe]),
      [
        [1, true],
        [3, false],
      ],
    );
    assert.equal(retried.loop.diagnosticsSnapshot().probeEnabled, false);
    assert.equal(codexCard(h.posts.at(-1)).reason, 'codex_probe_disabled');
  });

  test('LR-5 out-of-order setup: the older setup resolving last constructs and posts nothing; diagnostics follow the newer generation only', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const fake = makeGuard('reply');

    // Older setup with consent on, newer with consent off: had the older one
    // constructed, a second runtime would exist and post.
    const recorder = recordingRecorder();
    const h = makeHarness(fake, { recorder, manual: true });
    const first = h.lifecycle.ensure();
    await nextTurn();
    h.change({ probe: false });
    const second = h.lifecycle.ensure();
    h.gates[1].open();
    const newer = await second;
    h.gates[0].open();
    assert.equal(await first, newer, 'the older caller follows the newer generation');
    await nextTurn();
    assert.ok(newer !== undefined);
    assert.equal(h.lifecycle.current(), newer);
    assert.deepEqual(
      h.built.map((entry) => entry.setup),
      [2],
    );
    await newer.loop.refresh('manual');
    assert.ok(
      h.posts.every((post) => post.by !== 1),
      'the older setup posted',
    );
    assert.deepEqual(fake.starts, [], 'the older consent was revived');
    assert.equal(recorder.snapshot().outcome, 'never_run');
    assert.equal(newer.loop.diagnosticsSnapshot().probeEnabled, false);
    assert.equal(newer.codexRetention.diagnosticsSnapshot().probeEnabled, false);

    // The reverse: the newer setup probes, and the diagnostics are its own. Had
    // the older setup constructed, it would have started a second probe.
    const recorder2 = recordingRecorder();
    const h2 = makeHarness(fake, { recorder: recorder2, manual: true });
    h2.settings = { ...PROBE_ON, probe: false };
    const first2 = h2.lifecycle.ensure();
    await nextTurn();
    h2.change({ probe: true });
    const second2 = h2.lifecycle.ensure();
    h2.gates[1].open();
    const newer2 = await second2;
    assert.ok(newer2 !== undefined);
    const probed = await waitFor(() => h2.posts.some((post) => post.by === 2));
    assert.ok(probed, 'the newer runtime never posted');
    h2.gates[0].open();
    assert.equal(await first2, newer2);
    await nextTurn();
    assert.deepEqual(
      h2.built.map((entry) => entry.setup),
      [2],
    );
    assert.ok(h2.posts.every((post) => post.by !== 1));
    assert.equal(recorder2.begun(), 1);
    assert.equal(recorder2.snapshot().outcome, 'succeeded');
    assert.equal(newer2.loop.diagnosticsSnapshot().probeEnabled, true);
    assert.equal(newer2.codexRetention.diagnosticsSnapshot().probeEnabled, true);
    assert.deepEqual(fake.starts, [APP_SERVER_START]);
  });
});

suite('Cockpit loop lifecycle: a failed setup through the production interim-card handlers', () => {
  const HIDDEN_CODEX: InterimCardSettings = {
    'tokenGauge.display.cards.claude.visible': true,
    'tokenGauge.display.cards.codex.visible': false,
    'tokenGauge.providers.codex.nativeStatusProbe': true,
    'tokenGauge.claude.statuslineSnapshotPath': SNAPSHOT_SETTING,
  };
  const BOTH_VISIBLE: InterimCardSettings = {
    ...HIDDEN_CODEX,
    'tokenGauge.display.cards.codex.visible': true,
  };
  const REBUILD_FAILED = {
    ruleId: 'cockpit-rebuild-failed',
    status: 'error',
    severity: 'error',
    details: { phase: 'settings-rebuild', code: 'unknown-with-error-name' },
  };

  function failingLifecycle(prepare: () => Promise<(() => CockpitRuntime) | undefined>) {
    const state = { settings: HIDDEN_CODEX };
    const posts: GaugeCardViewModel[][] = [];
    const records: unknown[] = [];
    const lifecycle = createCockpitLoopLifecycle<CockpitRuntime>({
      prepare,
      ...createInterimCardHandlers({
        readSettings: () => state.settings,
        post: (cards) => {
          posts.push(cards);
        },
        diagnostics: { record: (entry) => records.push(entry) },
        now,
      }),
    });
    return { state, posts, records, lifecycle };
  }

  test('S1 a failed setup posts the failure interim for the current settings, records one entry, leaves no runtime, and the next ensure prepares again', async () => {
    const read: InterimCardSettings[] = [];
    const s = failingLifecycle(async () => {
      read.push(s.state.settings);
      throw new Error('setup failed');
    });

    await assert.rejects(s.lifecycle.ensure(), /setup failed/);
    assert.equal(s.lifecycle.current(), undefined);
    assert.deepEqual(s.records, [REBUILD_FAILED]);
    assert.equal(s.posts.length, 1);
    const [first] = s.posts;
    assert.deepEqual(
      first.map((card) => [card.agent, card.reason]),
      [['claude-code', 'no_candidate']],
    );
    assert.equal(cardsCarryCodexValue(first), false);

    s.state.settings = BOTH_VISIBLE;
    await assert.rejects(s.lifecycle.ensure(), /setup failed/);
    assert.deepEqual(read, [HIDDEN_CODEX, BOTH_VISIBLE], 'prepared from the then-current settings');
    assert.equal(s.lifecycle.current(), undefined);
    assert.deepEqual(s.records, [REBUILD_FAILED, REBUILD_FAILED]);
    const second = s.posts.at(-1) ?? [];
    assert.deepEqual(
      second.map((card) => [card.agent, card.reason]),
      [
        ['claude-code', 'no_candidate'],
        ['codex', 'codex_native_status_unavailable'],
      ],
    );
    assert.equal(cardsCarryCodexValue(second), false);
  });

  test('S2 a failure of an obsolete setup posts nothing and records nothing', async () => {
    const first = gate();
    let prepares = 0;
    const s = failingLifecycle(async () => {
      prepares += 1;
      if (prepares === 1) await first.promise;
      return undefined;
    });
    const ensuring = s.lifecycle.ensure();
    await nextTurn();
    s.lifecycle.settingsChanged();
    const postsAfterChange = s.posts.length;
    assert.equal(postsAfterChange, 1, 'the change posts the rebuilding interim');
    first.fail();
    assert.equal(await ensuring, undefined);
    await nextTurn();
    assert.ok(prepares >= 2, 'the change started a newer setup');
    assert.equal(s.posts.length, postsAfterChange, 'the obsolete failure posted');
    assert.deepEqual(s.records, [], 'the obsolete failure was recorded');
  });
});
