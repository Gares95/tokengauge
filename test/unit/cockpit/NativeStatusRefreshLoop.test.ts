import { readStatuslineSnapshotCandidate } from '../../../src/core/cockpit/readStatuslineSnapshot';
// the live-update loop tests.
//
// These pin the non-negotiable boundaries of the refresh loop:
//   - exact-file-only watching (a directory input is rejected at the factory
//     and degrades to poll-only with a path-free diagnostic);
//   - add/change/unlink all schedule a debounced refresh that coalesces bursts;
//   - every poll tick re-resolves + re-posts even with zero fs events so
// native_status_stale surfaces on a clock (research Pitfall 7);
//   - ALL Codex probes (incl. manual) are gated by probeEnabled, and poll adds
// a ≥60s cadence floor (review HIGH-2);
//   - failures funnel to rule-id-only diagnostics; no fabricated post.
//
// The loop is fully seam-injected: zero vscode import, zero real fs/process.

import * as assert from 'node:assert/strict';
import { createClaudeSnapshotStabilityGate } from '../../../src/cockpit/ClaudeSnapshotStabilityGate';
import { createCockpitStabilizationPass } from '../../../src/cockpit/CockpitStabilizationPass';
import {
  CODEX_FRESH_TTL_MS,
  createCodexProbeRetentionGate,
} from '../../../src/cockpit/CodexProbeRetentionGate';
import {
  buildGaugeCardViewModels,
  type GaugeCardViewModel,
} from '../../../src/cockpit/GaugeCardViewModel';
import { gatherNativeCockpitCandidates } from '../../../src/cockpit/gatherNativeCockpitCandidates';
import {
  type CockpitWatcherLike,
  createNativeStatusRefreshLoop,
  PROBE_MIN_INTERVAL_MS,
  type RefreshTransformContext,
} from '../../../src/cockpit/NativeStatusRefreshLoop';
import type { CockpitFieldReason } from '../../../src/core/cockpit/CockpitState';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import {
  classifyWriterFreshness,
  parseWriterTimestamp,
} from '../../../src/core/cockpit/writerTimestampFreshness';
import { IdHasher } from '../../../src/security/IdHasher';

const EXACT_PATH = '/home/u/.claude/tokengauge-status.json';

function claudeCandidate(over: Partial<SourceCandidate> = {}): SourceCandidate {
  return {
    sourceTier: 'statusline_snapshot',
    producedAtMs: Date.now(),
    scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4' },
    confidence: 'high',
    session: { usedPct: 84 },
    weekly: { usedPct: 40 },
    context: { usedPct: 30 },
    ...over,
  };
}

// A controllable fake watcher capturing handlers and close calls.
class FakeWatcher implements CockpitWatcherLike {
  public readonly handlers = new Map<string, (path: string) => void>();
  public closeCount = 0;
  on(event: string, handler: (path: string) => void): unknown {
    this.handlers.set(event, handler);
    return this;
  }
  close(): void {
    this.closeCount += 1;
  }
  emit(event: string, path = EXACT_PATH): void {
    const h = this.handlers.get(event);
    if (h) h(path);
  }
}

// A manual clock: advance() moves the wall clock; the loop reads it via now().
function fakeClock(startMs = 1_700_000_000_000) {
  let ms = startMs;
  return {
    now: (): Date => new Date(ms),
    advance: (deltaMs: number): void => {
      ms += deltaMs;
    },
    set: (absMs: number): void => {
      ms = absMs;
    },
  };
}

// A controllable interval seam: capture the registered tick + ms, fire on demand.
function fakeTimers() {
  const registered: { fn: () => void; ms: number }[] = [];
  return {
    setIntervalFn: ((fn: () => void, ms: number): { id: number } => {
      registered.push({ fn, ms });
      return { id: registered.length };
    }) as unknown as (fn: () => void, ms: number) => unknown,
    clearIntervalFn: ((): void => {}) as unknown as (handle: unknown) => void,
    registered,
    tick(index = 0): void {
      const r = registered[index];
      if (r) r.fn();
    },
  };
}

function recordingDiagnostics() {
  const records: { ruleId: string; details?: Record<string, unknown> }[] = [];
  return {
    record(entry: {
      readonly ruleId: string;
      readonly status: string;
      readonly severity: 'info' | 'warning' | 'error';
      readonly details?: Readonly<Record<string, unknown>>;
    }): void {
      records.push({
        ruleId: entry.ruleId,
        details: entry.details as Record<string, unknown> | undefined,
      });
    },
    records,
  };
}

function baseOptions(over: Record<string, unknown> = {}) {
  return {
    snapshotPaths: [EXACT_PATH],
    configuredAgents: ['claude-code', 'codex'] as const,
    gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
    pollIntervalSeconds: 10,
    probeEnabled: false,
    ...over,
  };
}

// Drain the loop's serialized refresh chain so assertions see settled state.
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

suite('NativeStatusRefreshLoop — exact-file watcher seam', () => {
  test('Directory input is rejected at the factory: zero watcher, poll-only, no path in diagnostic', async () => {
    const diagnostics = recordingDiagnostics();
    let watcherCreated = false;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        diagnostics,
        statFile: async () => ({ isDirectory: () => true }),
        watcherFactory: (): CockpitWatcherLike => {
          watcherCreated = true;
          return new FakeWatcher();
        },
      }),
    );
    await settle();
    assert.equal(watcherCreated, false, 'a directory path must never reach the watcher');
    const watchFailed = diagnostics.records.find((r) => r.ruleId === 'cockpit-watch-failed');
    assert.ok(watchFailed, 'a cockpit-watch-failed diagnostic must be recorded');
    const serialized = JSON.stringify(watchFailed);
    assert.ok(
      !serialized.includes('/.claude/') && !serialized.includes(EXACT_PATH),
      `diagnostic must not leak the path: ${serialized}`,
    );
    loop.dispose();
  });

  test('Add, change, unlink each schedule a refresh; rapid bursts coalesce to one', async () => {
    let refreshCount = 0;
    const watcher = new FakeWatcher();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => watcher,
        debounceMs: 0,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => {
          refreshCount += 1;
          return [claudeCandidate()];
        },
      }),
    );
    await settle();
    const baseline = refreshCount;
    // A burst of all three event kinds inside the debounce window.
    watcher.emit('add');
    watcher.emit('change');
    watcher.emit('unlink');
    await settle();
    await new Promise((r) => setTimeout(r, 5));
    await settle();
    assert.equal(refreshCount - baseline, 1, 'a burst must coalesce into exactly one refresh');
    loop.dispose();
  });

  test('Watcher factory throw → sanitized diagnostic, poll-only, dispose still safe', async () => {
    const diagnostics = recordingDiagnostics();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        diagnostics,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => {
          throw new Error('boom /secret/path leaked?');
        },
      }),
    );
    await settle();
    const rec = diagnostics.records.find((r) => r.ruleId === 'cockpit-watch-failed');
    assert.ok(rec, 'factory throw records cockpit-watch-failed');
    assert.ok(!JSON.stringify(rec).includes('/secret/path'), 'error message must not leak');
    assert.doesNotThrow(() => loop.dispose());
  });

  test('Dispose closes the watcher and never throws on double-dispose', async () => {
    const watcher = new FakeWatcher();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => watcher,
      }),
    );
    await settle();
    loop.dispose();
    assert.equal(watcher.closeCount, 1, 'dispose must close the watcher');
    assert.doesNotThrow(() => loop.dispose());
  });
});

