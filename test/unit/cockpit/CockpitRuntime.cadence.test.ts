// Background probe cadence through the production runtime. The wall clock and the
// monotonic clock are separate fakes, interval ticks run only when a test fires
// them, and each probe takes a chosen time: it advances both clocks and returns a
// reading stamped with the wall time at its completion. Nothing starts a process
// and the system clock is never touched. A host stall is a late tick with both
// clocks moving together; the ticks after it follow it 15 s apart, as Node re-arms
// an interval from the late callback.

import * as assert from 'node:assert/strict';
import { type CockpitRuntime, createCockpitRuntime } from '../../../src/cockpit/CockpitRuntime';
import type {
  CodexFreshnessTier,
  CodexRetentionStepRuleId,
} from '../../../src/cockpit/CodexProbeRetentionGate';
import {
  buildGaugeCardViewModels,
  type GaugeCardViewModel,
} from '../../../src/cockpit/GaugeCardViewModel';
import * as loopModule from '../../../src/cockpit/NativeStatusRefreshLoop';
import type { CockpitFieldReason } from '../../../src/core/cockpit/CockpitState';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import { formatCockpitStatusBarText } from '../../../src/status/StatusBarUsageItem';

const T0 = Date.parse('2026-12-21T10:00:00.000Z');
const MONO_ORIGIN_MS = 5_000_000;
const POLL_MS = 15_000;
const FAST = 0.3;
const SLOWEST = 32.7;

const ms = (seconds: number): number => Math.round(seconds * 1000);

type Metric = 'session' | 'weekly';

// A probe outcome: a used percent for the scenario's metric, a blocker, or
// candidates built at the completion wall time.
type Reply =
  | number
  | { readonly fail: CockpitFieldReason }
  | ((wallMs: number) => readonly SourceCandidate[]);

interface Fire {
  // Wall seconds after T0; monotonic seconds after the origin, the same unless set.
  readonly at: number;
  readonly mono?: number;
  readonly trigger?: loopModule.RefreshTrigger;
}

interface Scenario {
  readonly start: number;
  readonly monoOriginMs?: number;
  readonly metric?: Metric;
  readonly durations: readonly number[];
  readonly replies: readonly Reply[];
  readonly fires: readonly Fire[];
}

interface RefreshRecord {
  readonly evaluatedAtMs: number;
  readonly probeAttempted: boolean;
  readonly trigger: loopModule.RefreshTrigger;
  readonly probes: number;
  readonly card: GaugeCardViewModel;
  readonly bar: string;
  readonly candidate: SourceCandidate | undefined;
  readonly step: CodexRetentionStepRuleId;
  readonly tier: CodexFreshnessTier;
  readonly appliedReason: CockpitFieldReason | undefined;
  readonly ageSeconds: number | undefined;
  readonly manualForcedProbe: boolean;
}

interface ProbeRecord {
  readonly startWallMs: number;
  readonly startMonoMs: number;
  readonly postsAtStart: number;
  postsAtResult: number | undefined;
}

interface Run {
  readonly refreshes: readonly RefreshRecord[];
  readonly probes: readonly ProbeRecord[];
}

interface PendingProbe {
  readonly endWall: number;
  readonly endMono: number;
  readonly finish: () => void;
}

const runtimes: CockpitRuntime[] = [];

function pick<T>(list: readonly T[], index: number): T {
  const item = list[Math.min(index, list.length - 1)];
  assert.ok(item !== undefined, 'empty scenario list');
  return item;
}

