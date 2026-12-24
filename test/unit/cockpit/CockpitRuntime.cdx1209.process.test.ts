// Held Codex freshness through real child processes: guarded Node fake
// app-servers started by the production probe run, a refresh loop built through
// the loop lifecycle the way extension.ts builds it, the retention gate, the
// stabilization pass, the card builder, the status bar and both diagnostics
// surfaces (Cockpit Diagnostics lines and the Source Doctor findings), on fake
// wall and monotonic clocks. Each sequence has its own runtime, guard and temp
// root and asserts its own guarded starts; the suite asserts the exact total.
//
// Every post is recorded with the attempt, retention and loop snapshots taken
// when it was posted, so each step is checked against the state that produced it.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type CodexProbeAttemptSnapshot,
  codexProbeDiagnosticsLines,
  createCodexProbeAttemptRecorder,
} from '../../../src/adapters/codex/CodexProbeAttemptRecorder';
import {
  type CockpitLoopLifecycle,
  createCockpitLoopLifecycle,
} from '../../../src/cockpit/CockpitLoopLifecycle';
import { type CockpitRuntime, createCockpitRuntime } from '../../../src/cockpit/CockpitRuntime';
import type {
  CodexFreshnessTier,
  CodexProbeRetentionDiagnosticsSnapshot,
  CodexRetentionStepRuleId,
} from '../../../src/cockpit/CodexProbeRetentionGate';
import {
  buildGaugeCardViewModels,
  cardsCarryCodexValue,
  type GaugeCardViewModel,
} from '../../../src/cockpit/GaugeCardViewModel';
import * as loopModule from '../../../src/cockpit/NativeStatusRefreshLoop';
import {
  codexProbeVisibleForCockpit,
  visibleAgentsForCardVisibility,
} from '../../../src/cockpit/providerCardVisibility';
import type { CockpitFieldReason } from '../../../src/core/cockpit/CockpitState';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import { checkCodexNativeSource } from '../../../src/core/sourceDoctor/checkCodexNativeSource';
import type { NativeSourceDoctorFinding } from '../../../src/core/sourceDoctor/types';
import {
  buildCockpitStatusTooltip,
  formatCockpitStatusBarText,
} from '../../../src/status/StatusBarUsageItem';
import {
  createGuardedProbeRun,
  createGuardedSpawn,
  type FakeReply,
  type FakeReplyWindow,
  fakeShellPath,
  type GuardedSpawn,
  type GuardPlan,
  type PlannedStart,
  type RecordedAttemptCall,
  type RecordingAttemptRecorder,
  recordAttemptCalls,
  setCurrentTest,
  startRegistry,
} from '../../_helpers/fakeCodexSpawn';

export const CDX1209_TEST_TITLES: readonly string[] = [
  'Q-1 a weekly-only value stays last known at its own evidence time through drift, no-probe polls and a missing executable, and only a supporting reply recovers it',
  'Q-2 a lower-only success after a failure keeps the value last known; an equal reply recovers it',
  'Q-3 mixed support keeps the card last known; a reply omitting the weekly window drops it and the 5h value reads fresh',
  'Q-4 a failure on the tick the weekly window expires leaves the 5h value last known, never fresh',
  'Q-5 an older-window reply keeps the held value and its reset; an out-of-range reset is a failure, not a crash',
  'Q-6 turning the probe off mid-probe cancels the attempt before the rate-limit request; the cards and the Source Doctor read disabled',
  'Q-7 a 1 h backward wall step and a Linux-style resume read last known until a supporting reply',
];

// Guarded starts per sequence, every attempted start counted: a planned missing
// executable is attempted but spawns no child, and the login-shell lookup that
// follows it is a started fake shell.
const EXPECTED_STARTS: readonly number[] = [5, 4, 4, 2, 3, 2, 3];
const TOTAL_STARTS = 23;

const SECOND = 1_000;
const T0 = Date.parse('2026-06-11T12:00:00.000Z');
const MONO0 = 5_000_000;
const SESSION_RESET_S = (T0 + 3 * 3_600 * SECOND) / SECOND;
const WEEKLY_RESET_S = (T0 + 3 * 86_400 * SECOND) / SECOND;
const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];
const RATE_LIMITS_LINE = 'method account/rateLimits/read';
const VISIBILITY = { claude: false, codex: true } as const;
const POLL_STEP_MS = 25;
const POLL_BOUND_MS = 5_000;
const PROCESS_TEST_TIMEOUT_MS = 30_000;
// Below the 2.5 s login-shell lookup bound and the 15 s probe timeout: a step
// that waited for either cannot pass.
const FAIL_FAST_BOUND_MS = 1_000;