suite('NativeStatusRefreshLoop — poll, probe cadence, pipeline', () => {
  test('PollIntervalSeconds 3 clamps to 10s; 99 clamps to 15s', async () => {
    const timersLow = fakeTimers();
    const loopLow = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timersLow.setIntervalFn,
        clearIntervalFn: timersLow.clearIntervalFn,
        pollIntervalSeconds: 3,
      }),
    );
    await settle();
    assert.equal(timersLow.registered[0]?.ms, 10_000, '3s clamps to 10s');
    loopLow.dispose();

    const timersHigh = fakeTimers();
    const loopHigh = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timersHigh.setIntervalFn,
        clearIntervalFn: timersHigh.clearIntervalFn,
        pollIntervalSeconds: 99,
      }),
    );
    await settle();
    assert.equal(timersHigh.registered[0]?.ms, 15_000, '99s clamps to 15s');
    loopHigh.dispose();
  });

  test('Poll tick with zero fs events still gathers → builds → posts; stale flips on the clock', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const producedAt = clock.now().getTime();
    const posts: unknown[][] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [
          claudeCandidate({ producedAtMs: producedAt }),
        ],
        post: (vms: unknown[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    posts.length = 0;
    // Advance past the 5-minute limit freshness threshold, then tick with NO
    // fs events at all.
    clock.advance(10 * 60 * 1000);
    timers.tick();
    await settle();
    assert.equal(posts.length, 1, 'a poll tick re-posts even with zero fs events');
    const cards = posts[0] as { agent: string; session: { reason?: string } }[];
    const claude = cards.find((c) => c.agent === 'claude-code');
    assert.ok(claude, 'claude card present');
    assert.equal(
      claude.session.reason,
      'native_status_stale',
      'staleness must surface on the clock',
    );
    loop.dispose();
  });

  test('Review HIGH-2: manual refresh with probeEnabled=false does NOT spawn (no probe)', async () => {
    let probeCalls = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        probeEnabled: false,
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeCalls += 1;
          return [];
        },
      }),
    );
    await settle();
    await loop.refresh('manual');
    await settle();
    assert.equal(probeCalls, 0, 'a disabled probe must never be invoked, even manually');
    loop.dispose();
  });

  test('Hidden Codex posture: no probe and no Codex card when configuredAgents omits Codex', async () => {
    let probeCalls = 0;
    const posts: GaugeCardViewModel[][] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        configuredAgents: ['claude-code'] as const,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        probeEnabled: false,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeCalls += 1;
          return [];
        },
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    await loop.refresh('manual');
    await settle();

    assert.equal(probeCalls, 0, 'hidden Codex must not probe through the cockpit loop');
    assert.ok(posts.length > 0, 'visible provider cards still post');
    assert.ok(
      posts.every((post) => post.every((card) => card.agent !== 'codex')),
      'hidden Codex must not leak a disabled card into rendered VMs',
    );
    loop.dispose();
  });

  test('Manual refresh with probeEnabled=true probes immediately (exempt from cadence)', async () => {
    let probeCalls = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        probeEnabled: true,
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeCalls += 1;
          return [];
        },
      }),
    );
    await settle();
    const before = probeCalls;
    await loop.refresh('manual');
    await settle();
    await loop.refresh('manual');
    await settle();
    assert.equal(probeCalls - before, 2, 'each manual refresh probes (cadence-exempt)');
    loop.dispose();
  });

  test('Poll probes only when enabled AND ≥60s elapsed: two ticks 10s apart → one probe', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    let probeCalls = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        monotonicNowMs: () => clock.now().getTime(),
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: true,
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeCalls += 1;
          return [];
        },
      }),
    );
    await settle();
    // Move past the startup probe's floor so the two counted ticks exercise the
    // 60s cadence in isolation (the startup paint already probed once on enable).
    clock.advance(PROBE_MIN_INTERVAL_MS);
    const before = probeCalls;
    timers.tick();
    await settle();
    clock.advance(10_000);
    timers.tick();
    await settle();
    assert.equal(probeCalls - before, 1, 'two poll ticks 10s apart probe exactly once (60s floor)');
    loop.dispose();
  });

  test('GatherCandidates rejection → cockpit-refresh-failed diagnostic, no fabricated post', async () => {
    const diagnostics = recordingDiagnostics();
    const posts: unknown[][] = [];
    let gatherCalls = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        diagnostics,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => {
          gatherCalls += 1;
          if (gatherCalls === 1) {
            return [claudeCandidate()];
          }
          throw new Error('gather /private/path failed');
        },
        post: (vms: unknown[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    posts.length = 0;
    await loop.refresh('manual');
    await settle();
    const rec = diagnostics.records.find((r) => r.ruleId === 'cockpit-refresh-failed');
    assert.ok(rec, 'gather failure records cockpit-refresh-failed');
    assert.ok(!JSON.stringify(rec).includes('/private/path'), 'failure must not leak paths');
    assert.equal(posts.length, 0, 'a failed gather must not post fabricated data');
    // A subsequent successful refresh still works (the loop keeps running).
    await loop.refresh('manual');
    await settle();
    loop.dispose();
  });

  test('Probe failure still posts a VM set (codex card carries a closed reason)', async () => {
    const posts: unknown[][] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        probeEnabled: true,
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          // A probe that fails contributes no candidate; the codex card resolves
          // to its honest unavailable reason via the builder's empty-state path.
          return [];
        },
        post: (vms: unknown[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    posts.length = 0;
    await loop.refresh('manual');
    await settle();
    assert.equal(posts.length, 1, 'a probe failure still produces a posted VM set');
    const cards = posts[0] as { agent: string; reason?: string }[];
    const codex = cards.find((c) => c.agent === 'codex');
    assert.ok(codex, 'the codex card always appears');
    assert.ok(codex.reason, 'the codex card carries a closed reason');
    loop.dispose();
  });
});

// The gate is wired in extension.ts by wrapping the gatherer's
// result through a per-loop gate instance between gatherCandidates and
// buildViewModels. These tests reproduce that exact wiring with a flapping
// gather seam to prove the posted Claude VM never reverts and shows collision.
suite('NativeStatusRefreshLoop × ClaudeSnapshotStabilityGate', () => {
  function flappingClaude(usedPct: number, workspaceHash: string, capturedAtMs: number) {
    return claudeCandidate({
      // Same reset window across all writes — the limit is conservative within it.
      session: { usedPct, resetsAt: '2026-06-14T12:00:00.000Z' },
      weekly: { usedPct: 40, resetsAt: 'week-1' },
      context: { usedPct: 30 },
      workspaceHash,
      snapshotCapturedAtMs: capturedAtMs,
    });
  }

  // Stability contract (supersedes the earlier "emit current reading" behavior): a
  // flapping snapshot inside ONE reset window must show a STABLE, CONSERVATIVE
  // value (the highest known usedPct), honestly labelled `snapshot_writer_collision`
  // — and must NEVER alternate. A lagging session's later, lower write cannot
  // lower the limit; only a real reset-window change may.
  test('A flapping snapshot file is collision-labelled and stays at the conservative high (no alternation)', async () => {
    const clock = fakeClock(1_000_000);
    const gate = createClaudeSnapshotStabilityGate({ now: clock.now });
    const posts: { agent: string; session: { usedPct?: number }; reason?: string }[][] = [];

    // Two competing writers alternate LOWER values after the window high (88).
    const sequence = [
      flappingClaude(88, 'ws-aaaaaaaaaaaaaaaa', 200),
      flappingClaude(82, 'ws-bbbbbbbbbbbbbbbb', 999),
      flappingClaude(70, 'ws-aaaaaaaaaaaaaaaa', 201),
      flappingClaude(82, 'ws-bbbbbbbbbbbbbbbb', 1000),
    ];
    let idx = 0;

    const timers = fakeTimers();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        now: clock.now,
        // Wrap the raw gather result through the gate — the extension.ts wiring.
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => {
          const raw = [sequence[Math.min(idx, sequence.length - 1)] as SourceCandidate];
          idx += 1;
          return gate.step(raw);
        },
        post: (vms: unknown): void => {
          posts.push(vms as { agent: string; session: { usedPct?: number }; reason?: string }[]);
        },
      }),
    );
    await settle();
    // Drive successive poll ticks, advancing the clock a few seconds each (within
    // the collision window) so the competing writes register as a flap.
    for (let i = 0; i < 3; i += 1) {
      clock.advance(4000);
      timers.tick();
      await settle();
    }

    const claudeCards = posts.map((p) => p.find((c) => c.agent === 'claude-code'));
    // First post accepts 88 (the window high).
    assert.equal(claudeCards[0]?.session.usedPct, 88);
    // Every COMPETING-write post is honestly degraded-labelled (never silent).
    const collisionPosts = claudeCards.filter((c) => c?.reason === 'snapshot_writer_collision');
    assert.ok(collisionPosts.length > 0, 'the collision reason surfaces while sessions compete');
    // The gauge NEVER alternates: the conservative value stays pinned at 88 — a
    // lagging session's lower write can never lower a limit inside its window.
    const distinct = new Set(claudeCards.map((c) => c?.session.usedPct));
    assert.deepEqual(
      distinct,
      new Set([88]),
      `must stay conservative, saw ${[...distinct].join(',')}`,
    );
    loop.dispose();
  });

  test('Default profile posts both cards with zero Codex spawns through the gate', async () => {
    const gate = createClaudeSnapshotStabilityGate({ now: () => new Date() });
    let codexSpawns = 0;
    const posts: { agent: string }[][] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        probeEnabled: false,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> =>
          gate.step([
            claudeCandidate({ workspaceHash: 'ws-aaaaaaaaaaaaaaaa', snapshotCapturedAtMs: 1 }),
          ]),
        // runProbe must never be invoked when probeEnabled is false.
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          codexSpawns += 1;
          return [];
        },
        post: (vms: unknown): void => {
          posts.push(vms as { agent: string }[]);
        },
      }),
    );
    await settle();
    assert.equal(codexSpawns, 0, 'zero Codex spawns on the default profile');
    const cards = posts[0];
    assert.ok(cards, 'a VM set is posted');
    assert.ok(
      cards.some((c) => c.agent === 'claude-code') && cards.some((c) => c.agent === 'codex'),
      'both cards always present',
    );
    loop.dispose();
  });
});

suite('NativeStatusRefreshLoop — anti-wedge', () => {
  test('A throwing gather on one tick never poisons the chain — the next tick still refreshes', async () => {
    const diagnostics = recordingDiagnostics();
    const timers = fakeTimers();
    const posts: unknown[] = [];
    let tick = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        diagnostics,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => {
          tick += 1;
          // The 2nd gather throws; the chain must survive and keep refreshing.
          if (tick === 2) throw new Error('boom /secret leaked?');
          return [claudeCandidate()];
        },
        post: (vms: unknown): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    const baseline = posts.length;
    // Tick 2 throws inside gather → recorded as a path-free diagnostic, no post.
    timers.tick();
    await settle();
    assert.equal(posts.length, baseline, 'a failed gather posts nothing');
    const failed = diagnostics.records.find((r) => r.ruleId === 'cockpit-refresh-failed');
    assert.ok(failed, 'a path-free refresh-failed diagnostic is recorded');
    assert.ok(!JSON.stringify(failed).includes('/secret'), 'error text must never leak');
    // Tick 3 must STILL refresh — the chain was not poisoned.
    timers.tick();
    await settle();
    assert.ok(posts.length > baseline, 'the loop keeps refreshing after an error tick');
    loop.dispose();
  });

  test('A throwing post on one tick never poisons the chain — a later tick still posts', async () => {
    const timers = fakeTimers();
    let posts = 0;
    let postTick = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        post: (): void => {
          postTick += 1;
          if (postTick === 2) throw new Error('post boom');
          posts += 1;
        },
      }),
    );
    await settle();
    const baseline = posts;
    timers.tick(); // post #2 throws — must not poison the chain.
    await settle();
    timers.tick(); // post #3 must still happen.
    await settle();
    assert.ok(posts > baseline, 'a later tick still posts after a throwing post');
    loop.dispose();
  });

  test('DiagnosticsSnapshot exposes only rule-id-level fields (no raw paths/ids/messages)', async () => {
    const timers = fakeTimers();
    const clock = fakeClock(1_700_000_000_000);
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
      }),
    );
    await settle();
    const snap = loop.diagnosticsSnapshot();
    // Closed set of rule-id-level fields only.
    const allowedKeys = new Set([
      'lastRefreshAtMs',
      'lastPostAtMs',
      'lastRefreshTrigger',
      'lastRefreshRuleId',
      'pollActive',
      'watchActive',
      'probeEnabled',
      // The spawn-count seam — a boolean, never a count.
      'manualRefreshForcedProbe',
    ]);
    for (const key of Object.keys(snap)) {
      assert.ok(allowedKeys.has(key), `unexpected diagnostics key: ${key}`);
    }
    // No value in the snapshot may be a string that looks like a path or leaks
    // raw data — only enum rule ids / triggers, booleans, and numbers.
    const serialized = JSON.stringify(snap);
    assert.ok(!serialized.includes('/'), 'no path-like value in diagnostics');
    assert.ok(!serialized.includes('.claude'), 'no raw home-dir fragment');
    // A successful refresh stamps a rule id + timestamps.
    assert.equal(snap.lastRefreshRuleId, 'cockpit-refresh-ok');
    assert.equal(typeof snap.lastRefreshAtMs, 'number');
    assert.equal(snap.pollActive, true);
    loop.dispose();
  });
});

// The manual-refresh-forced-probe spawn-count seam. A
// manual Refresh forces an app-server probe ONLY when the probe is enabled (zero-
// spawn posture intact when disabled). The boolean reflects the LAST manual refresh
// and is untouched by poll/watch ticks, so diagnostics can confirm a Refresh truly
// re-probed Codex vs reused a retained sample — WITHOUT scraping anything.
suite('NativeStatusRefreshLoop — manual-refresh-forced-probe seam', () => {
  test('Manual refresh with probe ENABLED forces a probe → flag true (spawn observed)', async () => {
    const clock = fakeClock(1_700_000_000_000);
    const timers = fakeTimers();
    let spawns = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: true,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          spawns += 1;
          return [];
        },
      }),
    );
    await settle();
    assert.equal(
      loop.diagnosticsSnapshot().manualRefreshForcedProbe,
      false,
      'no manual refresh yet → false',
    );
    await loop.refresh('manual');
    await settle();
    assert.ok(spawns >= 1, 'the manual refresh forced an actual probe spawn');
    assert.equal(
      loop.diagnosticsSnapshot().manualRefreshForcedProbe,
      true,
      'spawn-count seam reflects the forced probe',
    );
    loop.dispose();
  });

  test('Manual refresh with probe DISABLED forces NO probe → flag false, zero spawn', async () => {
    const clock = fakeClock(1_700_000_000_000);
    const timers = fakeTimers();
    let spawns = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: false,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          spawns += 1;
          return [];
        },
      }),
    );
    await settle();
    await loop.refresh('manual');
    await settle();
    assert.equal(spawns, 0, 'zero-spawn posture: disabled manual refresh never probes');
    assert.equal(
      loop.diagnosticsSnapshot().manualRefreshForcedProbe,
      false,
      'disabled manual refresh does not force a probe',
    );
    loop.dispose();
  });

  test('A poll tick does NOT overwrite the last manual-refresh-forced-probe flag', async () => {
    const clock = fakeClock(1_700_000_000_000);
    const timers = fakeTimers();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: true,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        runProbe: async (): Promise<readonly SourceCandidate[]> => [],
      }),
    );
    await settle();
    await loop.refresh('manual');
    await settle();
    assert.equal(loop.diagnosticsSnapshot().manualRefreshForcedProbe, true);
    // A poll tick (probe not yet due) must leave the manual flag as-is.
    clock.advance(5_000);
    timers.tick();
    await settle();
    assert.equal(
      loop.diagnosticsSnapshot().manualRefreshForcedProbe,
      true,
      'poll ticks never overwrite the last manual-refresh decision',
    );
    loop.dispose();
  });
});

