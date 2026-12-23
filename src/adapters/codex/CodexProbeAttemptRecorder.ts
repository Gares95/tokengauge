// What the latest Codex probe attempt actually did, for Cockpit Diagnostics and
// the Source Doctor. How an attempt ended (outcome) is kept apart from how far
// it got (stage), so a cancelled attempt never reads like a probe stuck at
// spawning. Each begin() starts a new generation; an older attempt's late
// events never overwrite a newer attempt's record.
//
// Type-only imports keep the probe and the runner out of activation, so the
// extension may import this module statically.

import type {
  CodexCliResolverLabel,
  CodexCliResolverStage,
  CodexProbeExitBucket,
  CodexProbeStage,
} from './CodexAppServerProbe';
import type { CodexGatedProbeMarkers } from './CodexStatusSource';
import type { CodexProbeCwdLabel } from './codexProbeRun';
import type { CodexChildCleanup } from './spawnCodexAppServer';

export type CodexProbeOutcome = 'never_run' | 'in_progress' | 'succeeded' | 'failed' | 'cancelled';

export type CodexPreviousResult = 'none' | 'succeeded' | 'failed';

export interface CodexProbeAttemptSnapshot extends CodexGatedProbeMarkers {
  readonly outcome: CodexProbeOutcome;
  readonly childCleanup: CodexChildCleanup;
  // The last completed attempt before this one.
  readonly previousResult: CodexPreviousResult;
  // Whole seconds; undefined without a previous result or when its time is
  // ahead of the clock.
  readonly previousResultAgeSeconds: number | undefined;
  readonly cliResolver: CodexCliResolverLabel | 'not_reached';
  readonly cliResolverStage: CodexCliResolverStage | 'not_reached';
  readonly cwdLabel: CodexProbeCwdLabel;
}

// Every method is a no-op unless this attempt is the latest one.
export interface CodexProbeAttempt {
  // Ignored after a final outcome.
  progress(markers: CodexGatedProbeMarkers): void;
  // Without markers the furthest markers recorded so far are kept.
  finish(outcome: 'succeeded' | 'failed', markers?: CodexGatedProbeMarkers): void;
  cancel(): void;
  // The app-server child's spawn event: the only evidence that it started.
  childStarted(): void;
  childExit(bucket: CodexProbeExitBucket): void;
  // Returns whether the value was recorded, i.e. this attempt is still the latest.
  cleanup(value: CodexChildCleanup): boolean;
  cliResolver(label: CodexCliResolverLabel, stage: CodexCliResolverStage): void;
  cwd(label: CodexProbeCwdLabel): void;
}

export interface CodexProbeAttemptRecorder {
  begin(): CodexProbeAttempt;
  snapshot(): CodexProbeAttemptSnapshot;
}

export interface CodexProbeAttemptRecorderOptions {
  readonly now: () => Date;
}

const STAGE_RANK: Readonly<Record<CodexProbeStage, number>> = {
  idle: 0,
  spawn_attempted: 1,
  cli_not_found: 1,
  no_stdio: 1,
  run_threw: 1,
  spawned: 2,
  initialize_sent: 3,
  initialize_received: 4,
  initialized_sent: 5,
  ratelimits_sent: 6,
  ratelimits_received: 7,
  parsed: 8,
  completed: 9,
};

const NEVER_RUN_MARKERS: CodexGatedProbeMarkers = {
  stage: 'idle',
  ioStage: 'none',
  sawStderr: false,
  stdoutChunks: 0,
  exitBucket: 'none',
};

const BEGIN_MARKERS: CodexGatedProbeMarkers = { ...NEVER_RUN_MARKERS, stage: 'spawn_attempted' };