const APP_SERVER = { requested: 'codex', mapped: 'fake-app-server' };
const MISSING = { requested: 'codex', mapped: 'enoent' };

interface Clock {
  wallMs: number;
  monoMs: number;
}

interface Settings {
  probe: boolean;
}

interface Post {
  // The setup whose runtime posted, or the interim post that replaced it.
  readonly by: number | 'interim' | 'failed';
  readonly cards: GaugeCardViewModel[];
  readonly card: GaugeCardViewModel;
  // The Codex candidate the chain handed to the card builder for this post.
  readonly candidate: SourceCandidate | undefined;
  readonly retention: CodexProbeRetentionDiagnosticsSnapshot | undefined;
  readonly attempt: CodexProbeAttemptSnapshot;
  readonly doctor: readonly NativeSourceDoctorFinding[];
}

interface Sequence {
  readonly clock: Clock;
  readonly settings: Settings;
  readonly guard: GuardedSpawn;
  readonly recorder: RecordingAttemptRecorder;
  readonly lifecycle: CockpitLoopLifecycle<CockpitRuntime>;
  readonly posts: Post[];
  readonly hooks: ((call: RecordedAttemptCall) => void)[];
}

interface Expected {
  readonly freshness: GaugeCardViewModel['freshness'];
  readonly reason: CockpitFieldReason | undefined;
  // `omitted`: the evidence time is unknown and the candidate carries none.
  readonly producedAtMs: number | 'omitted';
  readonly bar: string;
  readonly step: CodexRetentionStepRuleId;
  readonly tier: CodexFreshnessTier;
  readonly appliedReason: CockpitFieldReason | undefined;
  readonly outcome: CodexProbeAttemptSnapshot['outcome'];
  readonly stage: CodexProbeAttemptSnapshot['stage'];
  readonly previous: CodexProbeAttemptSnapshot['previousResult'];
  readonly doctor: readonly string[];
}

let root = '';
let current: Sequence | undefined;
const restorers: (() => void)[] = [];

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition: () => boolean, boundMs = POLL_BOUND_MS): Promise<boolean> {
  const deadline = performance.now() + boundMs;
  while (performance.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_STEP_MS));
  }
  return condition();
}

function reply(windows: FakeReply): PlannedStart {
  return { kind: 'app-server', behaviour: 'reply', reply: windows };
}

function session(usedPercent: number, resetsAt = SESSION_RESET_S): FakeReplyWindow {
  return { usedPercent, resetsAt };
}

function weekly(usedPercent: number, resetsAt = WEEKLY_RESET_S): FakeReplyWindow {
  return { usedPercent, resetsAt };
}

function disabledBlocker(): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: 0,
    scope: { provider: 'openai', agent: 'codex' },
    unavailableReason: 'codex_probe_disabled',
  };
}

function codexCard(cards: readonly GaugeCardViewModel[]): GaugeCardViewModel {
  const card = cards.find((candidate) => candidate.agent === 'codex');
  assert.ok(card, 'expected a Codex card');
  return card;
}

function doctorFindings(
  settings: Settings,
  runtime: CockpitRuntime | undefined,
  attempt: CodexProbeAttemptSnapshot,
  cards: readonly GaugeCardViewModel[],
): readonly NativeSourceDoctorFinding[] {
  const effective = codexProbeVisibleForCockpit(settings.probe, VISIBILITY);
  return checkCodexNativeSource({
    visible: true,
    configuredProbeEnabled: settings.probe,
    effectiveProbeEnabled: effective,
    effectiveScope: 'user',
    loop: runtime?.loop.diagnosticsSnapshot(),
    retention: runtime?.codexRetention.diagnosticsSnapshot(),
    codexValuePublished: cardsCarryCodexValue(cards),
    attempt,
  }).findings;
}

// Records what the runtime's own chain hands to the card builder; the original
// export is restored in teardown.
function observeBuiltCandidates(built: (readonly SourceCandidate[])[]): void {
  const createLoop = loopModule.createNativeStatusRefreshLoop;
  const observed: typeof createLoop = (options) => {
    const build = options.buildViewModels ?? buildGaugeCardViewModels;
    return createLoop({
      ...options,
      buildViewModels: (buildOptions) => {
        built.push(buildOptions.candidates);
        return build(buildOptions);
      },
    });
  };
  assert.ok(Reflect.set(loopModule, 'createNativeStatusRefreshLoop', observed));
  restorers.push(() => {
    Reflect.set(loopModule, 'createNativeStatusRefreshLoop', createLoop);
  });
}