// The per-tick post-merge transform seam. It runs on
// EVERY refresh tick (poll/watch/manual) AFTER the probe merge and BEFORE
// buildViewModels — so a stateful transform (the Codex retention gate) can keep a
// card stable across the intervening no-probe poll ticks that carry no codex
// candidate. The transform is total: a throw degrades to the untransformed merged
// set and records cockpit-refresh-failed; it never wedges the loop and never spawns.
suite('NativeStatusRefreshLoop — per-tick transformCandidates seam', () => {
  function codexBlocker(): SourceCandidate {
    return {
      sourceTier: 'unknown',
      producedAtMs: Date.now(),
      scope: { provider: 'openai', agent: 'codex' },
      unavailableReason: 'codex_native_status_unavailable',
    };
  }

  test('The transform is invoked on EVERY tick (including no-probe poll ticks) and its output reaches buildViewModels', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const seenByBuilder: number[] = [];
    let transformCalls = 0;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        // The gatherer never yields a codex candidate (mirrors probe-enabled gather).
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        // A stateful transform that INJECTS a codex candidate every tick — the loop
        // must call it on every tick so the codex card is present on no-probe ticks.
        transformCandidates: (merged: readonly SourceCandidate[]): readonly SourceCandidate[] => {
          transformCalls += 1;
          return [...merged, codexBlocker()];
        },
        buildViewModels: ((opts: { candidates: readonly SourceCandidate[] }) => {
          const codexCount = opts.candidates.filter((c) => c.scope.agent === 'codex').length;
          seenByBuilder.push(codexCount);
          return [];
        }) as unknown as typeof import('../../../src/cockpit/GaugeCardViewModel').buildGaugeCardViewModels,
      }),
    );
    await settle();
    const baselineCalls = transformCalls;
    // Two no-probe poll ticks — the transform must run on each and its injected
    // codex candidate must reach the builder every time.
    timers.tick();
    await settle();
    clock.advance(10_000);
    timers.tick();
    await settle();
    assert.ok(transformCalls - baselineCalls >= 2, 'transform runs on every tick');
    // Every build call saw exactly one codex candidate (the injected one).
    assert.ok(
      seenByBuilder.every((count) => count === 1),
      `builder must always see the injected codex candidate, saw ${seenByBuilder.join(',')}`,
    );
    loop.dispose();
  });

  test('Manual probe refresh passes reset context; poll ticks do not', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const contexts: RefreshTransformContext[] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: true,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        runProbe: async (): Promise<readonly SourceCandidate[]> => [],
        transformCandidates: (
          merged: readonly SourceCandidate[],
          context: RefreshTransformContext,
        ): readonly SourceCandidate[] => {
          contexts.push(context);
          return merged;
        },
      }),
    );
    await settle();
    contexts.length = 0;

    await loop.refresh('manual');
    await settle();
    assert.deepEqual(contexts.at(-1), {
      trigger: 'manual',
      probeAttempted: true,
      manualProbeRefresh: true,
      evaluatedAtMs: 1_700_000_000_000,
    });

    contexts.length = 0;
    clock.advance(5_000);
    timers.tick();
    await settle();
    assert.deepEqual(contexts.at(-1), {
      trigger: 'poll',
      probeAttempted: false,
      manualProbeRefresh: false,
      evaluatedAtMs: 1_700_000_005_000,
    });
    loop.dispose();
  });

  test('A throwing transform degrades to the untransformed merged set and the loop keeps running', async () => {
    const diagnostics = recordingDiagnostics();
    const timers = fakeTimers();
    const seenByBuilder: number[] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        diagnostics,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        transformCandidates: (): readonly SourceCandidate[] => {
          throw new Error('transform boom /secret/path');
        },
        buildViewModels: ((opts: { candidates: readonly SourceCandidate[] }) => {
          seenByBuilder.push(opts.candidates.length);
          return [];
        }) as unknown as typeof import('../../../src/cockpit/GaugeCardViewModel').buildGaugeCardViewModels,
      }),
    );
    await settle();
    const baseline = seenByBuilder.length;
    timers.tick();
    await settle();
    // The build still ran with the untransformed merged set (one claude candidate).
    assert.ok(seenByBuilder.length > baseline, 'a throwing transform still posts (degraded)');
    assert.equal(
      seenByBuilder[seenByBuilder.length - 1],
      1,
      'the builder sees the untransformed merged set',
    );
    const rec = diagnostics.records.find((r) => r.ruleId === 'cockpit-refresh-failed');
    assert.ok(rec, 'a throwing transform records cockpit-refresh-failed');
    assert.ok(!JSON.stringify(rec).includes('/secret/path'), 'no raw path may leak');
    // The loop keeps running.
    timers.tick();
    await settle();
    assert.ok(
      seenByBuilder.length > baseline + 1,
      'the loop keeps refreshing after a transform throw',
    );
    loop.dispose();
  });

  test('The transform must NOT trigger a probe/spawn (zero spawn even with probeEnabled=false)', async () => {
    let probeCalls = 0;
    const timers = fakeTimers();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: false,
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeCalls += 1;
          return [];
        },
        transformCandidates: (merged: readonly SourceCandidate[]): readonly SourceCandidate[] => [
          ...merged,
          codexBlocker(),
        ],
      }),
    );
    await settle();
    timers.tick();
    await settle();
    assert.equal(probeCalls, 0, 'the per-tick transform must never invoke runProbe/spawn');
    loop.dispose();
  });
});