export function createCodexProbeAttemptRecorder(
  options: CodexProbeAttemptRecorderOptions,
): CodexProbeAttemptRecorder {
  const { now } = options;
  let generation = 0;
  let markers: CodexGatedProbeMarkers = NEVER_RUN_MARKERS;
  let outcome: CodexProbeOutcome = 'never_run';
  let childCleanup: CodexChildCleanup = 'not_started';
  let started = false;
  let cliResolver: CodexCliResolverLabel | 'not_reached' = 'not_reached';
  let cliResolverStage: CodexCliResolverStage | 'not_reached' = 'not_reached';
  let cwdLabel: CodexProbeCwdLabel = 'unset';
  // When the latest attempt reached its final succeeded/failed outcome.
  let finishedAtMs: number | undefined;
  let previousResult: CodexPreviousResult = 'none';
  let previousAtMs: number | undefined;

  // A cancelled attempt never shows the stage it was starting: spawned only on
  // start evidence, idle when no app-server process is known to have started.
  const reportedStage = (): CodexProbeStage => {
    if (outcome !== 'cancelled' || markers.stage !== 'spawn_attempted') return markers.stage;
    return started ? 'spawned' : 'idle';
  };

  return {
    begin(): CodexProbeAttempt {
      if ((outcome === 'succeeded' || outcome === 'failed') && finishedAtMs !== undefined) {
        previousResult = outcome;
        previousAtMs = finishedAtMs;
      }
      generation += 1;
      const own = generation;
      markers = BEGIN_MARKERS;
      outcome = 'in_progress';
      childCleanup = 'not_started';
      started = false;
      cliResolver = 'not_reached';
      cliResolverStage = 'not_reached';
      cwdLabel = 'unset';
      finishedAtMs = undefined;
      const latest = (): boolean => own === generation;
      return {
        progress(next) {
          if (!latest() || outcome !== 'in_progress') return;
          const stage =
            STAGE_RANK[next.stage] >= STAGE_RANK[markers.stage] ? next.stage : markers.stage;
          markers = { ...next, stage };
        },
        finish(final, next) {
          if (!latest() || outcome !== 'in_progress') return;
          outcome = final;
          if (next !== undefined) markers = next;
          finishedAtMs = now().getTime();
        },
        cancel() {
          if (!latest() || outcome !== 'in_progress') return;
          outcome = 'cancelled';
        },
        childStarted() {
          if (!latest()) return;
          started = true;
        },
        childExit(bucket) {
          if (!latest()) return;
          markers = { ...markers, exitBucket: bucket };
        },
        cleanup(value) {
          if (!latest()) return false;
          childCleanup = value;
          return true;
        },
        cliResolver(label, stage) {
          if (!latest()) return;
          cliResolver = label;
          cliResolverStage = stage;
        },
        cwd(label) {
          if (!latest()) return;
          cwdLabel = label;
        },
      };
    },
    snapshot(): CodexProbeAttemptSnapshot {
      const nowMs = now().getTime();
      return {
        ...markers,
        stage: reportedStage(),
        outcome,
        childCleanup,
        previousResult,
        previousResultAgeSeconds:
          previousAtMs === undefined || previousAtMs > nowMs
            ? undefined
            : Math.round((nowMs - previousAtMs) / 1000),
        cliResolver,
        cliResolverStage,
        cwdLabel,
      };
    },
  };
}

// Closed labels, booleans and whole seconds only.
export function codexProbeDiagnosticsLines(snapshot: CodexProbeAttemptSnapshot): string[] {
  return [
    `- codex probe last stage: ${snapshot.stage}`,
    `- codex probe io stage: ${snapshot.ioStage}`,
    `- codex probe stderr seen: ${snapshot.sawStderr}`,
    `- codex probe stdout chunks: ${snapshot.stdoutChunks}`,
    `- codex probe child exit: ${snapshot.exitBucket}`,
    `- codex probe cwd: ${snapshot.cwdLabel}`,
    `- codex cli resolver: ${snapshot.cliResolver}`,
    `- codex cli resolver stage: ${snapshot.cliResolverStage}`,
    `- codex probe attempt outcome: ${snapshot.outcome}`,
    `- codex probe child cleanup: ${snapshot.childCleanup}`,
    `- codex probe previous completed result: ${snapshot.previousResult}`,
    `- codex probe previous completed age (s): ${snapshot.previousResultAgeSeconds ?? 'unknown'}`,
  ];
}