// One runtime per sequence, prepared as extension.ts prepares it: asynchronous
// work first, then the settings read, then a synchronous factory; interim cards
// from the production builder as extension.ts composes them.
function startSequence(plan: GuardPlan): Sequence {
  const fake = createGuardedSpawn({ root, plan, allowedEnvKeys: ALLOWED_ENV_KEYS });
  const clock: Clock = { wallMs: T0, monoMs: MONO0 };
  const now = (): Date => new Date(clock.wallMs);
  const settings: Settings = { probe: true };
  const hooks: ((call: RecordedAttemptCall) => void)[] = [];
  const recorder = recordAttemptCalls(createCodexProbeAttemptRecorder({ now }), (call) => {
    for (const hook of hooks) hook(call);
  });
  const posts: Post[] = [];
  const built: (readonly SourceCandidate[])[] = [];
  observeBuiltCandidates(built);
  let setups = 0;

  const record = (by: Post['by'], cards: GaugeCardViewModel[], runtime?: CockpitRuntime): void => {
    const attempt = recorder.snapshot();
    posts.push({
      by,
      cards,
      card: codexCard(cards),
      candidate:
        runtime === undefined
          ? undefined
          : built.at(-1)?.find((candidate) => candidate.scope.agent === 'codex'),
      retention: runtime?.codexRetention.diagnosticsSnapshot(),
      attempt,
      doctor: doctorFindings(settings, runtime, attempt, cards),
    });
  };

  const postInterim = (setupFailed: boolean): void => {
    const probeEnabled = codexProbeVisibleForCockpit(settings.probe, VISIBILITY);
    const reason: CockpitFieldReason = !probeEnabled
      ? 'codex_probe_disabled'
      : setupFailed
        ? 'codex_native_status_unavailable'
        : 'codex_probe_pending';
    const cards = buildGaugeCardViewModels({
      candidates: [{ ...disabledBlocker(), unavailableReason: reason }],
      configuredAgents: visibleAgentsForCardVisibility(VISIBILITY),
      now,
    });
    record(setupFailed ? 'failed' : 'interim', cards);
  };

  const lifecycle = createCockpitLoopLifecycle<CockpitRuntime>({
    prepare: async () => {
      setups += 1;
      const setup = setups;
      // Stands in for the imports and the salt the extension awaits.
      await nextTurn();
      const probeEnabled = codexProbeVisibleForCockpit(settings.probe, VISIBILITY);
      return () => {
        const runtime: CockpitRuntime = createCockpitRuntime({
          snapshotPaths: [],
          configuredAgents: visibleAgentsForCardVisibility(VISIBILITY),
          gather: () => (probeEnabled ? [] : [disabledBlocker()]),
          runProbe: createGuardedProbeRun(fake, {
            probeEnabled: () => probeEnabled,
            recorder,
            now,
          }),
          probeEnabled,
          pollIntervalSeconds: 15,
          // The first post follows an awaited gather, after `runtime` is set.
          post: (cards) => record(setup, cards, runtime),
          diagnostics: { record: () => {} },
          now,
          monotonicNowMs: () => clock.monoMs,
          // The test fires every poll itself.
          setIntervalFn: () => ({}),
          clearIntervalFn: () => {},
        });
        return runtime;
      };
    },
    onInvalidated: () => postInterim(false),
    onSetupFailed: () => postInterim(true),
  });
  const sequence = { clock, settings, guard: fake, recorder, lifecycle, posts, hooks };
  current = sequence;
  return sequence;
}

// Builds the runtime and settles its startup refresh, which probes.
async function start(s: Sequence): Promise<Post> {
  const runtime = await s.lifecycle.ensure();
  assert.ok(runtime !== undefined, 'no runtime was built');
  const posted = await waitFor(() => s.posts.length === 1);
  assert.ok(posted, 'the startup refresh never posted');
  return s.posts[0] as Post;
}

interface Tick {
  readonly post: Post;
  readonly elapsedMs: number;
}