// The loop × CodexProbeRetentionGate cadence path.
// These drive the REAL loop with the REAL builder and the REAL gate wired through
// transformCandidates — exactly the extension.ts wiring — to prove the Codex card
// stays stable (native → retained-degraded → recovered) across the probe + no-probe
// poll cadence, and NEVER shows no_source ("No data source configured") once valid
// or while the probe is enabled.
suite('NativeStatusRefreshLoop × CodexProbeRetentionGate cadence', () => {
  function validCodex(
    over: { sessionPct?: number | null; weeklyPct?: number | null } = {},
  ): SourceCandidate {
    const sessionPct = over.sessionPct === undefined ? 1 : over.sessionPct;
    const weeklyPct = over.weeklyPct === undefined ? 5 : over.weeklyPct;
    return {
      sourceTier: 'codex_status_snapshot',
      producedAtMs: Date.now(),
      scope: { provider: 'openai', agent: 'codex' },
      confidence: 'medium',
      ...(sessionPct !== null
        ? { session: { usedPct: sessionPct, leftPct: 100 - sessionPct } }
        : {}),
      ...(weeklyPct !== null ? { weekly: { usedPct: weeklyPct, leftPct: 100 - weeklyPct } } : {}),
      agentVersion: 'codex/0.137.0',
    };
  }

  // Build a loop whose runProbe yields the supplied probe outcomes (one per probe
  // tick), wired through the real gate + real builder. The gatherer yields ONLY a
  // claude candidate (mirrors probe-enabled gather: no codex candidate from gather).
  function buildLoop(opts: {
    probeOutcomes: (readonly SourceCandidate[])[];
    posts: GaugeCardViewModel[][];
    clock: ReturnType<typeof fakeClock>;
    timers: ReturnType<typeof fakeTimers>;
    probeEnabled?: boolean;
    onProbe?: () => void;
    monotonicNowMs?: () => number;
  }) {
    const gate = createCodexProbeRetentionGate({
      probeEnabled: opts.probeEnabled ?? true,
      now: opts.clock.now,
    });
    let probeIdx = 0;
    return createNativeStatusRefreshLoop(
      baseOptions({
        now: opts.clock.now,
        monotonicNowMs: opts.monotonicNowMs,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: opts.timers.setIntervalFn,
        clearIntervalFn: opts.timers.clearIntervalFn,
        probeEnabled: opts.probeEnabled ?? true,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          opts.onProbe?.();
          const out = opts.probeOutcomes[Math.min(probeIdx, opts.probeOutcomes.length - 1)] ?? [];
          probeIdx += 1;
          // A probe's evidence time is its own wall time, as in production.
          return out.map((c) => ({ ...c, producedAtMs: opts.clock.now().getTime() }));
        },
        transformCandidates: (
          merged: readonly SourceCandidate[],
          context: RefreshTransformContext,
        ): readonly SourceCandidate[] =>
          gate.step(merged, { resetRetainedProbeState: context.manualProbeRefresh }),
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          opts.posts.push(vms);
        },
      }),
    );
  }

  function codexCard(post: GaugeCardViewModel[] | undefined): GaugeCardViewModel | undefined {
    return post?.find((c) => c.agent === 'codex');
  }

  // A codex probe-failure blocker (the gated probe yields this on a probe failure).
  function codexBlocker(reason: CockpitFieldReason): SourceCandidate {
    return {
      sourceTier: 'unknown',
      producedAtMs: Date.now(),
      scope: { provider: 'openai', agent: 'codex' },
      unavailableReason: reason,
    };
  }

  test('Probe enabled at activation forces an immediate probe even before the cadence floor', async () => {
    const clock = fakeClock(0);
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    let probeAttempts = 0;
    const loop = buildLoop({
      clock,
      timers,
      posts,
      probeOutcomes: [[validCodex({ sessionPct: 12, weeklyPct: 21 })]],
      onProbe: () => {
        probeAttempts += 1;
      },
    });

    await settle();

    assert.equal(probeAttempts, 1, 'enabled activation must probe immediately');
    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, 12);
    assert.equal(codex?.weekly.usedPct, 21);
    assert.equal(codex?.freshness, 'fresh');
    loop.dispose();
  });

  test('Weekly-only probe at activation is fresh and does not retain a fabricated 5h value', async () => {
    const clock = fakeClock(0);
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const loop = buildLoop({
      clock,
      timers,
      posts,
      probeOutcomes: [[validCodex({ sessionPct: null, weeklyPct: 7 })]],
    });

    await settle();

    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, undefined);
    assert.equal(codex?.weekly.usedPct, 7);
    assert.equal(codex?.freshness, 'fresh');
    assert.equal(codex?.reason, undefined);
    loop.dispose();
  });

  test('A later weekly-only valid probe clears the prior retained 5h value', async () => {
    const clock = fakeClock(0);
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const loop = buildLoop({
      clock,
      monotonicNowMs: () => clock.now().getTime(),
      timers,
      posts,
      probeOutcomes: [
        [validCodex({ sessionPct: 12, weeklyPct: 21 })],
        [validCodex({ sessionPct: null, weeklyPct: 23 })],
      ],
    });
    await settle();
    assert.equal(codexCard(posts.at(-1))?.session.usedPct, 12);

    posts.length = 0;
    clock.advance(PROBE_MIN_INTERVAL_MS);
    timers.tick();
    await settle();

    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, undefined, 'old 5h value cleared');
    assert.equal(codex?.weekly.usedPct, 23);
    assert.equal(codex?.freshness, 'fresh');
    loop.dispose();
  });

  test('A later dual-window probe restores the normal two-window Codex state', async () => {
    const clock = fakeClock(0);
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const loop = buildLoop({
      clock,
      monotonicNowMs: () => clock.now().getTime(),
      timers,
      posts,
      probeOutcomes: [
        [validCodex({ sessionPct: null, weeklyPct: 7 })],
        [validCodex({ sessionPct: 9, weeklyPct: 11 })],
      ],
    });
    await settle();
    assert.equal(codexCard(posts.at(-1))?.session.usedPct, undefined);

    posts.length = 0;
    clock.advance(PROBE_MIN_INTERVAL_MS);
    timers.tick();
    await settle();

    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, 9);
    assert.equal(codex?.weekly.usedPct, 11);
    assert.equal(codex?.freshness, 'fresh');
    loop.dispose();
  });

  test('Probe disabled at activation spawns zero probes and shows Probe off', async () => {
    const clock = fakeClock(0);
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    let probeAttempts = 0;
    const gate = createCodexProbeRetentionGate({ probeEnabled: false, now: clock.now });
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: false,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [
          claudeCandidate(),
          codexBlocker('codex_probe_disabled'),
        ],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeAttempts += 1;
          return [validCodex({ sessionPct: 99, weeklyPct: 99 })];
        },
        transformCandidates: (
          merged: readonly SourceCandidate[],
          context: RefreshTransformContext,
        ): readonly SourceCandidate[] =>
          gate.step(merged, { resetRetainedProbeState: context.manualProbeRefresh }),
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );

    await settle();

    assert.equal(probeAttempts, 0, 'disabled activation must never spawn codex');
    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.reason, 'codex_probe_disabled');
    assert.equal(codex?.session.usedPct, undefined, 'disabled state must not show an old value');
    loop.dispose();
  });

  test('Reactivation starts a new Codex retention state, so a stale 99% cannot hold a fresh lower probe', async () => {
    const clock = fakeClock(0);
    const timersA = fakeTimers();
    const postsA: GaugeCardViewModel[][] = [];
    const staleLoop = buildLoop({
      clock,
      timers: timersA,
      posts: postsA,
      probeOutcomes: [[validCodex({ sessionPct: 99, weeklyPct: 99 })]],
    });
    await settle();
    assert.equal(codexCard(postsA.at(-1))?.session.usedPct, 99);
    staleLoop.dispose();

    const timersB = fakeTimers();
    const postsB: GaugeCardViewModel[][] = [];
    let freshProbeAttempts = 0;
    const freshLoop = buildLoop({
      clock,
      timers: timersB,
      posts: postsB,
      probeOutcomes: [[validCodex({ sessionPct: 14, weeklyPct: 22 })]],
      onProbe: () => {
        freshProbeAttempts += 1;
      },
    });
    await settle();

    assert.equal(freshProbeAttempts, 1, 'reactivation must perform a fresh probe');
    const codex = codexCard(postsB.at(-1));
    assert.equal(codex?.session.usedPct, 14);
    assert.equal(codex?.weekly.usedPct, 22);
    assert.equal(codex?.freshness, 'fresh');
    freshLoop.dispose();
  });

  // (a)+(b) Retention (supersedes the earlier always-degrade behavior on no-probe
  // ticks): a valid probe tick, then the intervening no-probe poll ticks WITHIN the
  // freshness TTL keep the card FRESH and visually STABLE (no fresh↔degraded
  // flicker, no reason/context/footer change, NEVER no_source), then a later valid
  // probe tick recovers it to fresh native values.
  test('(a/b) valid probe → within-TTL no-probe poll ticks STAY FRESH (no flicker) → later valid recovers', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const loop = buildLoop({
      clock,
      monotonicNowMs: () => clock.now().getTime(),
      timers,
      posts,
      // The startup poll itself probes (lastProbeAt=0 < now−60s), so outcome #0 is
      // consumed there; the first explicit probe tick below consumes #1 (same 1%
      // value), and the later recovery tick consumes #2 (a fresh 3%). Three probe
      // ticks occur in this scenario; supply all three so indices line up.
      probeOutcomes: [
        [validCodex({ sessionPct: 1, weeklyPct: 5 })],
        [validCodex({ sessionPct: 1, weeklyPct: 5 })],
        [validCodex({ sessionPct: 3, weeklyPct: 8 })],
      ],
    });
    await settle();
    posts.length = 0;

    // First probe tick (≥60s after startup) → fresh 1%/5%.
    clock.advance(PROBE_MIN_INTERVAL_MS);
    timers.tick();
    await settle();
    const firstCodex = codexCard(posts.at(-1));
    assert.ok(firstCodex, 'codex card present');
    assert.equal(firstCodex?.session.usedPct, 1, 'fresh native value 1%');
    assert.notEqual(firstCodex?.reason, 'no_source');
    assert.equal(firstCodex?.freshness, 'fresh', 'fresh after the valid probe');

    // Several intervening no-probe poll ticks (10s apart, < 60s floor, all within
    // the freshness TTL). The card must STAY FRESH and unchanged — no flicker.
    for (let i = 0; i < 3; i += 1) {
      posts.length = 0;
      clock.advance(10_000);
      timers.tick();
      await settle();
      const codex = codexCard(posts.at(-1));
      assert.ok(codex, 'codex card stays present on a no-probe tick');
      assert.equal(codex?.session.usedPct, 1, 'value retained at 1% across no-probe ticks');
      assert.notEqual(codex?.reason, 'no_source', 'never collapses to no_source');
      assert.notEqual(codex?.reason, 'no_candidate', 'never collapses to no_candidate');
      assert.equal(
        codex?.reason,
        undefined,
        'WITHIN TTL no degraded reason surfaces — no fresh↔degraded flicker',
      );
      assert.equal(codex?.freshness, 'fresh', 'card stays FRESH across no-probe ticks');
    }

    // A later valid probe tick recovers to the fresh native value.
    posts.length = 0;
    clock.advance(PROBE_MIN_INTERVAL_MS);
    timers.tick();
    await settle();
    const recovered = codexCard(posts.at(-1));
    assert.equal(recovered?.session.usedPct, 3, 'recovers to fresh 3%');
    assert.equal(recovered?.reason, undefined, 'no degraded reason after recovery');
    loop.dispose();
  });

  // (a-stale) A probe outage that exceeds the freshness TTL → the card
  // goes stale/degraded (codex_probe_stale) with the value RETAINED — NOT no_source.
  test('(a-stale) a no-probe outage beyond the TTL marks the card stale/degraded (value kept, not no_source)', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const loop = buildLoop({
      clock,
      monotonicNowMs: () => clock.now().getTime(),
      timers,
      posts,
      // The startup probe yields the valid value; every later probe tick yields
      // nothing (a stuck probe), so the only refreshes are no-probe poll ticks.
      probeOutcomes: [[validCodex({ sessionPct: 4, weeklyPct: 9 })], []],
    });
    await settle();
    posts.length = 0;

    // A no-probe poll tick well beyond the TTL — the held value is overdue.
    clock.advance(CODEX_FRESH_TTL_MS + 10_000);
    timers.tick();
    await settle();
    const codex = codexCard(posts.at(-1));
    assert.ok(codex, 'codex card stays present');
    assert.equal(codex?.session.usedPct, 4, 'value still retained when stale');
    assert.notEqual(codex?.reason, 'no_source', 'beyond TTL it is stale, NOT no_source');
    assert.equal(codex?.reason, 'codex_probe_stale', 'stale/degraded reason surfaces');
    loop.dispose();
  });

  // (c-fail) An explicit probe FAILURE after a valid result retains
  // degraded IMMEDIATELY (not TTL-gated) with the failure reason — distinct from a
  // mere no-probe tick within the TTL.
  test('(c-fail) a probe FAILURE after valid retains degraded immediately (not TTL-gated)', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const codexFailure: SourceCandidate = {
      sourceTier: 'unknown',
      producedAtMs: clock.now().getTime(),
      scope: { provider: 'openai', agent: 'codex' },
      unavailableReason: 'codex_probe_failed',
    };
    const loop = buildLoop({
      clock,
      monotonicNowMs: () => clock.now().getTime(),
      timers,
      posts,
      // startup probe → valid; the next probe tick yields a failure blocker.
      probeOutcomes: [[validCodex({ sessionPct: 2, weeklyPct: 6 })], [codexFailure]],
    });
    await settle();
    posts.length = 0;

    // A probe tick (≥60s) just after the valid result — well within the TTL — that
    // returns a failure blocker. It must degrade immediately, not stay fresh.
    clock.advance(PROBE_MIN_INTERVAL_MS);
    timers.tick();
    await settle();
    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, 2, 'value retained');
    assert.equal(
      codex?.reason,
      'codex_probe_temporarily_unavailable',
      'an actual failure degrades immediately (not TTL-gated)',
    );
    loop.dispose();
  });

  // The status-bar VM and the cockpit VM derive from the SAME
  // posted view-model set each tick — they can never disagree fresh vs degraded.
  test('(f) status-bar VM == cockpit VM each tick (no fresh/degraded disagreement)', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const cockpitPosts: GaugeCardViewModel[][] = [];
    const statusBarPosts: GaugeCardViewModel[][] = [];
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    let probeIdx = 0;
    const probeOutcomes: (readonly SourceCandidate[])[] = [
      [validCodex({ sessionPct: 1, weeklyPct: 5 })],
    ];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        monotonicNowMs: () => clock.now().getTime(),
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: true,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [claudeCandidate()],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          const out = probeOutcomes[Math.min(probeIdx, probeOutcomes.length - 1)] ?? [];
          probeIdx += 1;
          return out.map((c) => ({ ...c, producedAtMs: clock.now().getTime() }));
        },
        transformCandidates: (
          merged: readonly SourceCandidate[],
          context: RefreshTransformContext,
        ): readonly SourceCandidate[] =>
          gate.step(merged, { resetRetainedProbeState: context.manualProbeRefresh }),
        buildViewModels: buildGaugeCardViewModels,
        // The real extension posts the SAME vm set to both surfaces; mirror that.
        post: (vms: GaugeCardViewModel[]): void => {
          cockpitPosts.push(vms);
          statusBarPosts.push(vms);
        },
      }),
    );
    await settle();

    // A probe tick then several within-TTL no-probe poll ticks — the two surfaces
    // must see byte-identical freshness/reason on every tick.
    clock.advance(PROBE_MIN_INTERVAL_MS);
    timers.tick();
    await settle();
    for (let i = 0; i < 3; i += 1) {
      clock.advance(10_000);
      timers.tick();
      await settle();
    }
    assert.equal(cockpitPosts.length, statusBarPosts.length, 'same number of posts');
    for (let i = 0; i < cockpitPosts.length; i += 1) {
      const c = codexCard(cockpitPosts[i]);
      const s = codexCard(statusBarPosts[i]);
      assert.equal(c?.freshness, s?.freshness, `freshness agrees on tick ${i}`);
      assert.equal(c?.reason, s?.reason, `reason agrees on tick ${i}`);
    }
    loop.dispose();
  });

  // (c) enabled but never a valid probe → the no-probe poll ticks show a
  //     probe-pending/exact-unavailable reason, NEVER no_source.
  test('(c) enabled-never-valid: no-probe ticks show codex_probe_pending, never no_source', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const loop = buildLoop({
      clock,
      timers,
      posts,
      probeOutcomes: [[]], // every probe tick yields nothing (never valid)
    });
    await settle();

    // The startup paint + several no-probe poll ticks must never show no_source.
    for (let i = 0; i < 3; i += 1) {
      posts.length = 0;
      clock.advance(10_000);
      timers.tick();
      await settle();
      const codex = codexCard(posts.at(-1));
      assert.ok(codex, 'codex card present (never absent) while enabled');
      assert.notEqual(codex?.reason, 'no_source', 'enabled-never-valid never shows no_source');
      assert.equal(codex?.reason, 'codex_probe_pending', 'honest pending reason instead');
    }
    loop.dispose();
  });

  // (d) disabled → the gatherer's codex_probe_disabled card stands every tick and
  //     runProbe is NEVER invoked (zero spawn).
  test('(d) disabled: codex_probe_disabled every tick, ZERO probe invocation', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    let probeInvocations = 0;
    // When disabled the gatherer emits the codex_probe_disabled blocker; emulate it.
    const gate = createCodexProbeRetentionGate({ probeEnabled: false });
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: false,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [
          claudeCandidate(),
          {
            sourceTier: 'unknown',
            producedAtMs: Date.now(),
            scope: { provider: 'openai', agent: 'codex' },
            unavailableReason: 'codex_probe_disabled',
          },
        ],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeInvocations += 1;
          return [];
        },
        transformCandidates: (
          merged: readonly SourceCandidate[],
          context: RefreshTransformContext,
        ): readonly SourceCandidate[] =>
          gate.step(merged, { resetRetainedProbeState: context.manualProbeRefresh }),
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    for (let i = 0; i < 3; i += 1) {
      posts.length = 0;
      clock.advance(10_000);
      timers.tick();
      await settle();
      const codex = codexCard(posts.at(-1));
      assert.equal(codex?.reason, 'codex_probe_disabled', 'disabled card stands every tick');
    }
    assert.equal(probeInvocations, 0, 'ZERO probe invocations while disabled');
    loop.dispose();
  });

  // (e) a manual Refresh and a background poll converge to the same stable card —
  //     no path divergence between the two refresh entry points.
  test('(e) manual refresh and background poll converge to the same stable card', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const loop = buildLoop({
      clock,
      timers,
      posts,
      probeOutcomes: [[validCodex({ sessionPct: 2, weeklyPct: 6 })]],
    });
    await settle();

    // A manual refresh probes immediately (cadence-exempt) → fresh value.
    posts.length = 0;
    await loop.refresh('manual');
    await settle();
    const manualCodex = codexCard(posts.at(-1));
    assert.equal(manualCodex?.session.usedPct, 2, 'manual refresh shows the native value');

    // A background poll tick within the 60s floor (no probe) retains the same value.
    // Within the freshness TTL the retained value stays FRESH (no
    // flicker), never no_source.
    posts.length = 0;
    clock.advance(10_000);
    timers.tick();
    await settle();
    const pollCodex = codexCard(posts.at(-1));
    assert.equal(pollCodex?.session.usedPct, 2, 'background poll retains the same value');
    assert.notEqual(pollCodex?.reason, 'no_source', 'never no_source');
    assert.equal(
      pollCodex?.reason,
      undefined,
      'within TTL the retained value is fresh — no degraded reason',
    );
    loop.dispose();
  });

  // Manual Refresh FORCES a real probe attempt
  // (spawn-count seam), not a silent repaint of retained values. On success the card
  // reads the fresh/current native value; on failure it retains the last-known value
  // with a PRECISE reason (never bare fresh, never no_source); disabled → zero spawn.
  test('(mr) manual refresh forces a real probe attempt (spawn-count seam) when enabled', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    let probeAttempts = 0;
    const loop = buildLoop({
      clock,
      timers,
      posts,
      probeOutcomes: [[validCodex({ sessionPct: 88, weeklyPct: 40 })]],
      onProbe: () => {
        probeAttempts += 1;
      },
    });
    await settle();
    const before = probeAttempts;
    posts.length = 0;
    // A manual refresh must invoke runProbe (a real probe attempt), not just repaint.
    await loop.refresh('manual');
    await settle();
    assert.equal(probeAttempts - before, 1, 'manual refresh forces exactly one real probe attempt');
    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, 88, 'a successful manual probe shows the fresh value');
    assert.equal(codex?.freshness, 'fresh', 'a successful manual probe reads fresh/current');
    loop.dispose();
  });

  test('(mr-reset) manual refresh accepts a lower same-window Codex sample as current', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    let probeAttempts = 0;
    const resetAt = '2026-06-16T05:00:00.000Z';
    const loop = buildLoop({
      clock,
      timers,
      posts,
      probeOutcomes: [
        [validCodex({ sessionPct: 93, weeklyPct: 60 })],
        [
          {
            ...validCodex({ sessionPct: 77, weeklyPct: 45 }),
            session: { usedPct: 77, leftPct: 23, resetsAt: resetAt },
            weekly: { usedPct: 45, leftPct: 55, resetsAt: resetAt },
          },
        ],
      ],
      onProbe: () => {
        probeAttempts += 1;
      },
    });
    await settle();
    assert.equal(codexCard(posts.at(-1))?.session.usedPct, 93);
    const before = probeAttempts;

    posts.length = 0;
    await loop.refresh('manual');
    await settle();

    assert.equal(probeAttempts - before, 1, 'manual refresh performs one fresh probe');
    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, 77, 'manual refresh shows the current lower 5h value');
    assert.equal(codex?.weekly.usedPct, 45, 'manual refresh shows the current lower weekly value');
    assert.equal(codex?.freshness, 'fresh');
    loop.dispose();
  });

  test('(mr-fail) manual refresh probe FAILURE shows the blocker without a stale retained value', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    let probeAttempts = 0;
    const loop = buildLoop({
      clock,
      timers,
      posts,
      // First probe (startup) succeeds; the manual-refresh probe yields a failure
      // blocker after the manual reset → the stale prior value is not retained.
      probeOutcomes: [
        [validCodex({ sessionPct: 91, weeklyPct: 50 })],
        [codexBlocker('codex_probe_failed')],
      ],
      onProbe: () => {
        probeAttempts += 1;
      },
    });
    await settle();
    const before = probeAttempts;
    posts.length = 0;
    await loop.refresh('manual');
    await settle();
    assert.equal(probeAttempts - before, 1, 'manual refresh still forces a real probe attempt');
    const codex = codexCard(posts.at(-1));
    assert.equal(codex?.session.usedPct, undefined, 'manual failure does not show stale usage');
    assert.notEqual(codex?.reason, 'no_source', 'a failure is never no_source');
    assert.equal(codex?.reason, 'codex_probe_failed', 'the precise manual-probe failure stands');
    assert.notEqual(codex?.freshness, 'fresh', 'a failed manual probe is degraded, not bare fresh');
    loop.dispose();
  });

  test('(mr-disabled) manual refresh while disabled spawns ZERO probes and shows codex_probe_disabled', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    let probeAttempts = 0;
    const gate = createCodexProbeRetentionGate({ probeEnabled: false });
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        probeEnabled: false,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [
          claudeCandidate(),
          {
            sourceTier: 'unknown',
            producedAtMs: Date.now(),
            scope: { provider: 'openai', agent: 'codex' },
            unavailableReason: 'codex_probe_disabled',
          },
        ],
        runProbe: async (): Promise<readonly SourceCandidate[]> => {
          probeAttempts += 1;
          return [];
        },
        transformCandidates: (
          merged: readonly SourceCandidate[],
          context: RefreshTransformContext,
        ): readonly SourceCandidate[] =>
          gate.step(merged, { resetRetainedProbeState: context.manualProbeRefresh }),
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    posts.length = 0;
    await loop.refresh('manual');
    await settle();
    assert.equal(probeAttempts, 0, 'a disabled manual refresh must spawn ZERO probes');
    const codex = codexCard(posts.at(-1));
    assert.equal(
      codex?.reason,
      'codex_probe_disabled',
      'disabled manual refresh shows the disabled card',
    );
    loop.dispose();
  });
});

