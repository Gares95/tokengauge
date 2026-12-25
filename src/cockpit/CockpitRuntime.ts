// The cockpit loop as the extension composes it: the Claude stability gate,
// the Codex retention gate, the stabilization pass, the transform chain and the
// refresh loop. The extension and the tests both build it here, so no test
// carries its own copy of the chain, where the evaluation instant lives.
// Reached from the extension only through `import()`.

import type { SourceCandidate } from '../core/cockpit/SourcePriorityResolver';
import type { AgentId } from '../core/usage/NativeUsageTaxonomy';
import { createClaudeSnapshotStabilityGate } from './ClaudeSnapshotStabilityGate';
import { createCockpitStabilizationPass } from './CockpitStabilizationPass';
import {
  type CodexProbeRetentionGate,
  createCodexProbeRetentionGate,
} from './CodexProbeRetentionGate';
import type { GaugeCardViewModel } from './GaugeCardViewModel';
import {
  type CockpitRefreshDiagnosticsLike,
  createNativeStatusRefreshLoop,
  type NativeStatusRefreshLoopHandle,
  type NativeStatusRefreshLoopOptions,
} from './NativeStatusRefreshLoop';

export interface CockpitRuntimeDeps {
  readonly snapshotPaths: readonly string[];
  readonly configuredAgents: readonly AgentId[];
  // Reads the allowlisted native files; the Claude stability gate runs on its
  // result inside the loop's gather.
  readonly gather: () => readonly SourceCandidate[] | Promise<readonly SourceCandidate[]>;
  readonly runProbe: (signal: AbortSignal) => Promise<readonly SourceCandidate[]>;
  readonly probeEnabled: boolean;
  readonly pollIntervalSeconds: number;
  readonly post: (viewModels: GaugeCardViewModel[]) => void;
  readonly diagnostics: CockpitRefreshDiagnosticsLike;
  readonly now: () => Date;
  readonly monotonicNowMs?: NativeStatusRefreshLoopOptions['monotonicNowMs'];
  readonly setIntervalFn?: NativeStatusRefreshLoopOptions['setIntervalFn'];
  readonly clearIntervalFn?: NativeStatusRefreshLoopOptions['clearIntervalFn'];
}

export interface CockpitRuntime {
  readonly loop: NativeStatusRefreshLoopHandle;
  readonly codexRetention: CodexProbeRetentionGate;
  dispose(): void;
}

export function createCockpitRuntime(deps: CockpitRuntimeDeps): CockpitRuntime {
  const { diagnostics } = deps;
  // A per-loop-lifetime stability gate sits between the gatherer and the
  // builder. It holds the last-accepted Claude statusLine value per reset
  // window (never lowered without a newer reset) and degrades to
  // `snapshot_writer_collision` when competing sessions overwrite one shared
  // snapshot file — so the gauge never silently reverts/flaps. A fresh instance
  // per (re)build resets its memory on config-change.
  const stabilityGate = createClaudeSnapshotStabilityGate({
    now: deps.now,
    // A rejected lower in-window usage records a rule-id-only diagnostic (no
    // raw values/ids/paths cross). Stamp the fixed status/severity the
    // sanitized sink requires.
    diagnostics: {
      record: ({ ruleId }) => diagnostics.record({ ruleId, status: 'held', severity: 'info' }),
    },
  });
  let disposed = false;
  const gatherCandidates = async () => {
    const gathered = await deps.gather();
    return disposed ? [] : stabilityGate.step(gathered);
  };

  // A per-loop-lifetime Codex retention gate, applied per tick through the
  // transform below, NOT inside runProbe. After a VALID Codex probe, a later miss
  // or no-probe poll tick RETAINS the last-known degraded Codex card (precise
  // reason) rather than reverting to "No data source configured". On a no-probe
  // poll tick before any valid result, with the probe ENABLED, it injects an
  // honest codex_probe_pending card (never no_source); when disabled it injects
  // nothing (the gatherer's codex_probe_disabled stands). A held value keeps the
  // evidence time of the probe that last supported it and reads last known after a
  // failed probe, an overdue probe or evidence older than the freshness limit.
  const retentionGate = createCodexProbeRetentionGate({
    probeEnabled: deps.probeEnabled,
    now: deps.now,
  });

  // The SINGLE post-merge stabilization pass. It runs LAST in the transform
  // chain — after the Claude stability gate, the probe merge and the Codex
  // retention gate — and before the view models are built. It (1) drops a
  // rate-limit window whose resetsAt has passed with no fresher native sample,
  // surfacing native_window_reset_pending (never the stale used%, never fresh,
  // never risk); and (2) arbitrates the final per-card reason via the one
  // deterministic COCKPIT_REASON_PRIORITY, so the reason is decided once.
  const stabilizationPass = createCockpitStabilizationPass({ now: deps.now });

  const loop = createNativeStatusRefreshLoop({
    snapshotPaths: deps.snapshotPaths,
    configuredAgents: deps.configuredAgents,
    gatherCandidates,
    runProbe: deps.runProbe,
    probeEnabled: deps.probeEnabled,
    // Every tick, probe and no-probe alike, so the Codex card never flickers to
    // "No data source configured" between probes. In-memory only: the spawn
    // stays behind runProbe.
    // One instant for evidence and visibility, or a clock step could show stale values as fresh.
    transformCandidates: (merged, context) =>
      stabilizationPass.step(
        retentionGate.step(stabilityGate.settle(merged, context.evaluatedAtMs), {
          resetRetainedProbeState: context.manualProbeRefresh,
          evaluatedAtMs: context.evaluatedAtMs,
          probeAttempted: context.probeAttempted,
        }),
        context.evaluatedAtMs,
      ),
    pollIntervalSeconds: deps.pollIntervalSeconds,
    post: deps.post,
    diagnostics,
    now: deps.now,
    monotonicNowMs: deps.monotonicNowMs,
    setIntervalFn: deps.setIntervalFn,
    clearIntervalFn: deps.clearIntervalFn,
  });

  return {
    loop,
    codexRetention: retentionGate,
    dispose: () => {
      disposed = true;
      loop.dispose();
    },
  };
}