function reading(metric: Metric, used: number, wallMs: number, resetsAt?: string): SourceCandidate {
  const limit = {
    usedPct: used,
    leftPct: 100 - used,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
  return {
    sourceTier: 'codex_status_snapshot',
    producedAtMs: wallMs,
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'medium',
    ...(metric === 'session' ? { session: limit } : { weekly: limit }),
    agentVersion: 'codex/0.137.0',
  };
}

function blocker(reason: CockpitFieldReason, wallMs: number): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: wallMs,
    scope: { provider: 'openai', agent: 'codex' },
    unavailableReason: reason,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

async function runScenario(scenario: Scenario): Promise<Run> {
  const origin = scenario.monoOriginMs ?? MONO_ORIGIN_MS;
  const metric = scenario.metric ?? 'weekly';
  let wall = T0 + ms(scenario.start);
  let mono = origin + ms(scenario.start);
  const refreshes: RefreshRecord[] = [];
  const probes: ProbeRecord[] = [];
  const io: {
    pending?: PendingProbe;
    fireInterval?: () => void;
    context?: loopModule.RefreshTransformContext;
    built: readonly SourceCandidate[];
    runtime?: CockpitRuntime;
  } = { built: [] };

  function replyAt(reply: Reply, wallMs: number): readonly SourceCandidate[] {
    if (typeof reply === 'number') return [reading(metric, reply, wallMs)];
    if (typeof reply === 'function') return reply(wallMs);
    return [blocker(reply.fail, wallMs)];
  }

  function record(viewModels: GaugeCardViewModel[]): void {
    const { runtime, context } = io;
    assert.ok(runtime !== undefined && context !== undefined, 'posted without a transform');
    const card = viewModels.find((c) => c.agent === 'codex');
    assert.ok(card !== undefined, 'no Codex card');
    const diag = runtime.codexRetention.diagnosticsSnapshot();
    refreshes.push({
      evaluatedAtMs: context.evaluatedAtMs - T0,
      probeAttempted: context.probeAttempted,
      trigger: context.trigger,
      probes: probes.length,
      card,
      bar: formatCockpitStatusBarText(viewModels),
      candidate: io.built.find((c) => c.scope.agent === 'codex'),
      step: diag.lastStepRuleId,
      tier: diag.freshnessTier,
      appliedReason: diag.lastAppliedReason,
      ageSeconds: diag.lastProbeAgeBucketSeconds,
      manualForcedProbe: runtime.loop.diagnosticsSnapshot().manualRefreshForcedProbe,
    });
    io.context = undefined;
  }

  // The observers only record what the runtime's own chain hands on; the runtime
  // builds its loop at construction, so the original export is back at once.
  const createLoop = loopModule.createNativeStatusRefreshLoop;
  const observed: typeof createLoop = (options) => {
    const transform = options.transformCandidates;
    assert.ok(transform !== undefined, 'the runtime wires a transform');
    const build = options.buildViewModels ?? buildGaugeCardViewModels;
    return createLoop({
      ...options,
      transformCandidates: (merged, context) => {
        io.context = context;
        return transform(merged, context);
      },
      buildViewModels: (buildOptions) => {
        io.built = buildOptions.candidates;
        return build(buildOptions);
      },
    });
  };
  assert.ok(Reflect.set(loopModule, 'createNativeStatusRefreshLoop', observed));
  const runtime = (() => {
    try {
      return createCockpitRuntime({
        snapshotPaths: [],
        configuredAgents: ['codex'],
        gather: () => [],
        runProbe: () => {
          const index = probes.length;
          const probe: ProbeRecord = {
            startWallMs: wall - T0,
            startMonoMs: mono - origin,
            postsAtStart: refreshes.length,
            postsAtResult: undefined,
          };
          probes.push(probe);
          const durationMs = ms(pick(scenario.durations, index));
          const reply = pick(scenario.replies, index);
          return new Promise<readonly SourceCandidate[]>((resolve) => {
            io.pending = {
              endWall: wall + durationMs,
              endMono: mono + durationMs,
              finish: () => {
                probe.postsAtResult = refreshes.length;
                resolve(replyAt(reply, wall));
              },
            };
          });
        },
        probeEnabled: true,
        pollIntervalSeconds: 15,
        post: record,
        diagnostics: { record: () => {} },
        now: () => new Date(wall),
        monotonicNowMs: () => mono,
        setIntervalFn: (fn, everyMs) => {
          assert.equal(everyMs, POLL_MS);
          io.fireInterval = fn;
          return {};
        },
        clearIntervalFn: () => {},
      });
    } finally {
      Reflect.set(loopModule, 'createNativeStatusRefreshLoop', createLoop);
    }
  })();
  io.runtime = runtime;
  runtimes.push(runtime);

  async function completeProbe(): Promise<void> {
    const current = io.pending;
    assert.ok(current !== undefined, 'no probe in flight');
    io.pending = undefined;
    wall = current.endWall;
    mono = current.endMono;
    current.finish();
    await flush();
  }

  await flush();
  for (const fire of scenario.fires) {
    const fireMono = origin + ms(fire.mono ?? fire.at);
    assert.ok(fireMono >= mono, 'fires run in monotonic order');
    while (io.pending !== undefined && io.pending.endMono <= fireMono) {
      await completeProbe();
    }
    wall = T0 + ms(fire.at);
    mono = fireMono;
    const trigger = fire.trigger ?? 'poll';
    if (trigger === 'poll') {
      const fireInterval = io.fireInterval;
      assert.ok(fireInterval !== undefined, 'no poll interval registered');
      fireInterval();
    } else {
      void runtime.loop.refresh(trigger);
    }
    await flush();
  }
  while (io.pending !== undefined) {
    await completeProbe();
  }
  runtime.dispose();
  return { refreshes, probes };
}

type Kind = 'accepted' | 'held' | 'lastKnown' | 'unavailable';

interface Row {
  readonly kind: Kind;
  readonly at: number;
  readonly probes: number;
  readonly evidence: number | 'omitted';
  readonly value: number;
  readonly reason?: CockpitFieldReason;
}

const accepted = (at: number, probes: number, value = 30): Row => ({
  kind: 'accepted',
  at,
  probes,
  evidence: at,
  value,
});
const held = (at: number, probes: number, evidence: number | 'omitted', value = 30): Row => ({
  kind: 'held',
  at,
  probes,
  evidence,
  value,
});
const lastKnown = (at: number, probes: number, evidence: number | 'omitted', value = 30): Row => ({
  kind: 'lastKnown',
  at,
  probes,
  evidence,
  value,
});
const unavailable = (at: number, probes: number, reason: CockpitFieldReason): Row => ({
  kind: 'unavailable',
  at,
  probes,
  evidence: at,
  value: 0,
  reason,
});

const METRIC_LABEL: Readonly<Record<Metric, string>> = { session: '5h', weekly: 'weekly' };

function assertRows(
  run: Run,
  rows: readonly Row[],
  label: string,
  metric: Metric = 'weekly',
): void {
  assert.equal(run.refreshes.length, rows.length, `${label}: number of refreshes`);
  for (const [index, row] of rows.entries()) {
    const got = run.refreshes[index];
    assert.ok(got !== undefined, label);
    const where = `${label} #${index + 1} at ${row.at} s`;
    const value = `TG: Codex ${row.value}% ${METRIC_LABEL[metric]}`;
    const expected = {
      accepted: {
        freshness: 'fresh',
        reason: undefined,
        bar: value,
        step: 'codex_retention_accepted_fresh',
        tier: 'fresh',
      },
      held: {
        freshness: 'fresh',
        reason: undefined,
        bar: value,
        step: 'codex_retention_held_fresh',
        tier: 'fresh',
      },
      lastKnown: {
        freshness: 'degraded',
        reason: 'codex_probe_stale',
        bar: `${value} (last known)`,
        step: 'codex_retention_held_stale',
        tier: 'stale',
      },
      unavailable: {
        freshness: 'unavailable',
        reason: row.reason,
        bar: 'TG: Codex —',
        step: 'codex_retention_passed_blocker',
        tier: 'none',
      },
    }[row.kind];
    assert.equal(got.evaluatedAtMs, ms(row.at), `${where}: evaluation instant`);
    assert.equal(got.probes, row.probes, `${where}: runProbe calls`);
    assert.equal(got.card.freshness, expected.freshness, `${where}: card state`);
    assert.equal(got.card.reason, expected.reason, `${where}: card reason`);
    assert.equal(got.bar, expected.bar, `${where}: status bar`);
    assert.equal(got.step, expected.step, `${where}: step`);
    assert.equal(got.tier, expected.tier, `${where}: tier`);
    assert.equal(got.appliedReason, expected.reason, `${where}: applied reason`);
    if (row.evidence === 'omitted') {
      assert.ok(got.candidate !== undefined, `${where}: no Codex candidate`);
      assert.ok(!('producedAtMs' in got.candidate), `${where}: unknown evidence time is omitted`);
    } else {
      assert.equal(got.candidate?.producedAtMs, T0 + ms(row.evidence), `${where}: evidence time`);
    }
  }
}

function lastKnownPosts(run: Run): number {
  return run.refreshes.filter((r) => r.bar.endsWith(' (last known)')).length;
}

function probeStarts(run: Run): number[] {
  return run.probes.map((p) => p.startMonoMs);
}

// The gap between the evaluation instants of two probe refreshes, by probe index.
function successGap(run: Run, from: number, to: number): number {
  const instants = run.refreshes.filter((r) => r.probeAttempted).map((r) => r.evaluatedAtMs);
  const a = instants[from];
  const b = instants[to];
  assert.ok(a !== undefined && b !== undefined, 'missing probe refresh');
  return b - a;
}

function refreshAt(run: Run, at: number): RefreshRecord {
  const found = run.refreshes.filter((r) => r.evaluatedAtMs === ms(at));
  assert.ok(found.length > 0, `no refresh at ${at} s`);
  return found[0] as RefreshRecord;
}

// The runtime probes when it is built. Built 59.9 s before the 0 s grid tick, its
// first probe keeps that tick 0.1 s inside the 60 s floor, so the next probe starts
// on a file-watch refresh 0.1 s after the tick: an off-grid start.
const OFF_GRID_START = -59.9;

function offGridFires(probeTickAt: number, ticksAfter: number): Fire[] {
  const fires: Fire[] = [-45, -30, -15, 0].map((at) => ({ at }));
  fires.push({ at: 0.1, trigger: 'watch' });
  for (const at of [15, 30, 45, 60]) fires.push({ at });
  for (let k = 0; k <= ticksAfter; k += 1) fires.push({ at: probeTickAt + 15 * k });
  return fires;
}

function offGridWarmRows(): Row[] {
  return [
    accepted(-59.6, 1),
    held(-45, 1, -59.6),
    held(-30, 1, -59.6),
    held(-15, 1, -59.6),
    held(0, 1, -59.6),
    accepted(0.4, 2),
    held(15, 2, 0.4),
    held(30, 2, 0.4),
    held(45, 2, 0.4),
    held(60, 2, 0.4),
  ];
}

function assertQueuedBehindProbe(run: Run, probeIndex: number, label: string): void {
  const probe = run.probes[probeIndex];
  assert.ok(probe !== undefined, label);
  assert.equal(probe.postsAtResult, probe.postsAtStart, `${label}: nothing posted in flight`);
  const probeRefresh = run.refreshes[probe.postsAtStart];
  assert.equal(probeRefresh?.probeAttempted, true, `${label}: the probe refresh posts first`);
  for (const offset of [1, 2]) {
    const queued = run.refreshes[probe.postsAtStart + offset];
    assert.ok(queued !== undefined, `${label}: queued refresh ${offset}`);
    assert.equal(queued.trigger, 'poll', `${label}: queued refresh ${offset} trigger`);
    assert.equal(queued.probeAttempted, false, `${label}: queued refresh ${offset} probed`);
    assert.equal(
      queued.evaluatedAtMs,
      probeRefresh?.evaluatedAtMs,
      `${label}: queued refresh ${offset} evaluates once the probe has finished`,
    );
  }
}

const MANUAL_OUTCOMES: readonly {
  readonly name: string;
  readonly reply: Reply;
  readonly row: (at: number, probes: number) => Row;
}[] = [
  { name: 'lower success', reply: 10, row: (at, probes) => accepted(at, probes, 10) },
  {
    name: 'failure',
    reply: { fail: 'codex_probe_timeout' },
    row: (at, probes) => unavailable(at, probes, 'codex_probe_timeout'),
  },
];

suite('Cockpit runtime — background probe cadence on wall and monotonic clocks', () => {
  teardown(() => {
    for (const runtime of runtimes.splice(0)) runtime.dispose();
  });

  test('K-1 a success 119.9 s or 120.1 s after the last one with an equal reading never shows last known', async () => {
    const below = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30],
      fires: offGridFires(87.6, 4),
    });
    assertRows(
      below,
      [
        ...offGridWarmRows(),
        accepted(120.3, 3),
        held(120.3, 3, 120.3),
        held(120.3, 3, 120.3),
        held(132.6, 3, 120.3),
        accepted(147.9, 4),
      ],
      '119.9 s',
    );
    assert.equal(successGap(below, 1, 2), ms(119.9));
    assert.equal(lastKnownPosts(below), 0);

    // Control: at 119.9 s nothing is overdue, so a lower reading changes nothing.
    const belowLower = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30, 30, 20, 30],
      fires: offGridFires(87.6, 4),
    });
    assertRows(
      belowLower,
      [
        ...offGridWarmRows(),
        held(120.3, 3, 0.4),
        held(120.3, 3, 0.4),
        held(120.3, 3, 0.4),
        held(132.6, 3, 0.4),
        accepted(147.9, 4),
      ],
      '119.9 s, lower reading',
    );
    assert.equal(lastKnownPosts(belowLower), 0);

    const above = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30],
      fires: offGridFires(87.8, 4),
    });
    assertRows(
      above,
      [
        ...offGridWarmRows(),
        accepted(120.5, 3),
        held(120.5, 3, 120.5),
        held(120.5, 3, 120.5),
        held(132.8, 3, 120.5),
        accepted(148.1, 4),
      ],
      '120.1 s',
    );
    assert.equal(successGap(above, 1, 2), ms(120.1));
    assert.equal(lastKnownPosts(above), 0);
  });

  test('K-2 a success 120.1 s late: an equal reading changes nothing, a lower one is last known until a supporting success', async () => {
    // A no-probe refresh 119 s after a success needs the floor to hold the probe
    // back, so the wall clock reads 119 s later while monotonic time moved 12.3 s.
    const fires: Fire[] = [
      ...offGridFires(87.8, 2),
      { at: 239.5, mono: 132.8 },
      { at: 254.5, mono: 147.8 },
    ];
    const equal = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30],
      fires,
    });
    assertRows(
      equal,
      [
        ...offGridWarmRows(),
        accepted(120.5, 3),
        held(120.5, 3, 120.5),
        held(120.5, 3, 120.5),
        held(239.5, 3, 120.5),
        accepted(254.8, 4),
      ],
      'equal reading',
    );
    assert.equal(lastKnownPosts(equal), 0);
    assert.equal(refreshAt(equal, 239.5).ageSeconds, 119);

    const lower = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30, 30, 20, 30],
      fires,
    });
    assertRows(
      lower,
      [
        ...offGridWarmRows(),
        lastKnown(120.5, 3, 0.4),
        lastKnown(120.5, 3, 0.4),
        lastKnown(120.5, 3, 0.4),
        lastKnown(239.5, 3, 0.4),
        accepted(254.8, 4),
      ],
      'lower reading',
    );
    assert.equal(lastKnownPosts(lower), 4);
    // The 120 s timer restarted at the lower success: 119 s on, it is not overdue
    // on its own and the card is last known only through the kept latch.
    assert.equal(refreshAt(lower, 239.5).ageSeconds, 119);
    assert.deepEqual(probeStarts(lower), [-59.9, 0.1, 87.8, 147.8].map(ms));
  });

  test('K-3 the slowest probe after the fastest, from an off-grid start: gap 107.3 s, never last known', async () => {
    const run = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30],
      fires: offGridFires(75, 4),
    });
    assertRows(
      run,
      [
        ...offGridWarmRows(),
        accepted(107.7, 3),
        held(107.7, 3, 107.7),
        held(107.7, 3, 107.7),
        held(120, 3, 107.7),
        accepted(135.3, 4),
      ],
      'K-3',
    );
    assert.deepEqual(probeStarts(run), [-59.9, 0.1, 75, 135].map(ms));
    assert.equal(successGap(run, 1, 2), ms(107.3));
    assert.equal(lastKnownPosts(run), 0);
  });

  test('K-4 the probe-starting tick 12 s late (gap 119.3 s) and 13 s late (gap 120.3 s)', async () => {
    for (const replies of [[30], [30, 30, 20, 30]]) {
      const lowerRead = replies.length > 1;
      const run = await runScenario({
        start: OFF_GRID_START,
        durations: [FAST, FAST, SLOWEST, FAST],
        replies,
        fires: offGridFires(87, 4),
      });
      const evidence = lowerRead ? 0.4 : 119.7;
      assertRows(
        run,
        [
          ...offGridWarmRows(),
          lowerRead ? held(119.7, 3, 0.4) : accepted(119.7, 3),
          held(119.7, 3, evidence),
          held(119.7, 3, evidence),
          held(132, 3, evidence),
          accepted(147.3, 4),
        ],
        `12 s late, ${lowerRead ? 'lower' : 'equal'} reading`,
      );
      assert.equal(successGap(run, 1, 2), ms(119.3));
      assert.equal(lastKnownPosts(run), 0);
    }

    const equal = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30],
      fires: offGridFires(88, 4),
    });
    assertRows(
      equal,
      [
        ...offGridWarmRows(),
        accepted(120.7, 3),
        held(120.7, 3, 120.7),
        held(120.7, 3, 120.7),
        held(133, 3, 120.7),
        accepted(148.3, 4),
      ],
      '13 s late, equal reading',
    );
    assert.equal(successGap(equal, 1, 2), ms(120.3));
    assert.equal(lastKnownPosts(equal), 0);

    const lower = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30, 30, 20, 30],
      fires: offGridFires(88, 4),
    });
    assertRows(
      lower,
      [
        ...offGridWarmRows(),
        lastKnown(120.7, 3, 0.4),
        lastKnown(120.7, 3, 0.4),
        lastKnown(120.7, 3, 0.4),
        lastKnown(133, 3, 0.4),
        accepted(148.3, 4),
      ],
      '13 s late, lower reading',
    );
    assert.equal(lastKnownPosts(lower), 4);
  });

  test('K-5 ticks during a 32.7 s probe wait for it, then evaluate in full without a probe', async () => {
    const run = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30],
      fires: offGridFires(75, 4),
    });
    assertRows(
      run,
      [
        ...offGridWarmRows(),
        accepted(107.7, 3),
        held(107.7, 3, 107.7),
        held(107.7, 3, 107.7),
        held(120, 3, 107.7),
        accepted(135.3, 4),
      ],
      'K-5',
    );
    assertQueuedBehindProbe(run, 2, 'K-5');
    assert.equal(run.probes[2]?.postsAtStart, 10);
    assert.equal(
      run.probes.filter((p) => p.startMonoMs > ms(0.4) && p.startMonoMs <= ms(120)).length,
      1,
      'one probe between the 0.4 s success and the 120 s tick',
    );
    assert.equal(run.refreshes.length, offGridFires(75, 4).length + 1, 'every tick refreshed');
  });

  test('K-6 a forward wall step of 3 min with monotonic time unchanged', async () => {
    const run = await runScenario({
      start: 0,
      durations: [FAST],
      replies: [30],
      fires: [
        { at: 195, mono: 15 },
        { at: 210, mono: 30 },
        { at: 225, mono: 45 },
        { at: 240, mono: 60 },
        { at: 255, mono: 75 },
      ],
    });
    assertRows(
      run,
      [
        accepted(0.3, 1),
        lastKnown(195, 1, 0.3),
        lastKnown(210, 1, 0.3),
        lastKnown(225, 1, 0.3),
        accepted(240.3, 2),
        held(255, 2, 240.3),
      ],
      'K-6',
    );
    assert.deepEqual(probeStarts(run), [0, 60].map(ms));
    assert.equal(lastKnownPosts(run), 3);
  });

  test('K-7 resume with the monotonic clock frozen during sleep (Linux)', async () => {
    const run = await runScenario({
      start: 0,
      durations: [FAST],
      replies: [30],
      fires: [
        { at: 15 },
        { at: 30 },
        { at: 645, mono: 45 },
        { at: 660, mono: 60 },
        { at: 675, mono: 75 },
      ],
    });
    assertRows(
      run,
      [
        accepted(0.3, 1),
        held(15, 1, 0.3),
        held(30, 1, 0.3),
        lastKnown(645, 1, 0.3),
        accepted(660.3, 2),
        held(675, 2, 660.3),
      ],
      'K-7',
    );
    assert.deepEqual(probeStarts(run), [0, 60].map(ms));
    assert.equal(lastKnownPosts(run), 1);
  });

  test('K-8 resume with the monotonic clock running during sleep (macOS, Windows)', async () => {
    const fires: Fire[] = [15, 30, 630, 645, 660, 675, 690].map((at) => ({ at }));
    const equal = await runScenario({ start: 0, durations: [FAST], replies: [30], fires });
    assertRows(
      equal,
      [
        accepted(0.3, 1),
        held(15, 1, 0.3),
        held(30, 1, 0.3),
        accepted(630.3, 2),
        held(645, 2, 630.3),
        held(660, 2, 630.3),
        held(675, 2, 630.3),
        accepted(690.3, 3),
      ],
      'supporting reading',
    );
    assert.deepEqual(probeStarts(equal), [0, 630, 690].map(ms));
    assert.equal(lastKnownPosts(equal), 0);

    const lower = await runScenario({
      start: 0,
      durations: [FAST],
      replies: [30, 20, 30],
      fires,
    });
    assertRows(
      lower,
      [
        accepted(0.3, 1),
        held(15, 1, 0.3),
        held(30, 1, 0.3),
        lastKnown(630.3, 2, 0.3),
        lastKnown(645, 2, 0.3),
        lastKnown(660, 2, 0.3),
        lastKnown(675, 2, 0.3),
        accepted(690.3, 3),
      ],
      'lower reading',
    );
    assert.equal(lastKnownPosts(lower), 4);
  });

  test('K-9 a manual refresh while last known probes at once and reads its reply as a first observation', async () => {
    for (const outcome of MANUAL_OUTCOMES) {
      const afterLateLower = await runScenario({
        start: OFF_GRID_START,
        durations: [FAST, FAST, SLOWEST, FAST],
        replies: [30, 30, 20, outcome.reply],
        fires: [...offGridFires(87.8, 2), { at: 125, trigger: 'manual' }],
      });
      assertRows(
        afterLateLower,
        [
          ...offGridWarmRows(),
          lastKnown(120.5, 3, 0.4),
          lastKnown(120.5, 3, 0.4),
          lastKnown(120.5, 3, 0.4),
          outcome.row(125.3, 4),
        ],
        `late lower success, manual ${outcome.name}`,
      );
      assert.equal(afterLateLower.probes[3]?.startMonoMs, ms(125), 'inside the 60 s floor');

      const afterForwardStep = await runScenario({
        start: 0,
        durations: [FAST],
        replies: [30, outcome.reply],
        fires: [
          { at: 195, mono: 15 },
          { at: 200, mono: 20, trigger: 'manual' },
        ],
      });
      assertRows(
        afterForwardStep,
        [accepted(0.3, 1), lastKnown(195, 1, 0.3), outcome.row(200.3, 2)],
        `forward step, manual ${outcome.name}`,
      );

      const afterLinuxResume = await runScenario({
        start: 0,
        durations: [FAST],
        replies: [30, outcome.reply],
        fires: [
          { at: 15 },
          { at: 30 },
          { at: 645, mono: 45 },
          { at: 650, mono: 50, trigger: 'manual' },
        ],
      });
      assertRows(
        afterLinuxResume,
        [
          accepted(0.3, 1),
          held(15, 1, 0.3),
          held(30, 1, 0.3),
          lastKnown(645, 1, 0.3),
          outcome.row(650.3, 2),
        ],
        `Linux resume, manual ${outcome.name}`,
      );

      const afterResumeLower = await runScenario({
        start: 0,
        durations: [FAST],
        replies: [30, 20, outcome.reply],
        fires: [{ at: 15 }, { at: 30 }, { at: 630 }, { at: 640, trigger: 'manual' }],
      });
      assertRows(
        afterResumeLower,
        [
          accepted(0.3, 1),
          held(15, 1, 0.3),
          held(30, 1, 0.3),
          lastKnown(630.3, 2, 0.3),
          outcome.row(640.3, 3),
        ],
        `macOS/Windows resume with a lower reading, manual ${outcome.name}`,
      );

      for (const run of [afterLateLower, afterForwardStep, afterLinuxResume, afterResumeLower]) {
        const manual = run.refreshes.at(-1);
        assert.equal(manual?.trigger, 'manual');
        assert.equal(manual?.probeAttempted, true);
        assert.equal(manual?.manualForcedProbe, true);
      }
    }
  });

  test('K-10a a backward step of 1 h makes the evidence time unknown until a supporting success', async () => {
    const run = await runScenario({
      start: 0,
      durations: [FAST],
      replies: [30, 20, 30],
      fires: [
        { at: 15 },
        { at: 30 },
        { at: -3555, mono: 45 },
        { at: -3540, mono: 60 },
        { at: -3525, mono: 75 },
        { at: -3510, mono: 90 },
        { at: -3495, mono: 105 },
        { at: -3480, mono: 120 },
        { at: -3465, mono: 135 },
      ],
    });
    assertRows(
      run,
      [
        accepted(0.3, 1),
        held(15, 1, 0.3),
        held(30, 1, 0.3),
        lastKnown(-3555, 1, 'omitted'),
        lastKnown(-3539.7, 2, 'omitted'),
        lastKnown(-3525, 2, 'omitted'),
        lastKnown(-3510, 2, 'omitted'),
        lastKnown(-3495, 2, 'omitted'),
        accepted(-3479.7, 3),
        held(-3465, 3, -3479.7),
      ],
      'K-10a',
    );
    assert.deepEqual(probeStarts(run), [0, 60, 120].map(ms));
    assert.equal(lastKnownPosts(run), 5);
  });

  test('K-10b a backward step that leaves only the last success ahead keeps the evidence time and latches', async () => {
    const run = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, 25.4, FAST],
      replies: [30, 30, 20, 30],
      fires: [
        ...offGridFires(75, 1),
        { at: 45, mono: 105 },
        { at: 60, mono: 120 },
        { at: 75, mono: 135 },
        { at: 90, mono: 150 },
      ],
    });
    assertRows(
      run,
      [
        ...offGridWarmRows(),
        held(100.4, 3, 0.4),
        held(100.4, 3, 0.4),
        lastKnown(45, 3, 0.4),
        lastKnown(60, 3, 0.4),
        accepted(75.3, 4),
        held(90, 4, 75.3),
      ],
      'K-10b',
    );
    assert.equal(successGap(run, 1, 2), ms(100));
    assert.deepEqual(probeStarts(run), [-59.9, 0.1, 75, 135].map(ms));
    assert.equal(lastKnownPosts(run), 2);
  });

  test('K-10 three backward steps of 10 min within 5 min of monotonic time allow at most 6 probes', async () => {
    const fires: Fire[] = [];
    for (let mono = 15; mono <= 300; mono += 15) {
      const steps = mono <= 60 ? 0 : mono <= 150 ? 1 : mono <= 240 ? 2 : 3;
      fires.push({ at: mono - 600 * steps, mono });
    }
    const run = await runScenario({ start: 0, durations: [FAST], replies: [30], fires });
    assertRows(
      run,
      [
        accepted(0.3, 1),
        held(15, 1, 0.3),
        held(30, 1, 0.3),
        held(45, 1, 0.3),
        accepted(60.3, 2),
        lastKnown(-525, 2, 'omitted'),
        lastKnown(-510, 2, 'omitted'),
        lastKnown(-495, 2, 'omitted'),
        accepted(-479.7, 3),
        held(-465, 3, -479.7),
        held(-450, 3, -479.7),
        lastKnown(-1035, 3, 'omitted'),
        accepted(-1019.7, 4),
        held(-1005, 4, -1019.7),
        held(-990, 4, -1019.7),
        held(-975, 4, -1019.7),
        accepted(-959.7, 5),
        lastKnown(-1545, 5, 'omitted'),
        lastKnown(-1530, 5, 'omitted'),
        lastKnown(-1515, 5, 'omitted'),
        accepted(-1499.7, 6),
      ],
      'K-10',
    );
    const inWindow = run.probes.filter((p) => p.startMonoMs >= 0 && p.startMonoMs <= ms(300));
    assert.ok(inWindow.length <= 6, 'at most one probe per 60 s of monotonic time');
    assert.deepEqual(probeStarts(run), [0, 60, 120, 180, 240, 300].map(ms));
    assert.equal(lastKnownPosts(run), 7);
  });

  test('K-11 the first refresh probes with the monotonic clock at 0', async () => {
    const run = await runScenario({
      start: 0,
      monoOriginMs: 0,
      durations: [FAST],
      replies: [30],
      fires: [
        { at: 15 },
        { at: 30 },
        { at: 45 },
        { at: 59.9, trigger: 'watch' },
        { at: 60 },
        { at: 75 },
      ],
    });
    assertRows(
      run,
      [
        accepted(0.3, 1),
        held(15, 1, 0.3),
        held(30, 1, 0.3),
        held(45, 1, 0.3),
        held(59.9, 1, 0.3),
        accepted(60.3, 2),
        held(75, 2, 60.3),
      ],
      'K-11',
    );
    assert.deepEqual(probeStarts(run), [0, 60_000]);
  });

  test('K-12 prototype scenarios T4, T13, T15 and T16 through the runtime', async () => {
    function reply(metric: Metric, used: number): Reply {
      const resetsAt = new Date(T0 + (metric === 'session' ? 5 * 3600 : 3 * 86400) * 1000);
      return (wallMs) => [reading(metric, used, wallMs, resetsAt.toISOString())];
    }

    const t4 = await runScenario({
      start: 0,
      metric: 'session',
      durations: [0],
      replies: [reply('session', 60), reply('session', 50), reply('session', 60)],
      fires: [
        { at: 0, trigger: 'watch' },
        { at: 130, mono: 40, trigger: 'watch' },
        { at: 145, mono: 55 },
        { at: 151, mono: 61 },
        { at: 166, mono: 76 },
        { at: 212, mono: 122 },
      ],
    });
    assertRows(
      t4,
      [
        accepted(0, 1, 60),
        held(0, 1, 0, 60),
        lastKnown(130, 1, 0, 60),
        lastKnown(145, 1, 0, 60),
        lastKnown(151, 2, 0, 60),
        lastKnown(166, 2, 0, 60),
        accepted(212, 3, 60),
      ],
      'T4',
      'session',
    );
    assert.deepEqual(probeStarts(t4), [0, 61, 122].map(ms));

    const t13 = await runScenario({
      start: 0,
      durations: [0],
      replies: [reply('weekly', 30), reply('weekly', 20), reply('weekly', 30)],
      fires: [
        { at: 0, trigger: 'watch' },
        { at: -3585, mono: 15 },
        { at: -3540, mono: 60 },
        { at: -3525, mono: 75 },
        { at: -3480, mono: 120 },
      ],
    });
    assertRows(
      t13,
      [
        accepted(0, 1),
        held(0, 1, 0),
        lastKnown(-3585, 1, 'omitted'),
        lastKnown(-3540, 2, 'omitted'),
        lastKnown(-3525, 2, 'omitted'),
        accepted(-3480, 3),
      ],
      'T13',
    );
    assert.deepEqual(probeStarts(t13), [0, 60, 120].map(ms));

    const t15 = await runScenario({
      start: 0,
      durations: [0],
      replies: [reply('weekly', 30)],
      fires: [
        { at: 0, trigger: 'watch' },
        { at: 15 },
        { at: 3615, mono: 16 },
        { at: 3645, mono: 46 },
        { at: 3660, mono: 61 },
      ],
    });
    assertRows(
      t15,
      [
        accepted(0, 1),
        held(0, 1, 0),
        held(15, 1, 0),
        lastKnown(3615, 1, 0),
        lastKnown(3645, 1, 0),
        accepted(3660, 2),
      ],
      'T15',
    );
    assert.deepEqual(probeStarts(t15), [0, 61].map(ms));

    const t16 = await runScenario({
      start: 0,
      durations: [0],
      replies: [reply('weekly', 30)],
      fires: [
        { at: 0, trigger: 'watch' },
        { at: 195, mono: 15 },
        { at: 240, mono: 60 },
      ],
    });
    assertRows(t16, [accepted(0, 1), held(0, 1, 0), lastKnown(195, 1, 0), accepted(240, 2)], 'T16');
    assert.deepEqual(probeStarts(t16), [0, 60].map(ms));
  });

  test('K-13 a 30 s stall with worst-case probe durations', async () => {
    const equal = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30],
      fires: offGridFires(105, 4),
    });
    assertRows(
      equal,
      [
        ...offGridWarmRows(),
        accepted(137.7, 3),
        held(137.7, 3, 137.7),
        held(137.7, 3, 137.7),
        held(150, 3, 137.7),
        accepted(165.3, 4),
      ],
      'equal reading',
    );
    assert.equal(successGap(equal, 1, 2), ms(137.3));
    assertQueuedBehindProbe(equal, 2, 'equal reading');
    assert.equal(
      equal.probes.filter((p) => p.startMonoMs > ms(0.4) && p.startMonoMs < ms(165)).length,
      1,
      'one probe in the window',
    );
    assert.equal(lastKnownPosts(equal), 0);

    const lower = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST, FAST, SLOWEST, FAST],
      replies: [30, 30, 20, 30],
      fires: offGridFires(105, 4),
    });
    assertRows(
      lower,
      [
        ...offGridWarmRows(),
        lastKnown(137.7, 3, 0.4),
        lastKnown(137.7, 3, 0.4),
        lastKnown(137.7, 3, 0.4),
        lastKnown(150, 3, 0.4),
        accepted(165.3, 4),
      ],
      'lower reading',
    );
    assertQueuedBehindProbe(lower, 2, 'lower reading');
    assert.deepEqual(probeStarts(lower), [-59.9, 0.1, 105, 165].map(ms));
    assert.equal(lastKnownPosts(lower), 4);
  });

  test('K-14 stalls of 44 s and 46 s with typical probe durations', async () => {
    for (const replies of [[30], [30, 30, 20, 30]]) {
      const lowerRead = replies.length > 1;
      const run = await runScenario({
        start: OFF_GRID_START,
        durations: [FAST],
        replies,
        fires: offGridFires(119, 4),
      });
      const evidence = lowerRead ? 0.4 : 119.3;
      assertRows(
        run,
        [
          ...offGridWarmRows(),
          lowerRead ? held(119.3, 3, 0.4) : accepted(119.3, 3),
          held(134, 3, evidence),
          held(149, 3, evidence),
          held(164, 3, evidence),
          accepted(179.3, 4),
        ],
        `44 s, ${lowerRead ? 'lower' : 'equal'} reading`,
      );
      assert.equal(successGap(run, 1, 2), ms(118.9));
      assert.equal(lastKnownPosts(run), 0);
    }

    const equal = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST],
      replies: [30],
      fires: offGridFires(121, 4),
    });
    assertRows(
      equal,
      [
        ...offGridWarmRows(),
        accepted(121.3, 3),
        held(136, 3, 121.3),
        held(151, 3, 121.3),
        held(166, 3, 121.3),
        accepted(181.3, 4),
      ],
      '46 s, equal reading',
    );
    assert.equal(successGap(equal, 1, 2), ms(120.9));
    assert.equal(lastKnownPosts(equal), 0);

    const lower = await runScenario({
      start: OFF_GRID_START,
      durations: [FAST],
      replies: [30, 30, 20, 30],
      fires: offGridFires(121, 4),
    });
    assertRows(
      lower,
      [
        ...offGridWarmRows(),
        lastKnown(121.3, 3, 0.4),
        lastKnown(136, 3, 0.4),
        lastKnown(151, 3, 0.4),
        lastKnown(166, 3, 0.4),
        accepted(181.3, 4),
      ],
      '46 s, lower reading',
    );
    assert.deepEqual(probeStarts(lower), [-59.9, 0.1, 121, 181].map(ms));
    assert.equal(lastKnownPosts(lower), 4);
  });
});