// End-to-end through the loop with the
// PRODUCTION transform chain — pass.step(retentionGate.step(merged)) — so the
// single stabilization pass runs last (after the gates) before buildViewModels.
suite('NativeStatusRefreshLoop — stabilization pass (expiry + no-flap)', () => {
  function claudeCard(post: GaugeCardViewModel[] | undefined): GaugeCardViewModel | undefined {
    return post?.find((c) => c.agent === 'claude-code');
  }

  // The production transform chain: retention gate, then the stabilization pass.
  function chain(clock: { now: () => Date }) {
    const gate = createCodexProbeRetentionGate({ probeEnabled: false, now: clock.now });
    const pass = createCockpitStabilizationPass({ now: clock.now });
    return (
      merged: readonly SourceCandidate[],
      context: RefreshTransformContext,
    ): readonly SourceCandidate[] =>
      pass.step(gate.step(merged, { resetRetainedProbeState: context.manualProbeRefresh }));
  }

  test('Expired 5h window → pending across the loop (not stale used%, not fresh, no risk)', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    // resetsAt 6h before the loop clock — the window has reset by the clock.
    const past = new Date(clock.now().getTime() - 6 * 60 * 60 * 1000).toISOString();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [
          claudeCandidate({ session: { usedPct: 96, leftPct: 4, resetsAt: past } }),
        ],
        transformCandidates: chain(clock),
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    const claude = claudeCard(posts.at(-1));
    assert.equal(claude?.session.usedPct, undefined, 'expired value dropped');
    assert.equal(claude?.session.reason, 'native_window_reset_pending');
    assert.notEqual(claude?.freshness, 'fresh');
    assert.equal(claude?.risk, 'unavailable', 'a pre-reset near-100 value never drives risk');
    loop.dispose();
  });

  test('No-flap: N consecutive no-new-sample poll ticks → ZERO semantic-state changes', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const future = new Date(clock.now().getTime() + 3 * 60 * 60 * 1000).toISOString();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        // The SAME accepted sample every tick (no new sample arriving).
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [
          claudeCandidate({ session: { usedPct: 55, leftPct: 45, resetsAt: future } }),
        ],
        transformCandidates: chain(clock),
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();

    const states = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      clock.advance(10_000);
      timers.tick();
      await settle();
      const c = claudeCard(posts.at(-1));
      states.add(
        JSON.stringify({
          session: c?.session.usedPct ?? null,
          reason: c?.reason ?? null,
          freshness: c?.freshness ?? null,
          risk: c?.risk ?? null,
        }),
      );
    }
    assert.equal(states.size, 1, 'no semantic-state change across no-new-sample poll ticks');
    loop.dispose();
  });

  test('A manual refresh that yields the same sample causes no semantic cycling', async () => {
    const clock = fakeClock();
    const timers = fakeTimers();
    const posts: GaugeCardViewModel[][] = [];
    const future = new Date(clock.now().getTime() + 3 * 60 * 60 * 1000).toISOString();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        now: clock.now,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => [
          claudeCandidate({ session: { usedPct: 60, leftPct: 40, resetsAt: future } }),
        ],
        transformCandidates: chain(clock),
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    const states = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      clock.advance(3_000);
      await loop.refresh('manual');
      await settle();
      const c = claudeCard(posts.at(-1));
      states.add(JSON.stringify({ reason: c?.reason ?? null, freshness: c?.freshness ?? null }));
    }
    assert.equal(states.size, 1, 'manual refresh with no new sample → no reason/freshness cycling');
    loop.dispose();
  });
});

