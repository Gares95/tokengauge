// The cockpit pipeline through the production runtime: the real gates, pass,
// loop and card builder exactly as the extension composes them, fed by a fake
// gather and an in-process probe that starts nothing, on fake clocks. The tests
// never compose the transform chain themselves; the spies only observe what the
// chain hands to the Claude gate, the Codex retention gate, the stabilization pass
// and the card builder. Two tests run the production probe run against guarded
// Node fake app-servers.

import * as assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type CodexProbeAttemptSnapshot,
  codexProbeDiagnosticsLines,
  createCodexProbeAttemptRecorder,
} from '../../../src/adapters/codex/CodexProbeAttemptRecorder';
import * as claudeGateModule from '../../../src/cockpit/ClaudeSnapshotStabilityGate';
import { type CockpitRuntime, createCockpitRuntime } from '../../../src/cockpit/CockpitRuntime';
import * as passModule from '../../../src/cockpit/CockpitStabilizationPass';
import * as retentionModule from '../../../src/cockpit/CodexProbeRetentionGate';
import {
  buildGaugeCardViewModels,
  cardsCarryCodexValue,
  type GaugeCardViewModel,
  primaryLimitWindow,
} from '../../../src/cockpit/GaugeCardViewModel';
import * as loopModule from '../../../src/cockpit/NativeStatusRefreshLoop';
import type { CockpitFieldReason } from '../../../src/core/cockpit/CockpitState';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import { checkCodexNativeSource } from '../../../src/core/sourceDoctor/checkCodexNativeSource';
import { renderNativeSourceDoctorReport } from '../../../src/core/sourceDoctor/renderNativeSourceDoctorReport';
import {
  buildCockpitStatusTooltip,
  formatCockpitStatusBarText,
} from '../../../src/status/StatusBarUsageItem';
import {
  cleanupEvidenceSeen,
  createGuardedProbeRun,
  createGuardedSpawn,
  FAKE_ERROR_REPLY_CANARY,
  type FakeAppServerBehaviour,
  type GuardedSpawn,
  type GuardedSpawnOptions,
  OWNS_PROCESS_GROUPS,
  recordAttemptCalls,
} from '../../_helpers/fakeCodexSpawn';

const NOW_MS = Date.parse('2026-06-11T12:00:00.000Z');

const restorers: (() => void)[] = [];

// Replaces a module export for one test. The runtime calls its imports through
// the module object, so the replacement is what it constructs.
function replaceExport<M extends object, K extends keyof M>(target: M, key: K, value: M[K]): void {
  const original = target[key];
  assert.ok(Reflect.set(target, key, value), `cannot replace ${String(key)}`);
  restorers.push(() => {
    Reflect.set(target, key, original);
  });
}

function claudeStatusline(producedAtMs: number): SourceCandidate {
  return {
    sourceTier: 'statusline_snapshot',
    producedAtMs,
    scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4' },
    confidence: 'high',
    session: { usedPct: 42 },
    model: 'claude-opus-4',
  };
}

function codexStatus(producedAtMs: number): SourceCandidate {
  return {
    sourceTier: 'codex_status_snapshot',
    producedAtMs,
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'high',
    session: { usedPct: 12, leftPct: 88 },
    weekly: { usedPct: 30, leftPct: 70 },
  };
}

function makeRuntime(now: () => Date, posts: GaugeCardViewModel[][]): CockpitRuntime {
  return createCockpitRuntime({
    snapshotPaths: [],
    configuredAgents: ['claude-code', 'codex'],
    gather: () => [claudeStatusline(now().getTime())],
    runProbe: async () => [codexStatus(now().getTime())],
    probeEnabled: true,
    pollIntervalSeconds: 15,
    post: (viewModels) => {
      posts.push(viewModels);
    },
    diagnostics: { record: () => {} },
    now,
    setIntervalFn: () => ({}),
    clearIntervalFn: () => {},
  });
}

suite('Cockpit runtime — Codex pipeline', () => {
  teardown(() => {
    for (const restore of restorers.splice(0).reverse()) restore();
  });

  test('Fresh Claude and Codex values reach the status bar and tooltip as pinned text', async () => {
    const posts: GaugeCardViewModel[][] = [];
    const runtime = makeRuntime(() => new Date(NOW_MS), posts);
    // Settles the startup refresh, which probes.
    await runtime.loop.refresh('poll');
    runtime.dispose();

    const cards = posts[0];
    assert.ok(cards !== undefined, 'the startup refresh posted no cards');
    const text = formatCockpitStatusBarText(cards);
    assert.equal(text, 'TG: Claude 42% 5h · Codex 12% 5h');
    assert.ok(!text.includes('(last known)'));
    assert.equal(
      buildCockpitStatusTooltip(cards),
      [
        'TokenGauge',
        'Claude Code (claude-opus-4)',
        '  5-hour: 42% used',
        '  Reported by Claude Code; not an official billing total.',
        'Codex',
        '  5-hour: 12% used',
        '  Weekly: 30% used',
        '  Reported by Codex; not an official billing total.',
        'Click to open the TokenGauge Cockpit.',
        'For technical details, run TokenGauge: Cockpit Diagnostics.',
      ].join('\n'),
    );
  });

  test('The transform hands the evaluation instant to the Claude gate and the stabilization pass', async () => {
    const contexts: loopModule.RefreshTransformContext[] = [];
    const settleInstants: number[] = [];
    const passInputs: { candidates: readonly SourceCandidate[]; evaluatedAtMs?: number }[] = [];

    const createLoop = loopModule.createNativeStatusRefreshLoop;
    replaceExport(loopModule, 'createNativeStatusRefreshLoop', (options) => {
      const transform = options.transformCandidates;
      assert.ok(transform !== undefined, 'the runtime wires a transform');
      return createLoop({
        ...options,
        transformCandidates: (merged, context) => {
          contexts.push(context);
          return transform(merged, context);
        },
      });
    });
    const createGate = claudeGateModule.createClaudeSnapshotStabilityGate;
    replaceExport(claudeGateModule, 'createClaudeSnapshotStabilityGate', (deps) => {
      const gate = createGate(deps);
      return {
        step: (candidates) => gate.step(candidates),
        settle: (candidates, evaluatedAtMs) => {
          settleInstants.push(evaluatedAtMs);
          return gate.settle(candidates, evaluatedAtMs);
        },
      };
    });
    const createPass = passModule.createCockpitStabilizationPass;
    replaceExport(passModule, 'createCockpitStabilizationPass', (options) => {
      const pass = createPass(options);
      return {
        step: (candidates, evaluatedAtMs) => {
          passInputs.push({ candidates, evaluatedAtMs });
          return pass.step(candidates, evaluatedAtMs);
        },
      };
    });

    // Every clock read returns a new instant, so two separate reads never agree.
    let clockMs = NOW_MS;
    const now = (): Date => {
      clockMs += 1;
      return new Date(clockMs);
    };
    const runtime = makeRuntime(now, []);
    await runtime.loop.refresh('poll');
    await runtime.loop.refresh('manual');
    runtime.dispose();

    assert.equal(contexts.length, 3, 'startup, poll and manual ticks');
    assert.deepEqual(
      settleInstants,
      contexts.map((context) => context.evaluatedAtMs),
    );
    assert.deepEqual(
      passInputs.map((input) => input.evaluatedAtMs),
      contexts.map((context) => context.evaluatedAtMs),
    );
    const probed = passInputs[0].candidates.find((c) => c.scope.agent === 'codex');
    assert.equal(probed?.session?.usedPct, 12, 'the pass sees the retained probe result');
  });
});

const SECOND = 1000;
const PROCESS_TEST_TIMEOUT_MS = 20_000;