// One poll after moving the clocks; the loop alone decides whether it probes.
async function poll(s: Sequence, wallStepMs: number, monoStepMs = wallStepMs): Promise<Tick> {
  s.clock.wallMs += wallStepMs;
  s.clock.monoMs += monoStepMs;
  const runtime = s.lifecycle.current();
  assert.ok(runtime !== undefined, 'no current runtime');
  const before = s.posts.length;
  const startedAt = performance.now();
  await runtime.loop.refresh('poll');
  const elapsedMs = performance.now() - startedAt;
  assert.equal(s.posts.length, before + 1, 'one post per poll');
  return { post: s.posts.at(-1) as Post, elapsedMs };
}

function attemptLines(attempt: CodexProbeAttemptSnapshot): string[] {
  const kept = [
    '- codex probe last stage:',
    '- codex probe attempt outcome:',
    '- codex probe previous completed result:',
  ];
  return codexProbeDiagnosticsLines(attempt).filter((line) =>
    kept.some((prefix) => line.startsWith(prefix)),
  );
}

function assertPost(post: Post, expected: Expected, label: string): void {
  assert.equal(post.card.freshness, expected.freshness, `${label}: card state`);
  assert.equal(post.card.reason, expected.reason, `${label}: card reason`);
  assert.ok(post.candidate !== undefined, `${label}: no Codex candidate`);
  if (expected.producedAtMs === 'omitted') {
    assert.ok(!('producedAtMs' in post.candidate), `${label}: unknown evidence time is omitted`);
  } else {
    assert.equal(post.candidate.producedAtMs, expected.producedAtMs, `${label}: evidence time`);
  }
  assert.equal(formatCockpitStatusBarText(post.cards), expected.bar, `${label}: status bar`);
  assert.equal(post.retention?.lastStepRuleId, expected.step, `${label}: retention step`);
  assert.equal(post.retention?.freshnessTier, expected.tier, `${label}: freshness tier`);
  assert.equal(post.retention?.lastAppliedReason, expected.appliedReason, `${label}: reason`);
  assert.deepEqual(
    attemptLines(post.attempt),
    [
      `- codex probe last stage: ${expected.stage}`,
      `- codex probe attempt outcome: ${expected.outcome}`,
      `- codex probe previous completed result: ${expected.previous}`,
    ],
    `${label}: Cockpit Diagnostics`,
  );
  assert.deepEqual(
    post.doctor.map((finding) => `${finding.ruleId} ${finding.severity}`),
    expected.doctor,
    `${label}: Source Doctor`,
  );
}

function factValue(finding: NativeSourceDoctorFinding | undefined, name: string): unknown {
  return finding?.facts?.find((fact) => fact.name === name)?.value;
}

function tooltipLine(post: Post, prefix: string): string | undefined {
  return buildCockpitStatusTooltip(post.cards)
    .split('\n')
    .find((line) => line.startsWith(prefix));
}

function lastKnownFlag(candidate: SourceCandidate | undefined): unknown {
  return candidate === undefined ? undefined : Reflect.get(candidate, 'lastKnown');
}

const ENABLED = 'doctor_codex_probe_enabled ok';
const DOCTOR_FRESH = [ENABLED, 'doctor_codex_probe_stage ok', 'doctor_codex_last_known_value ok'];
const DOCTOR_FAILED = [
  ENABLED,
  'doctor_codex_probe_stage warning',
  'doctor_codex_probe_degraded warning',
];
const DOCTOR_STALE = [ENABLED, 'doctor_codex_probe_stage ok', 'doctor_codex_probe_stale warning'];

function fresh(bar: string, producedAtMs: number, accepted: boolean): Partial<Expected> {
  return {
    freshness: 'fresh',
    reason: undefined,
    producedAtMs,
    bar,
    step: accepted ? 'codex_retention_accepted_fresh' : 'codex_retention_held_fresh',
    tier: 'fresh',
    appliedReason: undefined,
  };
}

function retained(
  bar: string,
  producedAtMs: number,
  reason: CockpitFieldReason,
): Partial<Expected> {
  return {
    freshness: 'degraded',
    reason,
    producedAtMs,
    bar: `${bar} (last known)`,
    step: 'codex_retention_retained_degraded',
    tier: 'retained',
    appliedReason: reason,
  };
}

function stale(bar: string, producedAtMs: number | 'omitted'): Partial<Expected> {
  return {
    freshness: 'degraded',
    reason: 'codex_probe_stale',
    producedAtMs,
    bar: `${bar} (last known)`,
    step: 'codex_retention_held_stale',
    tier: 'stale',
    appliedReason: 'codex_probe_stale',
  };
}

function succeeded(previous: Expected['previous']): Partial<Expected> {
  return { outcome: 'succeeded', stage: 'completed', previous, doctor: DOCTOR_FRESH };
}