// Regression: a settings change disposes the old loop and builds a new one that
// posts to the SAME cockpit provider + status bar. A refresh that was already
// awaiting gather or a (multi-second) Codex probe when dispose() ran must NOT
// post afterwards — otherwise the old configuration's result (e.g. a live Codex
// gauge after the probe was disabled, or a card the user just hid) overwrites
// the new loop's correct state until its next poll.
suite('NativeStatusRefreshLoop — no post after dispose', () => {
  function deferred<T>() {
    let resolveFn: (value: T) => void = () => {};
    const promise = new Promise<T>((r) => {
      resolveFn = r;
    });
    return { promise, resolve: resolveFn };
  }

  test('A probe in flight when the loop is disposed never posts its result', async () => {
    const timers = fakeTimers();
    const probe = deferred<readonly SourceCandidate[]>();
    let probeCalls = 0;
    const posts: unknown[] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        snapshotPaths: [],
        probeEnabled: true,
        runProbe: () => {
          probeCalls += 1;
          return probe.promise;
        },
        post: (vms: unknown) => posts.push(vms),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
      }),
    );
    await settle();
    assert.equal(probeCalls, 1, 'startup refresh is awaiting the probe');
    assert.equal(posts.length, 0);

    loop.dispose();
    probe.resolve([
      {
        sourceTier: 'codex_status_snapshot',
        producedAtMs: Date.now(),
        scope: { provider: 'openai', agent: 'codex' },
        session: { usedPct: 55 },
      },
    ]);
    await settle();
    await settle();
    assert.equal(posts.length, 0, 'a disposed loop must not overwrite the newer loop state');
  });

  test('RunProbe gets a signal that stays live while the loop runs and aborts on dispose', async () => {
    const timers = fakeTimers();
    const probe = deferred<readonly SourceCandidate[]>();
    const signals: (AbortSignal | undefined)[] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        snapshotPaths: [],
        probeEnabled: true,
        runProbe: (signal?: AbortSignal) => {
          signals.push(signal);
          return probe.promise;
        },
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
      }),
    );
    await settle();
    assert.equal(signals.length, 1, 'startup refresh is awaiting the probe');
    const signal = signals[0];
    assert.ok(signal instanceof AbortSignal, 'the in-flight probe must be cancellable');
    assert.equal(signal.aborted, false);

    loop.dispose();
    assert.equal(signal.aborted, true, 'dispose must cancel the in-flight probe');
    probe.resolve([]);
    await settle();
  });

  test('An aborted probe rejection after dispose settles the refresh without a post', async () => {
    const timers = fakeTimers();
    const posts: unknown[] = [];
    const diagnostics = recordingDiagnostics();
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        snapshotPaths: [],
        probeEnabled: true,
        // Mirrors CodexAppServerProbe: reject with the abort reason.
        runProbe: (signal?: AbortSignal) =>
          new Promise<readonly SourceCandidate[]>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        post: (vms: unknown) => posts.push(vms),
        diagnostics,
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
      }),
    );
    await settle();
    let chainSettled = false;
    void loop.refresh('manual').then(() => {
      chainSettled = true;
    });
    loop.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(chainSettled, true, 'dispose must release a refresh chain waiting on the probe');
    assert.equal(posts.length, 0);
    assert.deepEqual(
      diagnostics.records.map((r) => r.ruleId),
      [],
      'a cancelled probe is not a refresh failure',
    );
  });

  test('A gather in flight when the loop is disposed never posts or probes', async () => {
    const timers = fakeTimers();
    const gather = deferred<readonly SourceCandidate[]>();
    let probeCalls = 0;
    const posts: unknown[] = [];
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        snapshotPaths: [],
        probeEnabled: true,
        gatherCandidates: () => gather.promise,
        runProbe: async () => {
          probeCalls += 1;
          return [];
        },
        post: (vms: unknown) => posts.push(vms),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
      }),
    );
    await settle();
    loop.dispose();
    gather.resolve([claudeCandidate()]);
    await settle();
    await settle();
    assert.equal(probeCalls, 0, 'no Codex spawn after dispose');
    assert.equal(posts.length, 0, 'no post after dispose');
  });
});