// One probe outcome per probe attempt, built at the probe's wall time; the last one
// repeats. A step that throws makes the probe reject without an abort.
type ProbeStep = (atMs: number) => readonly SourceCandidate[];

function codexReply(atMs: number, session?: number, weekly?: number): SourceCandidate {
  return {
    sourceTier: 'codex_status_snapshot',
    producedAtMs: atMs,
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'medium',
    ...(session !== undefined ? { session: { usedPct: session, leftPct: 100 - session } } : {}),
    ...(weekly !== undefined ? { weekly: { usedPct: weekly, leftPct: 100 - weekly } } : {}),
    agentVersion: 'codex/0.137.0',
  };
}

function codexFailure(reason: CockpitFieldReason, atMs: number): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: atMs,
    scope: { provider: 'openai', agent: 'codex' },
    unavailableReason: reason,
  };
}

const runtimes: CockpitRuntime[] = [];

// Records what the chain hands to the card builder, then builds the cards with the
// builder the loop would use: the production one unless an outer recorder wraps it.
function recordBuiltCandidates(recorded: (readonly SourceCandidate[])[]): void {
  const createLoop = loopModule.createNativeStatusRefreshLoop;
  replaceExport(loopModule, 'createNativeStatusRefreshLoop', (options) => {
    const build = options.buildViewModels ?? buildGaugeCardViewModels;
    return createLoop({
      ...options,
      buildViewModels: (buildOptions) => {
        recorded.push(buildOptions.candidates);
        return build(buildOptions);
      },
    });
  });
}

interface CodexTick {
  readonly cards: GaugeCardViewModel[];
  readonly card: GaugeCardViewModel;
  readonly candidate: SourceCandidate | undefined;
  readonly diag: retentionModule.CodexProbeRetentionDiagnosticsSnapshot;
}

interface CodexPipeline {
  readonly runtime: CockpitRuntime;
  readonly posts: GaugeCardViewModel[][];
  // What each probe attempt returned to the loop, which merges it into the gate input.
  readonly probeReturns: (readonly SourceCandidate[])[];
  probes(): number;
  tick(atMs: number): Promise<CodexTick>;
}

function codexPipeline(
  steps: readonly ProbeStep[],
  startMs: number,
  runProbe?: (signal: AbortSignal) => Promise<readonly SourceCandidate[]>,
): CodexPipeline {
  const recorded: (readonly SourceCandidate[])[] = [];
  recordBuiltCandidates(recorded);
  const posts: GaugeCardViewModel[][] = [];
  const probeReturns: (readonly SourceCandidate[])[] = [];
  let clockMs = startMs;
  let probes = 0;
  const scripted = async (): Promise<readonly SourceCandidate[]> => {
    const step = steps[Math.min(probes, steps.length - 1)] as ProbeStep;
    probes += 1;
    return step(clockMs);
  };
  const runtime = createCockpitRuntime({
    snapshotPaths: [],
    configuredAgents: ['codex'],
    gather: () => [],
    runProbe: async (signal) => {
      const out = await (runProbe ?? scripted)(signal);
      probeReturns.push(out);
      return out;
    },
    probeEnabled: true,
    pollIntervalSeconds: 15,
    post: (viewModels) => {
      posts.push(viewModels);
    },
    diagnostics: { record: () => {} },
    now: () => new Date(clockMs),
    monotonicNowMs: () => clockMs,
    setIntervalFn: () => ({}),
    clearIntervalFn: () => {},
  });
  runtimes.push(runtime);
  return {
    runtime,
    posts,
    probeReturns,
    probes: () => probes,
    async tick(atMs: number): Promise<CodexTick> {
      clockMs = atMs;
      await runtime.loop.refresh('poll');
      const cards = posts.at(-1);
      assert.ok(cards !== undefined, 'nothing was posted');
      const card = cards.find((c) => c.agent === 'codex');
      assert.ok(card !== undefined, 'no Codex card');
      const candidate = recorded.at(-1)?.find((c) => c.scope.agent === 'codex');
      return { cards, card, candidate, diag: runtime.codexRetention.diagnosticsSnapshot() };
    },
  };
}

interface TickExpectation {
  readonly freshness: GaugeCardViewModel['freshness'];
  readonly reason: CockpitFieldReason | undefined;
  readonly producedAtMs: number;
  readonly bar: string;
  readonly step: retentionModule.CodexRetentionStepRuleId;
  readonly tier: retentionModule.CodexFreshnessTier;
}