function failed(stage: Expected['stage'], previous: Expected['previous']): Partial<Expected> {
  return { outcome: 'failed', stage, previous, doctor: DOCTOR_FAILED };
}

function expect(...parts: Partial<Expected>[]): Expected {
  return Object.assign({}, ...parts) as Expected;
}

suite('Cockpit runtime — held Codex freshness through real fake processes', () => {
  setup(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cdx1209-'));
    current = undefined;
    setCurrentTest(this.currentTest?.title);
  });

  teardown(async function () {
    const s = current;
    current = undefined;
    setCurrentTest(undefined);
    try {
      s?.lifecycle.dispose();
      if (s !== undefined) {
        const starts = s.guard.starts.map((start) => start.mapped).join(', ');
        const label = this.currentTest?.title.slice(0, 3) ?? '-';
        console.log(
          `      guarded starts ${label}: attempted ${s.guard.starts.length} (${starts}); spawned children ${s.guard.children.length}`,
        );
        await s.guard.waitForChildrenClosed();
        s.guard.assertClean();
      }
    } finally {
      s?.guard.killRemaining();
      await s?.guard.waitForChildrenClosed();
      for (const restore of restorers.splice(0).reverse()) restore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  suiteTeardown(() => {
    const counts = CDX1209_TEST_TITLES.map((title) => startRegistry.get(title) ?? 0);
    const total = counts.reduce((sum, count) => sum + count, 0);
    console.log(`      guarded starts in this file: ${counts.join(' + ')} = ${total}`);
    assert.deepEqual(counts, EXPECTED_STARTS, 'guarded starts per sequence');
    assert.equal(total, TOTAL_STARTS, 'guarded starts in this file');
  });

  test(CDX1209_TEST_TITLES[0] as string, async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const shell = fakeShellPath(root);
    const s = startSequence({
      codexStarts: [
        reply({ secondary: weekly(30) }),
        { kind: 'app-server', behaviour: 'drift' },
        { kind: 'enoent' },
        reply({ secondary: weekly(30) }),
      ],
      shell: { path: shell, behaviour: 'empty' },
    });
    const bar = 'TG: Codex 30% weekly';

    assertPost(await start(s), expect(fresh(bar, T0, true), succeeded('none')), 'valid');

    const drift = await poll(s, 60 * SECOND);
    const afterDrift = expect(
      retained(bar, T0, 'codex_probe_parse_failed_after_valid'),
      failed('ratelimits_received', 'succeeded'),
    );
    assertPost(drift.post, afterDrift, 'drift');
    for (const seconds of [75, 90, 105]) {
      const tick = await poll(s, 15 * SECOND);
      assertPost(tick.post, afterDrift, `no-probe ${seconds} s`);
    }

    const missing = await poll(s, 15 * SECOND);
    assertPost(
      missing.post,
      expect(
        retained(bar, T0, 'codex_probe_temporarily_unavailable'),
        failed('cli_not_found', 'failed'),
      ),
      'missing executable',
    );
    assert.equal(missing.post.attempt.cliResolver, 'not_found');
    assert.equal(missing.post.attempt.cliResolverStage, 'nvm_not_found');

    const recovered = T0 + 180 * SECOND;
    const recovery = await poll(s, 60 * SECOND);
    assertPost(
      recovery.post,
      expect(fresh(bar, recovered, true), succeeded('failed')),
      'supporting reply',
    );
    assert.equal(recovery.post.attempt.cliResolver, 'extension_path');
    const after = await poll(s, 15 * SECOND);
    assertPost(after.post, expect(fresh(bar, recovered, false), succeeded('failed')), 'no-probe');

    console.log(
      `      drift step ${Math.round(drift.elapsedMs)} ms; missing-executable step ${Math.round(missing.elapsedMs)} ms`,
    );
    assert.ok(drift.elapsedMs < FAIL_FAST_BOUND_MS, `drift took ${drift.elapsedMs} ms`);
    assert.ok(missing.elapsedMs < FAIL_FAST_BOUND_MS, `missing took ${missing.elapsedMs} ms`);
    assert.equal(s.recorder.begun(), 4, 'probes at 0 s, 60 s, 120 s and 180 s only');
    assert.deepEqual(s.guard.starts, [
      APP_SERVER,
      APP_SERVER,
      MISSING,
      { requested: shell, mapped: 'fake-login-shell' },
      APP_SERVER,
    ]);
    assert.equal(s.guard.children.length, 4, 'the missing executable spawned no child');
  });

  test(CDX1209_TEST_TITLES[1] as string, async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const s = startSequence({
      codexStarts: [
        reply({ primary: session(30) }),
        { kind: 'app-server', behaviour: 'drift' },
        reply({ primary: session(25) }),
        reply({ primary: session(30) }),
      ],
    });
    const bar = 'TG: Codex 30% 5h';

    assertPost(await start(s), expect(fresh(bar, T0, true), succeeded('none')), 'valid');
    const drift = await poll(s, 60 * SECOND);
    assertPost(
      drift.post,
      expect(
        retained(bar, T0, 'codex_probe_parse_failed_after_valid'),
        failed('ratelimits_received', 'succeeded'),
      ),
      'drift',
    );
    const lower = await poll(s, 60 * SECOND);
    assertPost(
      lower.post,
      expect(stale(bar, T0), succeeded('failed'), { doctor: DOCTOR_STALE }),
      'lower-only success',
    );
    assert.equal(lower.post.retention?.reducerRejectedLower, true);
    const equal = await poll(s, 60 * SECOND);
    assertPost(
      equal.post,
      expect(fresh(bar, T0 + 180 * SECOND, true), succeeded('succeeded')),
      'equal reply',
    );
    assert.deepEqual(s.guard.starts, [APP_SERVER, APP_SERVER, APP_SERVER, APP_SERVER]);
    assert.equal(s.guard.children.length, 4);
  });

  test(CDX1209_TEST_TITLES[2] as string, async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const s = startSequence({
      codexStarts: [
        reply({ primary: session(10), secondary: weekly(60) }),
        { kind: 'app-server', behaviour: 'drift' },
        reply({ primary: session(12), secondary: weekly(40) }),
        reply({ primary: session(12) }),
      ],
    });

    assertPost(
      await start(s),
      expect(fresh('TG: Codex 10% 5h', T0, true), succeeded('none')),
      'valid',
    );
    const drift = await poll(s, 60 * SECOND);
    assertPost(
      drift.post,
      expect(
        retained('TG: Codex 10% 5h', T0, 'codex_probe_parse_failed_after_valid'),
        failed('ratelimits_received', 'succeeded'),
      ),
      'drift',
    );
    const mixed = await poll(s, 60 * SECOND);
    assertPost(
      mixed.post,
      expect(stale('TG: Codex 12% 5h', T0), succeeded('failed'), { doctor: DOCTOR_STALE }),
      '5h confirmed, weekly lower',
    );
    assert.equal(mixed.post.card.weekly.usedPct, 60, 'the higher weekly value is kept');
    const omitted = await poll(s, 60 * SECOND);
    assertPost(
      omitted.post,
      expect(fresh('TG: Codex 12% 5h', T0 + 180 * SECOND, true), succeeded('succeeded')),
      'weekly omitted',
    );
    assert.equal(omitted.post.card.weekly.usedPct, undefined, 'the omitted window is dropped');
    assert.equal(omitted.post.retention?.windowUsed, 'session-5h');
    assert.deepEqual(s.guard.starts, [APP_SERVER, APP_SERVER, APP_SERVER, APP_SERVER]);
    assert.equal(s.guard.children.length, 4);
  });

  test(CDX1209_TEST_TITLES[3] as string, async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const s = startSequence({
      codexStarts: [
        reply({ primary: session(60), secondary: weekly(30, (T0 + 30 * SECOND) / SECOND) }),
        { kind: 'app-server', behaviour: 'drift' },
      ],
    });

    assertPost(
      await start(s),
      expect(fresh('TG: Codex 60% 5h', T0, true), succeeded('none')),
      'valid',
    );
    const expiry = (await poll(s, 60 * SECOND)).post;
    assert.equal(expiry.card.freshness, 'stale', 'card state');
    assert.equal(expiry.card.reason, 'native_status_stale', 'card reason');
    assert.equal(expiry.card.session.state, 'stale', '5h gauge');
    assert.equal(expiry.card.weekly.usedPct, undefined, 'the expired weekly value');
    assert.equal(formatCockpitStatusBarText(expiry.cards), 'TG: Codex 60% 5h (last known)');
    assert.ok(tooltipLine(expiry, '  5-hour: 60% used')?.endsWith(' (last known)'));
    assert.equal(expiry.candidate?.producedAtMs, T0, 'original evidence time');
    assert.equal(lastKnownFlag(expiry.candidate), true, 'marked on the candidate');
    assert.equal(expiry.retention?.lastStepRuleId, 'codex_retention_retained_degraded');
    assert.equal(expiry.retention?.freshnessTier, 'retained');
    assert.equal(expiry.retention?.lastAppliedReason, 'codex_probe_parse_failed_after_valid');
    assert.deepEqual(attemptLines(expiry.attempt), [
      '- codex probe last stage: ratelimits_received',
      '- codex probe attempt outcome: failed',
      '- codex probe previous completed result: succeeded',
    ]);
    assert.deepEqual(
      expiry.doctor.map((finding) => `${finding.ruleId} ${finding.severity}`),
      DOCTOR_FAILED,
    );
    assert.deepEqual(s.guard.starts, [APP_SERVER, APP_SERVER]);
    assert.equal(s.guard.children.length, 2);
  });

  test(CDX1209_TEST_TITLES[4] as string, async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const passedReset = (T0 - 10 * 60 * SECOND) / SECOND;
    const s = startSequence({
      codexStarts: [
        reply({ primary: session(40) }),
        reply({ primary: session(70, passedReset) }),
        { kind: 'app-server', behaviour: 'out-of-range-reset' },
      ],
    });
    const bar = 'TG: Codex 40% 5h';
    const heldReset = new Date(SESSION_RESET_S * SECOND).toISOString();

    assertPost(await start(s), expect(fresh(bar, T0, true), succeeded('none')), 'valid');
    const older = (await poll(s, 60 * SECOND)).post;
    assertPost(older, expect(fresh(bar, T0, false), succeeded('succeeded')), 'older-window reply');
    assert.equal(older.candidate?.session?.resetsAt, heldReset, 'the held reset is kept');
    assert.match(tooltipLine(older, '  5-hour: 40% used') ?? '', /, resets /);
    assert.equal(older.retention?.reducerRejectedLower, false);

    const outOfRange = expect(
      retained(bar, T0, 'codex_probe_temporarily_unavailable'),
      failed('parsed', 'succeeded'),
    );
    assertPost((await poll(s, 60 * SECOND)).post, outOfRange, 'out-of-range reset');
    assertPost((await poll(s, 15 * SECOND)).post, outOfRange, 'no-probe after it');
    assert.deepEqual(s.guard.starts, [APP_SERVER, APP_SERVER, APP_SERVER]);
    assert.equal(s.guard.children.length, 3);
  });

  test(CDX1209_TEST_TITLES[5] as string, async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const s = startSequence({
      codexStarts: [
        reply({ primary: session(30) }),
        { kind: 'app-server', behaviour: 'hang-ratelimits' },
      ],
    });
    assertPost(
      await start(s),
      expect(fresh('TG: Codex 30% 5h', T0, true), succeeded('none')),
      'valid',
    );
    const first = s.lifecycle.current();
    assert.ok(first !== undefined);

    interface AtWithdrawal {
      readonly current: CockpitRuntime | undefined;
      readonly outcome: string;
      readonly stage: string;
      readonly lastPost: Post['by'] | undefined;
      readonly reason: CockpitFieldReason | undefined;
    }
    let atWithdrawal: AtWithdrawal | undefined;
    // Withdraw as soon as the second child has started, before any reply from
    // it can be read: the probe is in flight but has not sent its rate-limit request.
    s.hooks.push((call) => {
      if (call.method !== 'childStarted' || call.attempt !== 2) return;
      process.nextTick(() => {
        s.settings.probe = false;
        s.lifecycle.settingsChanged();
        const attempt = s.recorder.snapshot();
        atWithdrawal = {
          current: s.lifecycle.current(),
          outcome: attempt.outcome,
          stage: attempt.stage,
          lastPost: s.posts.at(-1)?.by,
          reason: s.posts.at(-1)?.card.reason,
        };
      });
    });
    s.clock.wallMs += 60 * SECOND;
    s.clock.monoMs += 60 * SECOND;
    const refreshing = first.loop.refresh('poll');
    const withdrawn = await waitFor(() => atWithdrawal !== undefined);
    assert.ok(withdrawn, 'the second probe never started its child');
    assert.deepEqual(atWithdrawal, {
      current: undefined,
      outcome: 'cancelled',
      stage: 'spawned',
      lastPost: 'interim',
      reason: 'codex_probe_disabled',
    });
    await refreshing;

    const child = s.guard.children[1];
    assert.ok(child !== undefined);
    await child.closed;
    const confirmed = await waitFor(() => s.recorder.snapshot().childCleanup === 'confirmed');
    assert.ok(confirmed, 'the cancelled attempt never confirmed its cleanup');
    const rebuilt = await waitFor(() => s.posts.some((post) => post.by === 2));
    assert.ok(rebuilt, 'the replacement runtime never posted');
    const replacement = s.lifecycle.current();
    assert.ok(replacement !== undefined && replacement !== first);
    await replacement.loop.refresh('manual');

    // A child ended before it wrote its first line leaves no log: it received nothing.
    const log = fs.existsSync(child.logPath) ? fs.readFileSync(child.logPath, 'utf8') : '';
    assert.ok(!log.includes(RATE_LIMITS_LINE), 'the rate-limit request was sent');
    assert.ok(
      s.posts.slice(1).every((post) => typeof post.by !== 'number' || post.by === 2),
      'the withdrawn runtime posted after the withdrawal',
    );
    const last = s.posts.at(-1) as Post;
    assert.equal(last.by, 2);
    assert.equal(last.card.reason, 'codex_probe_disabled');
    assert.equal(last.card.session.usedPct, undefined, 'no Codex value is carried');
    assert.equal(formatCockpitStatusBarText(last.cards), 'TG: Codex —');
    assert.equal(last.retention?.hasLastKnownValid, false);
    assert.deepEqual(attemptLines(last.attempt), [
      '- codex probe last stage: spawned',
      '- codex probe attempt outcome: cancelled',
      '- codex probe previous completed result: succeeded',
    ]);
    assert.deepEqual(
      last.doctor.map((finding) => `${finding.ruleId} ${finding.severity}`),
      ['doctor_codex_probe_disabled info'],
    );
    const disabled = last.doctor[0];
    assert.equal(factValue(disabled, 'value published for display'), false);
    assert.equal(factValue(disabled, 'value retained internally'), false);
    assert.equal(factValue(disabled, 'attempt outcome'), 'cancelled');
    assert.equal(factValue(disabled, 'previous completed result'), 'succeeded');
    assert.equal(factValue(disabled, 'child cleanup'), 'confirmed');
    assert.equal(s.recorder.begun(), 2, 'the replacement never probed');
    assert.deepEqual(s.guard.starts, [APP_SERVER, APP_SERVER]);
    assert.equal(s.guard.children.length, 2);
  });

  test(CDX1209_TEST_TITLES[6] as string, async function () {
    this.timeout(PROCESS_TEST_TIMEOUT_MS);
    const s = startSequence({
      codexStarts: [
        reply({ primary: session(30) }),
        reply({ primary: session(30) }),
        reply({ primary: session(30) }),
      ],
    });
    const bar = 'TG: Codex 30% 5h';
    const stuck = expect(stale(bar, 'omitted'), succeeded('none'), { doctor: DOCTOR_STALE });

    assertPost(await start(s), expect(fresh(bar, T0, true), succeeded('none')), 'valid');
    // The wall clock steps back 1 h between two polls 15 s apart.
    assertPost((await poll(s, 15 * SECOND - 3_600 * SECOND, 15 * SECOND)).post, stuck, 'back 1 h');
    const afterStep = s.clock.wallMs + 45 * SECOND;
    assertPost(
      (await poll(s, 45 * SECOND)).post,
      expect(fresh(bar, afterStep, true), succeeded('succeeded')),
      'supporting reply after the step',
    );
    assertPost(
      (await poll(s, 15 * SECOND)).post,
      expect(fresh(bar, afterStep, false), succeeded('succeeded')),
      'no-probe after the step',
    );
    // Linux resume: 10 min of sleep advance the wall clock but not the monotonic one.
    assertPost(
      (await poll(s, 600 * SECOND, 15 * SECOND)).post,
      expect(stale(bar, afterStep), succeeded('succeeded'), { doctor: DOCTOR_STALE }),
      'after the resume',
    );
    const afterResume = s.clock.wallMs + 30 * SECOND;
    assertPost(
      (await poll(s, 30 * SECOND)).post,
      expect(fresh(bar, afterResume, true), succeeded('succeeded')),
      'supporting reply after the resume',
    );
    assertPost(
      (await poll(s, 15 * SECOND)).post,
      expect(fresh(bar, afterResume, false), succeeded('succeeded')),
      'no-probe after the resume',
    );
    assert.equal(s.recorder.begun(), 3);
    assert.deepEqual(s.guard.starts, [APP_SERVER, APP_SERVER, APP_SERVER]);
    assert.equal(s.guard.children.length, 3);
  });
});