// The idle-staleness, lagging-writer, unknown-freshness, clock-skew, rebuild and
// reload guarantees hold only if they hold through the actual poll loop, the
// stability gate and the stabilization pass, so these tests drive the real
// pipeline over an in-memory snapshot file and an injected clock.
suite('NativeStatusRefreshLoop — writer-anchored freshness through the real pipeline', () => {
  const T0 = Date.parse('2026-06-11T12:00:00.000Z');
  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const POLL_MS = 15 * SECOND;
  const SKEWED_TS = T0 + 10 * MINUTE;
  const RESETS_AT = new Date(T0 + 5 * 60 * MINUTE).toISOString();
  const S1 = '1111111111111111';
  const S2 = '2222222222222222';

  type FreshnessClass = 'fresh' | 'stale' | 'unknown';

  function snapshotBody(over: {
    timestampMs?: number;
    usedPct: number;
    sessionIdHash?: string;
    sevenDay?: { usedPct: number; resetsAtIso: string };
  }): string {
    return JSON.stringify({
      ...(over.timestampMs !== undefined
        ? { timestamp: new Date(over.timestampMs).toISOString() }
        : {}),
      model: { id: 'claude-opus-4' },
      ...(over.sessionIdHash !== undefined ? { session_id_hash: over.sessionIdHash } : {}),
      rate_limits: {
        five_hour: { used_percentage: over.usedPct, resets_at_iso: RESETS_AT },
        ...(over.sevenDay !== undefined
          ? {
              seven_day: {
                used_percentage: over.sevenDay.usedPct,
                resets_at_iso: over.sevenDay.resetsAtIso,
              },
            }
          : {}),
      },
    });
  }

  function realPipeline(
    clock: ReturnType<typeof fakeClock>,
    file: { body: string },
    posts: GaugeCardViewModel[][] = [],
    probe?: { run(): Promise<readonly SourceCandidate[]> },
  ) {
    const timers = fakeTimers();
    const hasher = new IdHasher('test-salt-0123456789');
    const gate = createClaudeSnapshotStabilityGate({ now: clock.now });
    const pass = createCockpitStabilizationPass({ now: clock.now });
    const emitted: (SourceCandidate | undefined)[] = [];
    const contexts: RefreshTransformContext[] = [];
    const settles: { merged: readonly SourceCandidate[]; settled: SourceCandidate[] }[] = [];
    let afterGateStep: (() => void) | undefined;
    const loop = createNativeStatusRefreshLoop(
      baseOptions({
        snapshotPaths: [EXACT_PATH],
        configuredAgents: ['claude-code'],
        now: clock.now,
        monotonicNowMs: () => clock.now().getTime(),
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        gatherCandidates: async (): Promise<readonly SourceCandidate[]> => {
          const out = gate.step(
            await gatherNativeCockpitCandidates({
              statuslineSnapshotPath: EXACT_PATH,
              statsCachePath: '/home/u/.claude/stats-cache.json',
              hasher,
              now: clock.now,
              readSnapshot: async (path) => ({
                mode: 'file',
                ...readStatuslineSnapshotCandidate(path, {
                  readFile: (p) => {
                    if (p === EXACT_PATH) return file.body;
                    throw new Error('ENOENT');
                  },
                  hasher,
                  now: clock.now,
                }),
              }),
              readStatsCache: () => [],
              codexProbeEnabled: false,
              codexVisible: false,
            }),
          );
          const between = afterGateStep;
          afterGateStep = undefined;
          between?.();
          return out;
        },
        ...(probe !== undefined ? { probeEnabled: true, runProbe: () => probe.run() } : {}),
        transformCandidates: (
          merged: readonly SourceCandidate[],
          context: RefreshTransformContext,
        ): readonly SourceCandidate[] => {
          contexts.push(context);
          const settled = gate.settle(merged, context.evaluatedAtMs);
          settles.push({ merged, settled });
          emitted.push(
            settled.find(
              (c) => c.scope.agent === 'claude-code' && c.sourceTier === 'statusline_snapshot',
            ),
          );
          return pass.step(settled, context.evaluatedAtMs);
        },
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );

    function card(): GaugeCardViewModel {
      const claude = posts.at(-1)?.find((c) => c.agent === 'claude-code');
      assert.ok(claude, 'expected a posted Claude card');
      return claude;
    }

    function emittedAnchor(): number | undefined {
      const latest = emitted.at(-1);
      assert.ok(latest, 'expected an emitted Claude snapshot candidate');
      return latest.producedAtMs;
    }

    return {
      loop,
      posts,
      emitted,
      contexts,
      settles,
      card,
      emittedAnchor,
      // Runs once, right after the next refresh's gate step returns.
      betweenStages(fn: () => void): void {
        afterGateStep = fn;
      },
      classify(): FreshnessClass {
        const state = card().session.state;
        if (emittedAnchor() === undefined) {
          assert.equal(state, 'stale', 'unknown freshness is shown as last-known');
          return 'unknown';
        }
        assert.ok(state === 'fresh' || state === 'stale', `unexpected state ${state}`);
        return state;
      },
      async tick(): Promise<void> {
        const before = posts.length;
        clock.advance(POLL_MS);
        timers.tick();
        await settle();
        assert.equal(posts.length, before + 1, 'every poll tick posts');
      },
      async tickAt(ms: number): Promise<void> {
        const before = posts.length;
        clock.set(ms);
        timers.tick();
        await settle();
        assert.equal(posts.length, before + 1, 'every poll tick posts');
      },
      async readAt(ms: number): Promise<void> {
        clock.set(ms);
        await loop.refresh('poll');
        await settle();
      },
    };
  }

  test('An idle unchanged snapshot ages from its writer time and a confirming rewrite is fresh', async () => {
    const clock = fakeClock(T0);
    const file = { body: snapshotBody({ timestampMs: T0, usedPct: 42 }) };
    const p = realPipeline(clock, file);
    await settle();
    assert.equal(p.card().session.state, 'fresh');

    while (clock.now().getTime() < T0 + 4 * MINUTE + 45 * SECOND) {
      await p.tick();
      assert.equal(p.card().session.state, 'fresh', clock.now().toISOString());
    }
    await p.readAt(T0 + 4 * MINUTE + 59 * SECOND);
    assert.equal(p.card().session.state, 'fresh', 'T0 + 4:59');
    await p.tickAt(T0 + 5 * MINUTE);
    assert.equal(p.card().session.state, 'fresh', 'T0 + 5:00');
    await p.readAt(T0 + 5 * MINUTE + SECOND);
    assert.equal(p.card().session.state, 'stale', 'T0 + 5:01');
    await p.tickAt(T0 + 5 * MINUTE + 15 * SECOND);
    assert.equal(p.card().session.state, 'stale', 'T0 + 5:15');
    assert.equal(p.card().session.usedPct, 42);
    for (const [i, candidate] of p.emitted.entries()) {
      assert.equal(candidate?.producedAtMs, T0, `re-read ${i} keeps the writer time`);
    }

    const rewriteAt = T0 + 5 * MINUTE + 20 * SECOND;
    file.body = snapshotBody({ timestampMs: rewriteAt, usedPct: 42 });
    await p.tick();
    assert.equal(p.card().session.state, 'fresh');
    assert.equal(p.emittedAnchor(), rewriteAt);
    p.loop.dispose();
  });

  test('A lagging lower writer never keeps a held value fresh', async () => {
    const clock = fakeClock(T0);
    const file = { body: snapshotBody({ timestampMs: T0, usedPct: 68, sessionIdHash: S1 }) };
    const p = realPipeline(clock, file);
    await settle();
    assert.equal(p.card().session.state, 'fresh');

    while (clock.now().getTime() < T0 + 10 * MINUTE) {
      const writeAt = clock.now().getTime() + POLL_MS;
      file.body = snapshotBody({ timestampMs: writeAt, usedPct: 65, sessionIdHash: S2 });
      await p.tick();
      const elapsed = clock.now().getTime() - T0;
      const card = p.card();
      assert.equal(card.session.usedPct, 68, `+${elapsed / SECOND}s`);
      assert.notEqual(card.session.state, 'degraded', `+${elapsed / SECOND}s`);
      assert.notEqual(card.freshness, 'degraded', `+${elapsed / SECOND}s`);
      assert.equal(p.emittedAnchor(), T0, `+${elapsed / SECOND}s`);
      const expected = elapsed <= 5 * MINUTE ? 'fresh' : 'stale';
      assert.equal(card.session.state, expected, `+${elapsed / SECOND}s`);
    }
    assert.equal(clock.now().getTime(), T0 + 10 * MINUTE);
    p.loop.dispose();
  });

  test('A snapshot without a timestamp stays unknown under repeated polling', async () => {
    const clock = fakeClock(T0);
    const p = realPipeline(clock, { body: snapshotBody({ usedPct: 42 }) });
    await settle();
    assert.equal(p.classify(), 'unknown');
    for (let i = 0; i < 40; i += 1) {
      await p.tick();
      assert.equal(p.classify(), 'unknown', `tick ${i}`);
      assert.equal(p.card().session.state, 'stale', `tick ${i}`);
    }
    p.loop.dispose();
  });

  test('A writer clock ahead reads unknown, then fresh, then stale under natural time progression', async () => {
    const clock = fakeClock(T0);
    const p = realPipeline(clock, { body: snapshotBody({ timestampMs: SKEWED_TS, usedPct: 42 }) });
    await settle();
    assert.equal(p.classify(), 'unknown');
    let sawFresh = false;
    let sawStale = false;
    while (clock.now().getTime() < SKEWED_TS + 6 * MINUTE) {
      await p.tick();
      const nowMs = clock.now().getTime();
      const label = new Date(nowMs).toISOString();
      if (nowMs < SKEWED_TS - 5 * SECOND) {
        assert.equal(p.classify(), 'unknown', label);
      } else if (nowMs <= SKEWED_TS + 5 * MINUTE) {
        assert.equal(p.classify(), 'fresh', label);
        assert.equal(p.emittedAnchor(), SKEWED_TS, label);
        sawFresh = true;
      } else {
        assert.equal(p.classify(), 'stale', label);
        assert.equal(p.emittedAnchor(), SKEWED_TS, label);
        sawStale = true;
      }
    }
    assert.ok(sawFresh && sawStale, 'the run crossed every class');
    p.loop.dispose();
  });

  test('A writer clock ahead crosses the tolerance and the limit at the exact instants', async () => {
    const clock = fakeClock(T0);
    const p = realPipeline(clock, { body: snapshotBody({ timestampMs: SKEWED_TS, usedPct: 42 }) });
    await settle();
    const expectations: Array<[number, FreshnessClass]> = [
      [SKEWED_TS - 5001, 'unknown'],
      [SKEWED_TS - 5000, 'fresh'],
      [SKEWED_TS, 'fresh'],
      [SKEWED_TS + 5 * MINUTE, 'fresh'],
      [SKEWED_TS + 5 * MINUTE + 1, 'stale'],
    ];
    for (const [instant, expected] of expectations) {
      await p.readAt(instant);
      assert.equal(p.classify(), expected, `ts ${instant - SKEWED_TS} ms`);
    }
    p.loop.dispose();
  });

  test('Repeated reads at one instant always give the same class and anchor', async () => {
    const cases: Array<{ timestampMs: number; instant: number }> = [
      { timestampMs: SKEWED_TS, instant: SKEWED_TS - 5001 },
      { timestampMs: SKEWED_TS, instant: SKEWED_TS },
      { timestampMs: T0, instant: T0 + 6 * MINUTE },
    ];
    for (const { timestampMs, instant } of cases) {
      const clock = fakeClock(instant);
      const p = realPipeline(clock, { body: snapshotBody({ timestampMs, usedPct: 42 }) });
      await settle();
      const firstClass = p.classify();
      const firstAnchor = p.emittedAnchor();
      for (let i = 0; i < 10; i += 1) {
        await p.loop.refresh('poll');
        await settle();
        assert.equal(p.classify(), firstClass, `read ${i} at ${instant}`);
        assert.equal(p.emittedAnchor(), firstAnchor, `read ${i} at ${instant}`);
      }
      p.loop.dispose();
    }
  });

  test('Reader clock corrections on a current sample follow the stateless rule', async () => {
    const clock = fakeClock(T0);
    const p = realPipeline(clock, { body: snapshotBody({ timestampMs: T0, usedPct: 42 }) });
    await settle();
    assert.equal(p.classify(), 'fresh');
    await p.readAt(T0 - 6 * SECOND);
    assert.equal(p.classify(), 'unknown', 'corrected back 6 s');
    await p.readAt(T0 - 5 * SECOND);
    assert.equal(p.classify(), 'fresh', 'corrected back 5 s');
    await p.readAt(T0 + 60 * MINUTE);
    assert.equal(p.classify(), 'stale', 'corrected forward 1 h');
    assert.equal(p.emittedAnchor(), T0);
    p.loop.dispose();
  });

  test('Reader clock corrections on a skewed sample never make it fresh without a new write', async () => {
    const clock = fakeClock(T0);
    const p = realPipeline(clock, { body: snapshotBody({ timestampMs: SKEWED_TS, usedPct: 42 }) });
    await settle();
    assert.equal(p.classify(), 'unknown');

    await p.readAt(T0 + 10 * MINUTE);
    assert.equal(p.classify(), 'fresh', 'corrected forward 10 min');
    assert.equal(p.emittedAnchor(), SKEWED_TS);
    await p.readAt(SKEWED_TS + 5 * MINUTE + 15 * SECOND);
    assert.equal(p.classify(), 'stale', 'after ts + 5 min');

    await p.readAt(SKEWED_TS + 5 * MINUTE + 15 * SECOND - 10 * MINUTE);
    assert.equal(p.classify(), 'unknown', 'corrected back 10 min');
    for (let i = 0; i < 4; i += 1) {
      await p.tick();
      assert.equal(p.classify(), 'unknown', `tick ${i} after the backward correction`);
    }
    p.loop.dispose();
  });

  test('Rebuilding the loop never posts a fresher class than before', async () => {
    const cases: Array<{
      name: string;
      body: string;
      rebuildAt: number;
      expected: FreshnessClass;
    }> = [
      {
        name: 'sample written at T0',
        body: snapshotBody({ timestampMs: T0, usedPct: 42 }),
        rebuildAt: T0 + 6 * MINUTE,
        expected: 'stale',
      },
      {
        name: 'no timestamp',
        body: snapshotBody({ usedPct: 42 }),
        rebuildAt: T0 + 6 * MINUTE,
        expected: 'unknown',
      },
      {
        name: 'writer clock ahead',
        body: snapshotBody({ timestampMs: SKEWED_TS, usedPct: 42 }),
        rebuildAt: SKEWED_TS - 10 * SECOND,
        expected: 'unknown',
      },
    ];
    for (const { name, body, rebuildAt, expected } of cases) {
      const clock = fakeClock(T0);
      const posts: GaugeCardViewModel[][] = [];
      const first = realPipeline(clock, { body }, posts);
      await settle();
      await first.readAt(rebuildAt);
      first.loop.dispose();

      const postsBefore = posts.length;
      const rebuilt = realPipeline(clock, { body }, posts);
      await settle();
      assert.equal(posts.length, postsBefore + 1, `${name}: the rebuilt loop posts at once`);
      assert.notEqual(rebuilt.card().session.state, 'fresh', name);
      assert.equal(rebuilt.classify(), expected, name);
      rebuilt.loop.dispose();
    }
  });

  test('An extension reload classifies exactly like the stateless rule', async () => {
    const timestamps: Array<number | undefined> = [T0, undefined, SKEWED_TS];
    const instants = [
      T0 + 6 * MINUTE,
      SKEWED_TS - 10 * SECOND,
      SKEWED_TS - 5001,
      SKEWED_TS - 5000,
      SKEWED_TS + 5 * MINUTE,
      SKEWED_TS + 5 * MINUTE + 1,
    ];
    for (const timestampMs of timestamps) {
      const timestamp = timestampMs === undefined ? undefined : new Date(timestampMs).toISOString();
      for (const instant of instants) {
        const clock = fakeClock(instant);
        const reloaded = realPipeline(clock, {
          body: snapshotBody({
            ...(timestampMs !== undefined ? { timestampMs } : {}),
            usedPct: 42,
          }),
        });
        await settle();
        const expected = classifyWriterFreshness(parseWriterTimestamp(timestamp), instant);
        assert.equal(reloaded.classify(), expected, `${timestamp ?? 'none'} read at ${instant}`);
        reloaded.loop.dispose();
      }
    }
  });

  test('A superseded loop whose gather completes late never posts over the newer loop', async () => {
    const clock = fakeClock(T0);
    const posts: GaugeCardViewModel[][] = [];
    let resolveStale: (value: readonly SourceCandidate[]) => void = () => {};
    const staleGather = new Promise<readonly SourceCandidate[]>((r) => {
      resolveStale = r;
    });
    const timers = fakeTimers();
    const superseded = createNativeStatusRefreshLoop(
      baseOptions({
        configuredAgents: ['claude-code'],
        now: clock.now,
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        statFile: async () => ({ isDirectory: () => false }),
        watcherFactory: (): CockpitWatcherLike => new FakeWatcher(),
        gatherCandidates: (): Promise<readonly SourceCandidate[]> => staleGather,
        buildViewModels: buildGaugeCardViewModels,
        post: (vms: GaugeCardViewModel[]): void => {
          posts.push(vms);
        },
      }),
    );
    await settle();
    assert.equal(posts.length, 0, 'the superseded gather is still pending');
    superseded.dispose();

    const current = realPipeline(
      clock,
      { body: snapshotBody({ timestampMs: T0, usedPct: 42 }) },
      posts,
    );
    await settle();
    const postCount = posts.length;
    assert.equal(postCount, 1);
    const currentPost = posts.at(-1);

    resolveStale([claudeCandidate({ producedAtMs: T0, session: { usedPct: 99 } })]);
    await settle();
    await settle();
    assert.equal(posts.length, postCount, 'the superseded loop never posts');
    assert.equal(posts.at(-1), currentPost);
    assert.equal(current.card().session.usedPct, 42);
    current.loop.dispose();
  });

  test('A window Claude Code stops reporting no longer pins the card stale after it expires', async () => {
    const weeklyResetMs = T0 + 20 * MINUTE;
    const clock = fakeClock(T0);
    const file = {
      body: snapshotBody({
        timestampMs: T0,
        usedPct: 10,
        sevenDay: { usedPct: 30, resetsAtIso: new Date(weeklyResetMs).toISOString() },
      }),
    };
    const p = realPipeline(clock, file);
    await settle();
    assert.equal(p.card().freshness, 'fresh');
    assert.equal(p.card().weekly.usedPct, 30);

    for (let minute = 1; minute <= 40; minute += 1) {
      const writeAt = T0 + minute * MINUTE;
      file.body = snapshotBody({ timestampMs: writeAt, usedPct: 10 + minute });
      await p.readAt(writeAt);
      const label = `T0 + ${minute} min`;
      const card = p.card();
      assert.equal(card.session.usedPct, 10 + minute, label);
      if (minute <= 5) {
        assert.equal(card.freshness, 'fresh', label);
        assert.equal(p.emittedAnchor(), T0, label);
      } else if (writeAt <= weeklyResetMs) {
        assert.equal(card.freshness, 'stale', label);
        assert.equal(card.session.state, 'stale', label);
        assert.equal(card.weekly.usedPct, 30, label);
        assert.equal(p.emittedAnchor(), T0, label);
      } else {
        assert.equal(card.freshness, 'fresh', label);
        assert.equal(card.session.state, 'fresh', label);
        assert.equal(card.weekly.usedPct, undefined, label);
        assert.equal(p.emittedAnchor(), writeAt, label);
      }
    }
    p.loop.dispose();
  });

  // A weekly window reported once, three days before its reset, then carried
  // beside session-only samples whose own 5h window stays current throughout.
  const DAY = 24 * 60 * MINUTE;
  const R = T0 + 3 * DAY;
  const LATER_SESSION_RESET = new Date(R + 4 * 60 * MINUTE).toISOString();

  function carriedWeeklyBody(timestampMs: number, usedPct: number, weeklyUsedPct?: number): string {
    return JSON.stringify({
      timestamp: new Date(timestampMs).toISOString(),
      model: { id: 'claude-opus-4' },
      rate_limits: {
        five_hour: { used_percentage: usedPct, resets_at_iso: LATER_SESSION_RESET },
        ...(weeklyUsedPct !== undefined
          ? {
              seven_day: {
                used_percentage: weeklyUsedPct,
                resets_at_iso: new Date(R).toISOString(),
              },
            }
          : {}),
      },
    });
  }

  const CODEX_SAMPLE: SourceCandidate = {
    sourceTier: 'codex_status_snapshot',
    producedAtMs: T0,
    scope: { provider: 'openai', agent: 'codex' },
    session: { usedPct: 55 },
  };

  function controlledProbe() {
    let calls = 0;
    let pending: ((value: readonly SourceCandidate[]) => void) | undefined;
    let holdNext = false;
    return {
      run(): Promise<readonly SourceCandidate[]> {
        calls += 1;
        if (!holdNext) return Promise.resolve([CODEX_SAMPLE]);
        holdNext = false;
        return new Promise((resolve) => {
          pending = resolve;
        });
      },
      holdNextCall(): void {
        holdNext = true;
      },
      resolvePending(): void {
        const resolve = pending;
        pending = undefined;
        assert.ok(resolve, 'expected a probe in flight');
        resolve([CODEX_SAMPLE]);
      },
      get calls(): number {
        return calls;
      },
    };
  }

  async function carriedWeeklyPipeline(probe?: ReturnType<typeof controlledProbe>) {
    const clock = fakeClock(T0);
    const file = { body: carriedWeeklyBody(T0, 10, 30) };
    const p = realPipeline(clock, file, [], probe);
    await settle();
    assert.equal(p.card().freshness, 'fresh');
    assert.equal(p.card().weekly.usedPct, 30);
    const carriedAt = R - 80 * SECOND;
    file.body = carriedWeeklyBody(carriedAt, 11);
    await p.readAt(carriedAt);
    assert.equal(p.card().freshness, 'stale');
    assert.equal(p.card().weekly.usedPct, 30);
    assert.equal(p.emittedAnchor(), T0);
    return { clock, file, p };
  }

  // One refresh whose gate step runs at stepAt and whose later stages run at
  // transformAt, as when the wall clock is adjusted in between.
  async function refreshAcrossClockStep(
    pipeline: Awaited<ReturnType<typeof carriedWeeklyPipeline>>,
    stepAt: number,
    transformAt: number,
    body: string,
  ): Promise<void> {
    const { clock, file, p } = pipeline;
    clock.set(stepAt);
    file.body = body;
    p.betweenStages(() => clock.set(transformAt));
    const before = p.posts.length;
    await p.loop.refresh('poll');
    await settle();
    assert.equal(p.posts.length, before + 1);
    assert.equal(clock.now().getTime(), transformAt);
  }

  test('A clock stepped back between the gate and the pass never shows an old held window fresh', async () => {
    const pipeline = await carriedWeeklyPipeline();
    const { p } = pipeline;
    const stepAt = R + 2 * SECOND;
    await refreshAcrossClockStep(pipeline, stepAt, R - 58 * SECOND, carriedWeeklyBody(stepAt, 12));
    const card = p.card();
    assert.equal(card.weekly.usedPct, 30, 'the window has not reset at the corrected time');
    assert.equal(card.freshness, 'stale');
    assert.equal(card.session.state, 'stale');
    assert.equal(card.weekly.state, 'stale');
    assert.equal(p.emittedAnchor(), T0);

    const nextAt = R - 43 * SECOND;
    pipeline.file.body = carriedWeeklyBody(nextAt, 13);
    await p.readAt(nextAt);
    assert.equal(p.card().weekly.usedPct, 30);
    assert.equal(p.card().freshness, 'stale');
    assert.equal(p.emittedAnchor(), T0);
    p.loop.dispose();
  });

  test('A clock stepped forward past the reset between the gate and the pass hides the window and drops its evidence together', async () => {
    const pipeline = await carriedWeeklyPipeline();
    const { p } = pipeline;
    const stepAt = R - 5 * SECOND;
    await refreshAcrossClockStep(pipeline, stepAt, R + 10 * SECOND, carriedWeeklyBody(stepAt, 12));
    const card = p.card();
    assert.equal(card.weekly.usedPct, undefined);
    assert.equal(card.session.usedPct, 12);
    assert.equal(card.freshness, 'fresh');
    assert.equal(card.session.state, 'fresh');
    assert.equal(p.emittedAnchor(), stepAt);
    p.loop.dispose();
  });

  test('Absent snapshots after a backward clock step never show the held window fresh', async () => {
    for (const ending of ['next sample', 'absence beyond the grace'] as const) {
      const pipeline = await carriedWeeklyPipeline();
      const { file, p } = pipeline;
      const stepAt = R + 2 * SECOND;
      const correctedAt = R - 58 * SECOND;
      await refreshAcrossClockStep(pipeline, stepAt, correctedAt, carriedWeeklyBody(stepAt, 12));
      let lastShown = p.emittedAnchor();

      file.body = '';
      for (const offsetSeconds of [15, 30, 45, 60, 75]) {
        const at = correctedAt + offsetSeconds * SECOND;
        const label = `${ending}: absent +${offsetSeconds}s`;
        await p.readAt(at);
        const card = p.card();
        const anchor = p.emittedAnchor();
        assert.equal(card.session.usedPct, 12, label);
        if (at <= R) {
          assert.equal(card.weekly.usedPct, 30, label);
        } else {
          assert.equal(card.weekly.usedPct, undefined, label);
        }
        assert.notEqual(card.freshness, 'fresh', label);
        assert.equal(card.freshness, 'stale', label);
        assert.ok(
          anchor !== undefined && lastShown !== undefined && anchor <= lastShown,
          `${label}: re-emitted anchor ${anchor} is newer than ${lastShown}`,
        );
        lastShown = anchor;
      }

      if (ending === 'next sample') {
        const sampleAt = correctedAt + 90 * SECOND;
        file.body = carriedWeeklyBody(sampleAt, 13);
        await p.readAt(sampleAt);
        assert.equal(p.card().weekly.usedPct, undefined, ending);
        assert.equal(p.card().freshness, 'fresh', ending);
        assert.equal(p.emittedAnchor(), sampleAt, ending);
      } else {
        await p.readAt(correctedAt + 105 * SECOND);
        const anchor = p.emittedAnchor();
        assert.ok(['stale', 'degraded'].includes(p.card().freshness), ending);
        assert.ok(
          anchor !== undefined && lastShown !== undefined && anchor <= lastShown,
          `${ending}: re-emitted anchor ${anchor} is newer than ${lastShown}`,
        );
      }
      p.loop.dispose();
    }
  });

  test('The reset instant and the instant after it decide visibility and evidence together', async () => {
    const stepAt = R - 10 * SECOND;

    const atReset = await carriedWeeklyPipeline();
    await refreshAcrossClockStep(atReset, stepAt, R, carriedWeeklyBody(stepAt, 12));
    assert.equal(atReset.p.card().weekly.usedPct, 30);
    assert.equal(atReset.p.card().freshness, 'stale');
    assert.equal(atReset.p.emittedAnchor(), T0);
    atReset.p.loop.dispose();

    const afterReset = await carriedWeeklyPipeline();
    await refreshAcrossClockStep(afterReset, stepAt, R + 1, carriedWeeklyBody(stepAt, 12));
    assert.equal(afterReset.p.card().weekly.usedPct, undefined);
    assert.equal(afterReset.p.card().freshness, 'fresh');
    assert.equal(afterReset.p.emittedAnchor(), stepAt);
    afterReset.p.loop.dispose();
  });

  test('A clock change while the Codex probe is in flight keeps Claude visibility and evidence in step', async () => {
    for (const [direction, stepAt, transformAt] of [
      ['backward', R + 2 * SECOND, R - 58 * SECOND],
      ['forward', R - 5 * SECOND, R + 10 * SECOND],
    ] as const) {
      const probe = controlledProbe();
      const pipeline = await carriedWeeklyPipeline(probe);
      const { clock, file, p } = pipeline;
      assert.equal(probe.calls, 2, `${direction}: startup and carried-sample probes`);

      clock.set(stepAt);
      file.body = carriedWeeklyBody(stepAt, 12);
      probe.holdNextCall();
      const before = p.posts.length;
      const refreshed = p.loop.refresh('poll');
      await settle();
      await settle();
      assert.equal(probe.calls, 3, `${direction}: the probe is in flight`);
      assert.equal(p.posts.length, before, `${direction}: nothing posted before the probe`);
      clock.set(transformAt);
      probe.resolvePending();
      await refreshed;
      await settle();
      assert.equal(p.posts.length, before + 1, direction);
      assert.equal(p.contexts.at(-1)?.evaluatedAtMs, transformAt, direction);
      const transform = p.settles.at(-1);
      assert.ok(transform, direction);
      const codexIn = transform.merged.filter((c) => c.scope.agent === 'codex');
      assert.equal(codexIn.length, 1, `${direction}: the probe result reaches the transform`);
      assert.deepEqual(
        transform.settled.filter((c) => c.scope.agent === 'codex'),
        codexIn,
        `${direction}: probe candidates pass through untouched`,
      );

      const card = p.card();
      if (direction === 'backward') {
        assert.equal(card.weekly.usedPct, 30, direction);
        assert.equal(card.freshness, 'stale', direction);
        assert.equal(p.emittedAnchor(), T0, direction);
      } else {
        assert.equal(card.weekly.usedPct, undefined, direction);
        assert.equal(card.freshness, 'fresh', direction);
        assert.equal(p.emittedAnchor(), stepAt, direction);
      }

      const nextAt = transformAt + 15 * SECOND;
      file.body = carriedWeeklyBody(nextAt, 13);
      await p.readAt(nextAt);
      assert.equal(probe.calls, 3, `${direction}: the probe cadence is unchanged`);
      p.loop.dispose();
    }
  });

  test('A window that applies again after a backward clock correction counts its original evidence again', async () => {
    for (const next of ['value-bearing', 'absent'] as const) {
      const pipeline = await carriedWeeklyPipeline();
      const { file, p } = pipeline;
      const pastReset = R + 30 * SECOND;
      file.body = carriedWeeklyBody(pastReset, 12);
      await p.readAt(pastReset);
      assert.equal(p.card().weekly.usedPct, undefined, `${next}: hidden after the reset`);
      assert.equal(p.card().freshness, 'fresh', `${next}: hidden after the reset`);
      const lastShown = p.emittedAnchor();

      const correctedAt = R - 30 * SECOND;
      file.body = next === 'value-bearing' ? carriedWeeklyBody(correctedAt, 13) : '';
      await p.readAt(correctedAt);
      const anchor = p.emittedAnchor();
      assert.equal(p.card().weekly.usedPct, 30, `${next}: shown again`);
      assert.equal(p.card().freshness, 'stale', `${next}: shown again`);
      assert.equal(anchor, T0, `${next}: the original weekly evidence counts`);
      assert.ok(
        anchor !== undefined && lastShown !== undefined && anchor <= lastShown,
        `${next}: never newer than the last shown`,
      );
      p.loop.dispose();
    }
  });
});