function assertTick(tick: CodexTick, expected: TickExpectation, label: string): void {
  assert.equal(tick.card.freshness, expected.freshness, `${label}: card state`);
  assert.equal(tick.card.reason, expected.reason, `${label}: card reason`);
  assert.equal(tick.candidate?.producedAtMs, expected.producedAtMs, `${label}: evidence time`);
  assert.equal(formatCockpitStatusBarText(tick.cards), expected.bar, `${label}: status bar`);
  assert.equal(tick.diag.lastStepRuleId, expected.step, `${label}: step`);
  assert.equal(tick.diag.freshnessTier, expected.tier, `${label}: tier`);
  assert.equal(tick.diag.lastAppliedReason, expected.reason, `${label}: applied reason`);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

suite('Cockpit runtime — held Codex values stay anchored to their evidence', () => {
  let guard: GuardedSpawn | undefined;
  let root = '';
  const processGuards: { readonly fake: GuardedSpawn; readonly root: string }[] = [];

  function startGuard(behaviour: FakeAppServerBehaviour): GuardedSpawn {
    const guardRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-anchor-'));
    const fake = createGuardedSpawn({
      root: guardRoot,
      plan: { codex: { kind: 'app-server', behaviour } },
      allowedEnvKeys: ['PATH', 'HOME', 'SHELL'],
    });
    processGuards.push({ fake, root: guardRoot });
    return fake;
  }

  teardown(async () => {
    for (const runtime of runtimes.splice(0)) runtime.dispose();
    for (const restore of restorers.splice(0).reverse()) restore();
    for (const started of processGuards.splice(0)) {
      try {
        await started.fake.waitForChildrenClosed();
        started.fake.assertClean();
      } finally {
        started.fake.killRemaining();
        await started.fake.waitForChildrenClosed();
        fs.rmSync(started.root, { recursive: true, force: true });
      }
    }
    const current = guard;
    guard = undefined;
    if (current === undefined) return;
    try {
      await current.waitForChildrenClosed();
      current.assertClean();
    } finally {
      current.killRemaining();
      await current.waitForChildrenClosed();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('The runtime hands the retention gate the evaluation instant and whether a probe ran', async () => {
    const contexts: loopModule.RefreshTransformContext[] = [];
    const gateOptions: (retentionModule.CodexProbeRetentionStepOptions | undefined)[] = [];
    const createLoop = loopModule.createNativeStatusRefreshLoop;
    replaceExport(loopModule, 'createNativeStatusRefreshLoop', (options) => {
      const transform = options.transformCandidates;
      assert.ok(transform !== undefined, 'the runtime wires a transform');
      return createLoop({
        ...options,
        transformCandidates: (merged, context) => {
          contexts.push(context);
          return transform(merged, context);
        },
      });
    });
    const createGate = retentionModule.createCodexProbeRetentionGate;
    replaceExport(retentionModule, 'createCodexProbeRetentionGate', (options) => {
      const gate = createGate(options);
      return {
        step: (candidates, stepOptions) => {
          gateOptions.push(stepOptions);
          return gate.step(candidates, stepOptions);
        },
        diagnosticsSnapshot: () => gate.diagnosticsSnapshot(),
      };
    });
    let clockMs = NOW_MS;
    const now = (): Date => {
      clockMs += 1;
      return new Date(clockMs);
    };
    const runtime = makeRuntime(now, []);
    runtimes.push(runtime);
    await runtime.loop.refresh('poll');
    await runtime.loop.refresh('manual');

    assert.equal(contexts.length, 3, 'startup, poll and manual ticks');
    assert.deepEqual(
      gateOptions,
      contexts.map((context) => ({
        resetRetainedProbeState: context.manualProbeRefresh,
        evaluatedAtMs: context.evaluatedAtMs,
        probeAttempted: context.probeAttempted,
      })),
    );
    assert.deepEqual(
      contexts.map((context) => context.probeAttempted),
      [true, false, true],
    );
  });

  test('A failed probe marks the held value last known until a supporting probe, at its own evidence time', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexReply(t, undefined, 30)],
        (t) => [codexFailure('codex_probe_timeout', t)],
        (t) => [codexFailure('codex_probe_timeout', t)],
        (t) => [codexReply(t, undefined, 30)],
      ],
      NOW_MS,
    );
    const failed: TickExpectation = {
      freshness: 'degraded',
      reason: 'codex_probe_temporarily_unavailable',
      producedAtMs: NOW_MS,
      bar: 'TG: Codex 30% weekly (last known)',
      step: 'codex_retention_retained_degraded',
      tier: 'retained',
    };
    assertTick(
      await pipeline.tick(NOW_MS),
      {
        freshness: 'fresh',
        reason: undefined,
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 30% weekly',
        step: 'codex_retention_held_fresh',
        tier: 'fresh',
      },
      'valid',
    );
    assertTick(await pipeline.tick(NOW_MS + 60 * SECOND), failed, 'failure tick');
    for (const seconds of [75, 90, 105]) {
      assertTick(await pipeline.tick(NOW_MS + seconds * SECOND), failed, `no-probe ${seconds} s`);
    }
    assertTick(await pipeline.tick(NOW_MS + 120 * SECOND), failed, 'repeated failure');
    assertTick(await pipeline.tick(NOW_MS + 135 * SECOND), failed, 'no-probe 135 s');
    assert.equal(pipeline.probes(), 3, 'probes at 0 s, 60 s and 120 s only');
    const recovered = NOW_MS + 180 * SECOND;
    assertTick(
      await pipeline.tick(recovered),
      {
        freshness: 'fresh',
        reason: undefined,
        producedAtMs: recovered,
        bar: 'TG: Codex 30% weekly',
        step: 'codex_retention_accepted_fresh',
        tier: 'fresh',
      },
      'recovery with an equal reading',
    );
    assertTick(
      await pipeline.tick(NOW_MS + 195 * SECOND),
      {
        freshness: 'fresh',
        reason: undefined,
        producedAtMs: recovered,
        bar: 'TG: Codex 30% weekly',
        step: 'codex_retention_held_fresh',
        tier: 'fresh',
      },
      'no-probe after recovery',
    );
  });

  test('A lower-only success after a failure keeps the value last known', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexReply(t, undefined, 30)],
        (t) => [codexFailure('codex_probe_timeout', t)],
        (t) => [codexReply(t, undefined, 25)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    await pipeline.tick(NOW_MS + 60 * SECOND);
    assertTick(
      await pipeline.tick(NOW_MS + 120 * SECOND),
      {
        freshness: 'degraded',
        reason: 'codex_probe_stale',
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 30% weekly (last known)',
        step: 'codex_retention_held_stale',
        tier: 'stale',
      },
      'lower-only success',
    );
  });

  test('Mixed support keeps the card last known until the other metric is confirmed', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexReply(t, 10, 60)],
        (t) => [codexFailure('codex_probe_timeout', t)],
        (t) => [codexReply(t, 12, 40)],
        (t) => [codexReply(t, 5, 60)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    await pipeline.tick(NOW_MS + 60 * SECOND);
    assertTick(
      await pipeline.tick(NOW_MS + 120 * SECOND),
      {
        freshness: 'degraded',
        reason: 'codex_probe_stale',
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 12% 5h (last known)',
        step: 'codex_retention_held_stale',
        tier: 'stale',
      },
      'session confirmed, weekly lower',
    );
    assertTick(
      await pipeline.tick(NOW_MS + 180 * SECOND),
      {
        freshness: 'fresh',
        reason: undefined,
        producedAtMs: NOW_MS + 120 * SECOND,
        bar: 'TG: Codex 12% 5h',
        step: 'codex_retention_held_fresh',
        tier: 'fresh',
      },
      'weekly confirmed',
    );
  });

  test('A metric omitted from a valid result is dropped and the confirmed one reads fresh', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexReply(t, 10, 60)],
        (t) => [codexFailure('codex_probe_timeout', t)],
        (t) => [codexReply(t, 12)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    await pipeline.tick(NOW_MS + 60 * SECOND);
    const omitted = await pipeline.tick(NOW_MS + 120 * SECOND);
    assertTick(
      omitted,
      {
        freshness: 'fresh',
        reason: undefined,
        producedAtMs: NOW_MS + 120 * SECOND,
        bar: 'TG: Codex 12% 5h',
        step: 'codex_retention_accepted_fresh',
        tier: 'fresh',
      },
      'weekly omitted',
    );
    assert.equal(omitted.card.weekly.usedPct, undefined, 'the omitted metric is not retained');
  });

  test('A probe that rejects without an abort is a failure after a valid value', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexReply(t, undefined, 30)],
        () => {
          throw new Error('probe failed');
        },
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    assertTick(
      await pipeline.tick(NOW_MS + 60 * SECOND),
      {
        freshness: 'degraded',
        reason: 'codex_probe_temporarily_unavailable',
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 30% weekly (last known)',
        step: 'codex_retention_retained_degraded',
        tier: 'retained',
      },
      'rejected probe',
    );
  });

  test('A never-valid probe that rejects without an abort reads failed, never pending', async () => {
    const pipeline = codexPipeline(
      [
        () => {
          throw new Error('probe failed');
        },
      ],
      NOW_MS,
    );
    for (const seconds of [0, 15, 30]) {
      const tick = await pipeline.tick(NOW_MS + seconds * SECOND);
      assert.equal(tick.card.freshness, 'unavailable', `t=${seconds}`);
      assert.equal(tick.card.reason, 'codex_probe_failed', `t=${seconds}`);
      assert.equal(formatCockpitStatusBarText(tick.cards), 'TG: Codex —');
      assert.equal(tick.diag.lastAppliedReason, 'codex_probe_failed', `t=${seconds}`);
    }
  });

  test('An exception inside the production probe run reaches the gate as a codex_probe_failed blocker', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-anchor-'));
    const fake = createGuardedSpawn({
      root,
      plan: { codex: { kind: 'app-server', behaviour: 'reply' } },
      allowedEnvKeys: ['PATH', 'HOME', 'SHELL'],
    });
    guard = fake;
    // The probe completes; mapping its result reads this clock first and throws.
    let clockReads = 0;
    const probeRun = createGuardedProbeRun(fake, {
      now: () => {
        clockReads += 1;
        if (clockReads === 1) throw new Error('clock failed while mapping the result');
        return new Date(NOW_MS + 60 * SECOND);
      },
    });
    let attempts = 0;
    const pipeline = codexPipeline([], NOW_MS, async (signal) => {
      attempts += 1;
      return attempts === 1 ? [codexReply(NOW_MS, undefined, 30)] : probeRun(signal);
    });
    await pipeline.tick(NOW_MS);
    const failed = await pipeline.tick(NOW_MS + 60 * SECOND);

    assert.deepEqual(
      fake.starts,
      [{ requested: 'codex', mapped: 'fake-app-server' }],
      'the probe run started the fake app-server once',
    );
    const returned = pipeline.probeReturns.at(-1);
    assert.equal(returned?.length, 1);
    assert.equal(returned?.[0]?.sourceTier, 'unknown');
    assert.equal(returned?.[0]?.unavailableReason, 'codex_probe_failed');
    assertTick(
      failed,
      {
        freshness: 'degraded',
        reason: 'codex_probe_temporarily_unavailable',
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 30% weekly (last known)',
        step: 'codex_retention_retained_degraded',
        tier: 'retained',
      },
      'exception inside the probe run',
    );
  });

  // An error reply after a valid value takes the codex_probe_failed path, and
  // nothing of the reply reaches the result, the attempt, diagnostics, the
  // Doctor or the card.
  test('An error reply from the guarded fake app-server keeps the value last known and surfaces none of the reply', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const valid = startGuard('reply');
    const erroring = startGuard('error-ratelimits');
    let wallMs = NOW_MS;
    const recorder = createCodexProbeAttemptRecorder({ now: () => new Date(wallMs) });
    const sink: SinkEntry[] = [];
    const deps = {
      now: () => new Date(wallMs),
      recorder,
      diagnostics: {
        record: (entry: SinkEntry) => {
          sink.push(entry);
        },
      },
    };
    const validRun = createGuardedProbeRun(valid, deps);
    const errorRun = createGuardedProbeRun(erroring, deps);
    let attempts = 0;
    const pipeline = codexPipeline([], NOW_MS, (signal) => {
      attempts += 1;
      return attempts === 1 ? validRun(signal) : errorRun(signal);
    });
    const tickAt = (atMs: number): Promise<CodexTick> => {
      wallMs = atMs;
      return pipeline.tick(atMs);
    };

    assertTick(
      await tickAt(NOW_MS),
      {
        freshness: 'fresh',
        reason: undefined,
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 6% 5h',
        step: 'codex_retention_held_fresh',
        tier: 'fresh',
      },
      'valid value from the fake app-server',
    );
    const failed = await tickAt(NOW_MS + 60 * SECOND);
    assertTick(
      failed,
      {
        freshness: 'degraded',
        reason: 'codex_probe_temporarily_unavailable',
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 6% 5h (last known)',
        step: 'codex_retention_retained_degraded',
        tier: 'retained',
      },
      'error reply',
    );
    const returned = pipeline.probeReturns.at(-1);
    assert.equal(returned?.length, 1);
    assert.equal(returned?.[0]?.sourceTier, 'unknown');
    assert.equal(returned?.[0]?.unavailableReason, 'codex_probe_failed');
    await erroring.children[0].closed;

    const attempt = recorder.snapshot();
    assert.equal(attempt.outcome, 'failed');
    const retention = pipeline.runtime.codexRetention.diagnosticsSnapshot();
    const published = cardsCarryCodexValue(pipeline.posts.at(-1) ?? []);
    const doctor = renderNativeSourceDoctorReport({
      generatedAtMs: NOW_MS,
      host: {
        remoteKind: 'local',
        claudeSnapshotScope: 'default',
        claudeSnapshotPathSetting: 'none',
        codexProbeScope: 'user',
      },
      providers: [
        checkCodexNativeSource({
          visible: true,
          configuredProbeEnabled: true,
          effectiveProbeEnabled: true,
          effectiveScope: 'user',
          loop: pipeline.runtime.loop.diagnosticsSnapshot(),
          retention,
          codexValuePublished: published,
          attempt,
        }),
      ],
    }).body;
    assert.equal(doctor.includes('codex_protocol_drift'), false, 'never reported as drift');
    const surfaces = {
      result: JSON.stringify(pipeline.probeReturns),
      attempt: JSON.stringify(attempt),
      diagnostics: JSON.stringify(sink),
      cockpitDiagnostics: codexProbeDiagnosticsLines(attempt).join('\n'),
      retention: JSON.stringify(retention),
      doctor,
      cards: JSON.stringify(pipeline.posts),
    };
    for (const [surface, text] of Object.entries(surfaces)) {
      assert.equal(text.includes(FAKE_ERROR_REPLY_CANARY), false, `canary in ${surface}`);
      assert.equal(/Unauthorized|-32603/.test(text), false, `error text in ${surface}`);
    }
  });

  test('An out-of-range reset from the guarded fake app-server leaves the held value last known, never fresh', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const valid = startGuard('reply');
    const outOfRange = startGuard('out-of-range-reset');
    let wallMs = NOW_MS;
    const probeClock = { now: () => new Date(wallMs) };
    const validRun = createGuardedProbeRun(valid, probeClock);
    const outOfRangeRun = createGuardedProbeRun(outOfRange, probeClock);
    let attempts = 0;
    const pipeline = codexPipeline([], NOW_MS, (signal) => {
      attempts += 1;
      return attempts === 1 ? validRun(signal) : outOfRangeRun(signal);
    });
    const tickAt = (atMs: number): Promise<CodexTick> => {
      wallMs = atMs;
      return pipeline.tick(atMs);
    };

    assertTick(
      await tickAt(NOW_MS),
      {
        freshness: 'fresh',
        reason: undefined,
        producedAtMs: NOW_MS,
        bar: 'TG: Codex 6% 5h',
        step: 'codex_retention_held_fresh',
        tier: 'fresh',
      },
      'valid value from the fake app-server',
    );
    const lastKnown: TickExpectation = {
      freshness: 'degraded',
      reason: 'codex_probe_temporarily_unavailable',
      producedAtMs: NOW_MS,
      bar: 'TG: Codex 6% 5h (last known)',
      step: 'codex_retention_retained_degraded',
      tier: 'retained',
    };
    const failed = await tickAt(NOW_MS + 60 * SECOND);
    assertTick(failed, lastKnown, 'out-of-range reset');
    const returned = pipeline.probeReturns.at(-1);
    assert.equal(returned?.length, 1);
    assert.equal(returned?.[0]?.sourceTier, 'unknown');
    assert.equal(returned?.[0]?.unavailableReason, 'codex_probe_failed');
    for (const seconds of [75, 90, 105]) {
      const tick = await tickAt(NOW_MS + seconds * SECOND);
      assertTick(tick, lastKnown, `no-probe ${seconds} s`);
      assert.notEqual(tick.card.freshness, 'fresh', `no-probe ${seconds} s never reads fresh`);
    }

    assert.equal(attempts, 2, 'probes at 0 s and 60 s only');
    for (const fake of [valid, outOfRange]) {
      assert.deepEqual(
        fake.starts,
        [{ requested: 'codex', mapped: 'fake-app-server' }],
        'each probe started its fake app-server once',
      );
    }
    const served = fs.readFileSync(outOfRange.children[0]?.logPath ?? '', 'utf8');
    assert.ok(
      served.includes('method account/rateLimits/read'),
      'the out-of-range reply answered a real rate-limit request',
    );
  });

  test('A loop disposed mid-probe never steps the gate and posts nothing', async () => {
    const started = deferred();
    const pipeline = codexPipeline([], NOW_MS, (signal) => {
      started.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    await started.promise;
    pipeline.runtime.dispose();
    await pipeline.runtime.loop.refresh('poll');

    assert.equal(pipeline.posts.length, 0, 'nothing posted for the cancelled attempt');
    const diag = pipeline.runtime.codexRetention.diagnosticsSnapshot();
    assert.equal(diag.lastStepRuleId, 'codex_retention_idle', 'the gate never stepped');
    assert.equal(diag.lastAppliedReason, undefined, 'never codex_probe_failed');
  });

  test('A runtime replaced mid-probe never steps its gate; the replacement probes on its own', async () => {
    const started = deferred();
    const old = codexPipeline([], NOW_MS, (signal) => {
      started.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    await started.promise;
    old.runtime.dispose();
    const replacement = codexPipeline([(t) => [codexReply(t, undefined, 30)]], NOW_MS);
    const current = await replacement.tick(NOW_MS);
    await old.runtime.loop.refresh('poll');

    assert.equal(old.posts.length, 0, 'the superseded runtime posted nothing');
    const oldDiag = old.runtime.codexRetention.diagnosticsSnapshot();
    assert.equal(oldDiag.lastStepRuleId, 'codex_retention_idle', 'its gate never stepped');
    assert.equal(oldDiag.lastAppliedReason, undefined, 'never codex_probe_failed');
    assert.equal(current.card.freshness, 'fresh');
    assert.equal(formatCockpitStatusBarText(current.cards), 'TG: Codex 30% weekly');
  });
});

interface WindowAt {
  readonly used: number;
  readonly resetMs: number;
}

const SESSION_60: WindowAt = { used: 60, resetMs: NOW_MS + 5 * 3600 * SECOND };
const WEEKLY_30: WindowAt = { used: 30, resetMs: NOW_MS + 3 * 86400 * SECOND };

function codexWindows(atMs: number, session?: WindowAt, weekly?: WindowAt): SourceCandidate {
  const field = (spec: WindowAt) => ({
    usedPct: spec.used,
    leftPct: 100 - spec.used,
    resetsAt: new Date(spec.resetMs).toISOString(),
  });
  return {
    sourceTier: 'codex_status_snapshot',
    producedAtMs: atMs,
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'medium',
    ...(session !== undefined ? { session: field(session) } : {}),
    ...(weekly !== undefined ? { weekly: field(weekly) } : {}),
    agentVersion: 'codex/0.137.0',
  };
}

function lastKnownOf(candidate: SourceCandidate | undefined): unknown {
  return candidate === undefined ? undefined : Reflect.get(candidate, 'lastKnown');
}

function tooltipLine(tick: CodexTick, prefix: string): string | undefined {
  const lines = buildCockpitStatusTooltip(tick.cards).split('\n');
  return lines.find((line) => line.startsWith(prefix));
}

function weeklyResetDuringFailure(): CodexPipeline {
  const weeklyEndsSoon = { used: 30, resetMs: NOW_MS + 30 * SECOND };
  return codexPipeline(
    [
      (t) => [codexWindows(t, SESSION_60, weeklyEndsSoon)],
      (t) => [codexFailure('codex_probe_timeout', t)],
    ],
    NOW_MS,
  );
}

function assertSessionLastKnown(tick: CodexTick, label: string): void {
  assert.equal(tick.card.freshness, 'stale', `${label}: card state`);
  assert.equal(tick.card.reason, 'native_status_stale', `${label}: card reason`);
  assert.equal(tick.card.session.state, 'stale', `${label}: 5h gauge`);
  assert.equal(tick.card.weekly.usedPct, undefined, `${label}: the reset weekly value`);
  assert.equal(formatCockpitStatusBarText(tick.cards), 'TG: Codex 60% 5h (last known)', label);
  assert.ok(tooltipLine(tick, '  5-hour: 60% used')?.endsWith(' (last known)'), label);
  assert.equal(tick.candidate?.producedAtMs, NOW_MS, `${label}: original evidence time`);
  assert.equal(lastKnownOf(tick.candidate), true, `${label}: marked on the candidate`);
  assert.equal(tick.diag.lastStepRuleId, 'codex_retention_retained_degraded', label);
  assert.equal(tick.diag.lastAppliedReason, 'codex_probe_temporarily_unavailable', label);
}

suite('Cockpit runtime — a window reset never hides a last-known Codex value', () => {
  teardown(() => {
    for (const runtime of runtimes.splice(0)) runtime.dispose();
    for (const restore of restorers.splice(0).reverse()) restore();
  });

  test('A failed probe on the tick the weekly window resets keeps the held 5h value last known', async () => {
    const pipeline = weeklyResetDuringFailure();
    const before = await pipeline.tick(NOW_MS);
    assert.equal(before.card.freshness, 'fresh');
    assert.equal(formatCockpitStatusBarText(before.cards), 'TG: Codex 60% 5h');
    assertSessionLastKnown(await pipeline.tick(NOW_MS + 60 * SECOND), 'failure tick');
  });

  test('The held 5h value stays last known on the no-probe polls after that failure', async () => {
    const pipeline = weeklyResetDuringFailure();
    await pipeline.tick(NOW_MS);
    await pipeline.tick(NOW_MS + 60 * SECOND);
    for (const seconds of [75, 90, 105]) {
      const tick = await pipeline.tick(NOW_MS + seconds * SECOND);
      assertSessionLastKnown(tick, `no-probe ${seconds} s`);
    }
    assert.equal(pipeline.probes(), 2, 'probes at 0 s and 60 s only');
  });

  test('An overdue held 5h value stays last known when the weekly window resets', async () => {
    const weekly = { used: 30, resetMs: NOW_MS + 100 * SECOND };
    const pipeline = codexPipeline(
      [
        (t) => [codexWindows(t, SESSION_60, weekly)],
        (t) => [codexWindows(t, { ...SESSION_60, used: 50 }, weekly)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    const overdue = await pipeline.tick(NOW_MS + 130 * SECOND);
    assert.equal(pipeline.probes(), 2, 'the 130 s poll probed and read a lower 5h value');
    assert.equal(overdue.card.freshness, 'stale');
    assert.equal(overdue.card.reason, 'native_status_stale');
    assert.equal(overdue.card.weekly.usedPct, undefined);
    assert.equal(formatCockpitStatusBarText(overdue.cards), 'TG: Codex 60% 5h (last known)');
    assert.equal(overdue.candidate?.producedAtMs, NOW_MS);
    assert.equal(lastKnownOf(overdue.candidate), true);
    assert.equal(overdue.diag.lastStepRuleId, 'codex_retention_held_stale');
    assert.equal(overdue.diag.lastAppliedReason, 'codex_probe_stale');
  });

  test('A last-known weekly value stays marked when the 5h window resets', async () => {
    const sessionEndsSoon = { used: 60, resetMs: NOW_MS + 30 * SECOND };
    const pipeline = codexPipeline(
      [
        (t) => [codexWindows(t, sessionEndsSoon, WEEKLY_30)],
        (t) => [codexFailure('codex_probe_timeout', t)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    for (const seconds of [60, 75]) {
      const tick = await pipeline.tick(NOW_MS + seconds * SECOND);
      assert.equal(tick.card.freshness, 'unavailable', `${seconds} s: card state`);
      assert.equal(tick.card.reason, 'native_window_reset_pending', `${seconds} s: card reason`);
      assert.equal(formatCockpitStatusBarText(tick.cards), 'TG: Codex —', `${seconds} s`);
      assert.equal(tooltipLine(tick, '  5-hour:'), undefined, `${seconds} s: no 5h line`);
      assert.ok(tooltipLine(tick, '  Weekly: 30% used')?.endsWith(' (last known)'), `${seconds}`);
      assert.equal(tick.card.weekly.state, 'stale', `${seconds} s: weekly gauge`);
      assert.equal(tick.candidate?.producedAtMs, NOW_MS, `${seconds} s: original evidence time`);
      assert.equal(lastKnownOf(tick.candidate), true, `${seconds} s: marked on the candidate`);
    }
  });

  test('A degraded two-window card shows its weekly gauge stale', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexWindows(t, SESSION_60, WEEKLY_30)],
        (t) => [codexFailure('codex_probe_timeout', t)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    const failed = await pipeline.tick(NOW_MS + 60 * SECOND);
    assert.equal(failed.card.freshness, 'degraded');
    assert.equal(failed.card.reason, 'codex_probe_temporarily_unavailable');
    assert.equal(failed.card.session.state, 'degraded');
    assert.equal(failed.card.weekly.state, 'stale');
    assert.equal(failed.card.weekly.reason, 'native_status_stale');
    assert.equal(formatCockpitStatusBarText(failed.cards), 'TG: Codex 60% 5h (last known)');
  });

  test('A weekly-only last-known value stays the degraded primary meter', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexWindows(t, undefined, WEEKLY_30)],
        (t) => [codexFailure('codex_probe_timeout', t)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    const failed = await pipeline.tick(NOW_MS + 60 * SECOND);
    assert.equal(failed.card.freshness, 'degraded');
    assert.equal(failed.card.reason, 'codex_probe_temporarily_unavailable');
    assert.equal(failed.card.session.usedPct, undefined);
    assert.equal(failed.card.weekly.state, 'degraded');
    assert.equal(failed.card.weekly.reason, 'codex_probe_temporarily_unavailable');
    assert.equal(primaryLimitWindow(failed.card)?.kind, 'weekly');
    assert.equal(formatCockpitStatusBarText(failed.cards), 'TG: Codex 30% weekly (last known)');
  });

  test('A confirmed 5h value stays fresh and unmarked when the weekly window resets', async () => {
    const weeklyEndsSoon = { used: 30, resetMs: NOW_MS + 30 * SECOND };
    const pipeline = codexPipeline([(t) => [codexWindows(t, SESSION_60, weeklyEndsSoon)]], NOW_MS);
    await pipeline.tick(NOW_MS);
    for (const seconds of [45, 60]) {
      const tick = await pipeline.tick(NOW_MS + seconds * SECOND);
      assert.equal(tick.card.freshness, 'fresh', `${seconds} s: card state`);
      assert.equal(tick.card.reason, undefined, `${seconds} s: card reason`);
      assert.equal(tick.card.session.state, 'fresh', `${seconds} s: 5h gauge`);
      assert.equal(formatCockpitStatusBarText(tick.cards), 'TG: Codex 60% 5h', `${seconds} s`);
      assert.equal(lastKnownOf(tick.candidate), undefined, `${seconds} s: no marker`);
    }
  });

  test('The last-known marker never reaches a posted view model', async () => {
    const pipeline = codexPipeline(
      [
        (t) => [codexWindows(t, SESSION_60, WEEKLY_30)],
        (t) => [codexFailure('codex_probe_timeout', t)],
      ],
      NOW_MS,
    );
    await pipeline.tick(NOW_MS);
    const failed = await pipeline.tick(NOW_MS + 60 * SECOND);
    await pipeline.tick(NOW_MS + 75 * SECOND);
    assert.equal(failed.card.freshness, 'degraded', 'a held value is last known');
    assert.ok(!JSON.stringify(pipeline.posts).includes('lastKnown'));
  });
});

// As extension.ts derives it: the published cards alone decide whether a Codex
// value is published for display; retention only says what the gate holds.
function valueFacts(tick: CodexTick) {
  const published = cardsCarryCodexValue(tick.cards);
  const report = checkCodexNativeSource({
    visible: true,
    configuredProbeEnabled: true,
    effectiveProbeEnabled: true,
    effectiveScope: 'user',
    retention: tick.diag,
    codexValuePublished: published,
    attempt: createCodexProbeAttemptRecorder({ now: () => new Date(NOW_MS) }).snapshot(),
  });
  const stage = report.findings.find((finding) => finding.ruleId === 'doctor_codex_probe_stage');
  const fact = (name: string): unknown => stage?.facts?.find((entry) => entry.name === name)?.value;
  return {
    published,
    doctor: [fact('value published for display'), fact('value retained internally')],
    retention: report.findings.at(-1),
    lines: retentionModule.codexRetentionDiagnosticsLines(tick.diag, published),
  };
}

suite('Cockpit runtime — a retained Codex value apart from a published one', () => {
  teardown(() => {
    for (const runtime of runtimes.splice(0)) runtime.dispose();
    for (const restore of restorers.splice(0).reverse()) restore();
  });

  test('V-1 every held window expired: retained internally, not published, and no value is shown', async () => {
    const session = { used: 60, resetMs: NOW_MS + 30 * SECOND };
    const weekly = { used: 30, resetMs: NOW_MS + 40 * SECOND };
    const pipeline = codexPipeline([(t) => [codexWindows(t, session, weekly)]], NOW_MS);
    const fresh = await pipeline.tick(NOW_MS);
    assert.equal(cardsCarryCodexValue(fresh.cards), true, 'the fresh value is published');
    const expired = await pipeline.tick(NOW_MS + 45 * SECOND);
    assert.equal(pipeline.probes(), 1, 'the expiry tick ran no probe');
    assert.equal(expired.card.session.usedPct, undefined);
    assert.equal(expired.card.weekly.usedPct, undefined);
    assert.equal(expired.diag.hasLastKnownValid, true);
    assert.equal(expired.diag.lastAppliedReason, 'native_window_reset_pending');
    const facts = valueFacts(expired);
    assert.equal(facts.published, false);
    assert.deepEqual(facts.doctor, [false, true]);
    assert.equal(facts.retention?.ruleId, 'doctor_codex_probe_stale');
    assert.match(facts.retention?.message ?? '', /no Codex value is shown/);
    assert.ok(facts.lines.includes('- codex value published for display: false'), 'published line');
    assert.ok(facts.lines.includes('- codex value retained internally: true'), 'retained line');
    assert.deepEqual(
      facts.lines.filter((line) => /visible|held/.test(line.split(':')[0] ?? '')),
      [],
      'no line label calls this value held or visible',
    );
  });

  test('V-2 one window expired and the other still shown: published and retained, and shown', async () => {
    const pipeline = weeklyResetDuringFailure();
    await pipeline.tick(NOW_MS);
    const tick = await pipeline.tick(NOW_MS + 60 * SECOND);
    assert.equal(tick.card.session.usedPct, 60);
    assert.equal(tick.card.weekly.usedPct, undefined);
    const facts = valueFacts(tick);
    assert.equal(facts.published, true);
    assert.deepEqual(facts.doctor, [true, true]);
    assert.match(facts.retention?.message ?? '', /is showing a sanitized last-known Codex value/);
  });

  test('V-3 a held fresh value is published and retained', async () => {
    const pipeline = codexPipeline([(t) => [codexWindows(t, SESSION_60, WEEKLY_30)]], NOW_MS);
    await pipeline.tick(NOW_MS);
    const tick = await pipeline.tick(NOW_MS + 45 * SECOND);
    assert.equal(tick.diag.lastStepRuleId, 'codex_retention_held_fresh');
    const facts = valueFacts(tick);
    assert.equal(facts.published, true);
    assert.deepEqual(facts.doctor, [true, true]);
    assert.equal(facts.retention?.ruleId, 'doctor_codex_last_known_value');
    assert.match(facts.retention?.message ?? '', /has a sanitized Codex value/);
  });

  test('V-9 cards carry a Codex value only when a Codex gauge has one', () => {
    const cards = (
      candidates: readonly SourceCandidate[],
      agents: readonly ('claude-code' | 'codex')[] = ['claude-code', 'codex'],
    ): GaugeCardViewModel[] =>
      buildGaugeCardViewModels({
        candidates,
        configuredAgents: agents,
        now: () => new Date(NOW_MS),
      });
    assert.equal(cardsCarryCodexValue(cards([codexReply(NOW_MS, 40)])), true, 'session');
    assert.equal(cardsCarryCodexValue(cards([codexReply(NOW_MS, undefined, 30)])), true, 'weekly');
    for (const reason of [
      'codex_probe_pending',
      'codex_probe_disabled',
      'codex_native_status_unavailable',
    ] as const) {
      assert.equal(cardsCarryCodexValue(cards([codexFailure(reason, NOW_MS)])), false, reason);
    }
    assert.equal(cardsCarryCodexValue(cards([claudeStatusline(NOW_MS)])), false, 'Claude only');
    assert.equal(
      cardsCarryCodexValue(cards([claudeStatusline(NOW_MS)], ['claude-code'])),
      false,
      'no Codex card',
    );
    assert.equal(cardsCarryCodexValue([]), false, 'no cards');
  });
});

const RATE_LIMITS_LINE = 'method account/rateLimits/read';
const WAIT_STEP_MS = 25;
const WAIT_BOUND_MS = 5_000;

async function waitFor(condition: () => boolean, boundMs = WAIT_BOUND_MS): Promise<boolean> {
  const deadline = performance.now() + boundMs;
  while (performance.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  return condition();
}

function childLog(fake: GuardedSpawn, index: number): string[] {
  const entry = fake.children[index];
  if (entry === undefined || !fs.existsSync(entry.logPath)) return [];
  return fs.readFileSync(entry.logPath, 'utf8').split('\n').filter(Boolean);
}

async function settled<T>(pending: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await pending };
  } catch (error) {
    return { error };
  }
}

function assertAborted(outcome: { value: unknown } | { error: unknown }): void {
  assert.ok('error' in outcome, 'the attempt must reject');
  assert.equal((outcome.error as Error).name, 'AbortError');
}

interface SinkEntry {
  readonly ruleId: string;
  readonly status: string;
  readonly severity: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

// The probe evidence time follows the pipeline's fake clock.
const atNow = { now: (): Date => new Date(NOW_MS) };

suite('Cockpit runtime — Codex probe attempt diagnostics', () => {
  const processGuards: { readonly fake: GuardedSpawn; readonly root: string }[] = [];

  function startGuard(
    behaviour: FakeAppServerBehaviour,
    killFault?: GuardedSpawnOptions['killFault'],
    childKillFault?: GuardedSpawnOptions['childKillFault'],
    keepAliveAfterInput = false,
  ): GuardedSpawn {
    const guardRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-attempt-'));
    const fake = createGuardedSpawn({
      root: guardRoot,
      plan: {
        codex: {
          kind: 'app-server',
          behaviour,
          ...(keepAliveAfterInput ? { keepAliveAfterInput } : {}),
        },
      },
      allowedEnvKeys: ['PATH', 'HOME', 'SHELL'],
      ...(killFault !== undefined ? { killFault } : {}),
      ...(childKillFault !== undefined ? { childKillFault } : {}),
    });
    processGuards.push({ fake, root: guardRoot });
    return fake;
  }

  teardown(async () => {
    for (const runtime of runtimes.splice(0)) runtime.dispose();
    for (const restore of restorers.splice(0).reverse()) restore();
    for (const started of processGuards.splice(0)) {
      try {
        await started.fake.waitForChildrenClosed();
        started.fake.assertClean();
      } finally {
        started.fake.killRemaining();
        await started.fake.waitForChildrenClosed();
        fs.rmSync(started.root, { recursive: true, force: true });
      }
    }
  });

  test('D-1 disposing mid-probe after a success reads cancelled in the same turn, never spawn_attempted, and posts nothing', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const valid = startGuard('reply');
    const hanging = startGuard('hang-ratelimits');
    const recorder = createCodexProbeAttemptRecorder({ now: () => new Date() });
    const validRun = createGuardedProbeRun(valid, { ...atNow, recorder });
    const hangingRun = createGuardedProbeRun(hanging, { ...atNow, recorder });
    let attempts = 0;
    const pipeline = codexPipeline([], NOW_MS, (signal) => {
      attempts += 1;
      return attempts === 1 ? validRun(signal) : hangingRun(signal);
    });
    await pipeline.tick(NOW_MS);
    assert.equal(recorder.snapshot().outcome, 'succeeded');

    const refreshing = settled(pipeline.runtime.loop.refresh('manual'));
    const waiting = await waitFor(() => childLog(hanging, 0).includes(RATE_LIMITS_LINE));
    assert.ok(waiting, 'the second probe never reached account/rateLimits/read');
    const postsAtDispose = pipeline.posts.length;
    pipeline.runtime.dispose();

    const atDispose = recorder.snapshot();
    assert.equal(atDispose.outcome, 'cancelled');
    assert.notEqual(atDispose.stage, 'spawn_attempted');
    assert.equal(atDispose.stage, 'ratelimits_sent');
    assert.equal(atDispose.previousResult, 'succeeded');
    assert.notEqual(atDispose.childCleanup, 'confirmed', 'a termination request is not cleanup');

    await hanging.children[0].closed;
    const confirmed = await waitFor(() => recorder.snapshot().childCleanup === 'confirmed');
    assert.ok(confirmed, 'the cancelled attempt never confirmed its cleanup');
    // The loop's refresh chain settles without rejecting; it must post nothing.
    await refreshing;
    assert.equal(pipeline.posts.length, postsAtDispose, 'the disposed loop posted');
    const after = recorder.snapshot();
    assert.equal(after.outcome, 'cancelled');
    assert.equal(after.stage, 'ratelimits_sent');
    assert.equal(after.previousResult, 'succeeded');
  });

  test('DD-1 after a mid-probe dispose both diagnostics surfaces say cancelled, never spawn_attempted, and agree', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const valid = startGuard('reply');
    const hanging = startGuard('hang-ratelimits');
    const recorder = createCodexProbeAttemptRecorder({ now: () => new Date() });
    const validRun = createGuardedProbeRun(valid, { ...atNow, recorder });
    const hangingRun = createGuardedProbeRun(hanging, { ...atNow, recorder });
    let attempts = 0;
    const pipeline = codexPipeline([], NOW_MS, (signal) => {
      attempts += 1;
      return attempts === 1 ? validRun(signal) : hangingRun(signal);
    });
    await pipeline.tick(NOW_MS);

    const refreshing = settled(pipeline.runtime.loop.refresh('manual'));
    const waiting = await waitFor(() => childLog(hanging, 0).includes(RATE_LIMITS_LINE));
    assert.ok(waiting, 'the second probe never reached account/rateLimits/read');
    pipeline.runtime.dispose();
    await hanging.children[0].closed;
    const confirmed = await waitFor(() => recorder.snapshot().childCleanup === 'confirmed');
    assert.ok(confirmed, 'the cancelled attempt never confirmed its cleanup');
    await refreshing;

    // Both surfaces are built from the same attempt and retention snapshots.
    const attempt = recorder.snapshot();
    const retention = pipeline.runtime.codexRetention.diagnosticsSnapshot();
    const published = cardsCarryCodexValue(pipeline.posts.at(-1) ?? []);
    const lines = retentionModule.codexRetentionDiagnosticsLines(retention, published);
    const retentionLines = lines.join('\n');
    const cockpit = codexProbeDiagnosticsLines(attempt).join('\n');
    const doctor = renderNativeSourceDoctorReport({
      generatedAtMs: NOW_MS,
      host: {
        remoteKind: 'local',
        claudeSnapshotScope: 'default',
        claudeSnapshotPathSetting: 'none',
        codexProbeScope: 'user',
      },
      providers: [
        checkCodexNativeSource({
          visible: true,
          configuredProbeEnabled: true,
          effectiveProbeEnabled: true,
          effectiveScope: 'user',
          loop: pipeline.runtime.loop.diagnosticsSnapshot(),
          retention,
          codexValuePublished: published,
          attempt,
        }),
      ],
    }).body;

    assert.match(cockpit, /^- codex probe attempt outcome: cancelled$/m);
    assert.match(doctor, /^ {2}- attempt outcome: cancelled$/m);
    assert.equal(cockpit.includes('spawn_attempted'), false, cockpit);
    assert.equal(doctor.includes('spawn_attempted'), false, doctor);
    assert.match(cockpit, /^- codex probe previous completed result: succeeded$/m);
    assert.match(doctor, /^ {2}- previous completed result: succeeded$/m);
    // Cockpit Diagnostics and the Doctor agree on what is retained and what is published.
    const retained = retention.hasLastKnownValid;
    assert.match(
      retentionLines,
      new RegExp(`^- codex value retained internally: ${retained}$`, 'm'),
    );
    assert.match(doctor, new RegExp(`^ {2}- value retained internally: ${retained}$`, 'm'));
    assert.match(
      retentionLines,
      new RegExp(`^- codex value published for display: ${published}$`, 'm'),
    );
    assert.match(doctor, new RegExp(`^ {2}- value published for display: ${published}$`, 'm'));
  });

  test('D-2 an abort before the child started reads idle, cancelled, cleanup not started', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const fake = startGuard('reply');
    const recorder = createCodexProbeAttemptRecorder(atNow);
    const controller = new AbortController();
    const run = createGuardedProbeRun(fake, {
      ...atNow,
      recorder,
      onSpawnAttempt: () => controller.abort(),
    });

    assertAborted(await settled(run(controller.signal)));
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'cancelled');
    assert.equal(snapshot.stage, 'idle');
    assert.equal(snapshot.childCleanup, 'not_started');
    assert.deepEqual(fake.starts, [], 'nothing was started');
  });

  test('D-2b an abort right after the start evidence reads spawned; cleanup pending until the child is seen gone', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const fake = startGuard('reply');
    const controller = new AbortController();
    const evidence: boolean[] = [];
    const recorder = recordAttemptCalls(createCodexProbeAttemptRecorder(atNow), (call) => {
      if (call.method === 'childStarted') controller.abort();
      if (call.method === 'cleanup') {
        const [own] = fake.children;
        evidence.push(own !== undefined && cleanupEvidenceSeen(fake, own));
      }
    });
    const run = createGuardedProbeRun(fake, { ...atNow, recorder });

    assertAborted(await settled(run(controller.signal)));
    const atReject = recorder.snapshot();
    assert.equal(atReject.outcome, 'cancelled');
    assert.equal(atReject.stage, 'spawned');
    assert.equal(atReject.childCleanup, 'pending');
    assert.deepEqual(recorder.cleanupReports(1), ['pending']);

    const [own] = fake.children;
    await own.closed;
    const confirmed = await waitFor(() => recorder.snapshot().childCleanup === 'confirmed');
    assert.ok(confirmed, 'cleanup was never confirmed');
    assert.deepEqual(recorder.cleanupReports(1), ['pending', 'confirmed']);
    assert.deepEqual(evidence, [false, true], 'confirmed only once the child was seen gone');
    assert.deepEqual(
      childLog(fake, 0).filter((line) => line.startsWith('method ')),
      [],
      'nothing was sent to the child',
    );
    assert.equal(recorder.snapshot().stage, 'spawned');
  });

  test('D-3 a late unconfirmed cleanup of a superseded attempt goes only to the sink', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    // Refuses every group signal, so on POSIX the runner cannot confirm the
    // group gone; Windows has no group, so there the child's own termination is
    // refused, and the child must outlive its closed stdin to stay alive.
    const refusing = startGuard(
      'hang-ratelimits',
      (target) => (target < 0 ? 'EPERM' : undefined),
      OWNS_PROCESS_GROUPS ? undefined : () => true,
      !OWNS_PROCESS_GROUPS,
    );
    const replying = startGuard('reply');
    const sink: SinkEntry[] = [];
    const diagnostics = { record: (entry: SinkEntry) => sink.push(entry) };
    const evidenceAtReport: boolean[] = [];
    const recorder = recordAttemptCalls(createCodexProbeAttemptRecorder(atNow), (call) => {
      if (call.attempt !== 1 || call.method !== 'cleanup') return;
      evidenceAtReport.push(cleanupEvidenceSeen(refusing, refusing.children[0]));
    });
    const first = codexPipeline(
      [],
      NOW_MS,
      createGuardedProbeRun(refusing, { ...atNow, recorder, diagnostics }),
    );
    const waiting = await waitFor(() => childLog(refusing, 0).includes(RATE_LIMITS_LINE));
    assert.ok(waiting, 'the first probe never reached account/rateLimits/read');

    first.runtime.dispose();
    const second = codexPipeline(
      [],
      NOW_MS,
      createGuardedProbeRun(replying, { ...atNow, recorder, diagnostics }),
    );
    await second.tick(NOW_MS);
    assert.equal(recorder.begun(), 2);

    const ended = await waitFor(() => recorder.cleanupReports(1).length === 2);
    assert.ok(ended, 'the first attempt never reported the end of its cleanup');
    assert.deepEqual(recorder.cleanupReports(1), ['pending', 'unconfirmed']);
    assert.deepEqual(evidenceAtReport, [false, false], 'cleanup evidence before a report');
    const reports = recorder.calls.filter(
      (call) => call.attempt === 1 && call.method === 'cleanup',
    );
    assert.deepEqual(
      reports.map((call) => [call.latest, call.recorded]),
      [
        [1, true],
        [2, false],
      ],
    );
    const late = reports[1];
    assert.deepEqual(late.after, late.before, 'the late report changed the newer snapshot');
    assert.equal(recorder.snapshot().outcome, 'succeeded', 'the snapshot shows the newest attempt');
    const unconfirmed: SinkEntry = {
      ruleId: 'codex-probe-cleanup-unconfirmed',
      status: 'unconfirmed',
      severity: 'warning',
      details: { source: 'codex-app-server' },
    };
    assert.deepEqual(sink, [unconfirmed]);
    if (!OWNS_PROCESS_GROUPS) {
      assert.equal(refusing.children[0].isClosed(), false, 'the refused child was ended');
      refusing.killRemaining();
    }
  });

  test('D-4 ten probes with the recorder leave no abort listener on the loop signal', async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const fake = startGuard('reply');
    const recorder = createCodexProbeAttemptRecorder(atNow);
    const run = createGuardedProbeRun(fake, { ...atNow, recorder });
    const signals: AbortSignal[] = [];
    const pipeline = codexPipeline([], NOW_MS, (signal) => {
      signals.push(signal);
      return run(signal);
    });
    await pipeline.tick(NOW_MS);
    for (let probe = 1; probe <= 10; probe += 1) {
      if (probe > 1) await pipeline.runtime.loop.refresh('manual');
      assert.equal(signals.length, probe);
      assert.equal(getEventListeners(signals[0], 'abort').length, 0, `after probe ${probe}`);
      const snapshot: CodexProbeAttemptSnapshot = recorder.snapshot();
      assert.equal(snapshot.outcome, 'succeeded', `probe ${probe}`);
      assert.equal(snapshot.previousResult, probe === 1 ? 'none' : 'succeeded', `probe ${probe}`);
    }
    assert.equal(new Set(signals).size, 1, 'every probe gets the loop signal');
    assert.equal(fake.starts.length, 10);
  });
});
