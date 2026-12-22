// The gated Codex probe run the cockpit loop invokes, shared by the extension
// and the tests so neither carries its own copy. The loop only calls it while
// the probe is effectively enabled; `signal` aborts when that loop is disposed
// (probe disabled, Codex card hidden, any cockpit setting changed, or
// deactivation): the probe then kills its child, sends nothing more, and
// rejects before the final markers are reported with a stale outcome.
//
// The extension reaches this module only through `import()`, and the runner
// module is imported inside the run, so spawn code stays out of activation.

import * as nodePath from 'node:path';
import type { SourceCandidate } from '../../core/cockpit/SourcePriorityResolver';
import {
  CodexAppServerProbe,
  type CodexCliResolverLabel,
  type CodexCliResolverStage,
  type CodexProbeDiagnosticLike,
} from './CodexAppServerProbe';
import {
  type CodexGatedProbeMarkers,
  type CodexGatedProbeResult,
  codexNativeStatusBlocked,
  probeCodexNativeStatusGated,
} from './CodexStatusSource';
import type { CodexSpawnDeps } from './spawnCodexAppServer';

export type CodexProbeCwdLabel = 'unset' | 'home' | 'codex_home' | 'configured';

export interface CodexProbeRunDeps {
  readonly probeEnabled: () => boolean;
  readonly extensionVersion: string;
  // The child's cwd; the user's home when absent.
  readonly cwd?: string;
  readonly homedir: () => string;
  readonly now: () => Date;
  readonly diagnostics: CodexProbeDiagnosticLike;
  readonly onSpawnAttempt: () => void;
  readonly onMarkers: (markers: CodexGatedProbeMarkers) => void;
  readonly onCliResolver: (resolver: CodexCliResolverLabel, stage: CodexCliResolverStage) => void;
  readonly onCwdLabel: (label: CodexProbeCwdLabel) => void;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly spawnDeps?: CodexSpawnDeps;
  readonly timeoutMs?: number;
}

function labelCodexProbeCwd(cwd: string, home: string): CodexProbeCwdLabel {
  const resolvedCwd = nodePath.resolve(cwd);
  const resolvedHome = nodePath.resolve(home);
  if (resolvedCwd === resolvedHome) return 'home';
  if (resolvedCwd === nodePath.resolve(nodePath.join(home, '.codex'))) return 'codex_home';
  return 'configured';
}

export function createCodexProbeRun(
  deps: CodexProbeRunDeps,
): (signal: AbortSignal) => Promise<readonly SourceCandidate[]> {
  return async (signal: AbortSignal) => {
    const probeEnabled = deps.probeEnabled();
    // Report the ATTEMPT immediately so Cockpit Diagnostics shows a probe is in
    // flight even while the (up to 15s) exchange is pending; the final stage
    // replaces it when probeCodexNativeStatusGated resolves.
    deps.onMarkers({
      stage: 'spawn_attempted',
      ioStage: 'none',
      sawStderr: false,
      stdoutChunks: 0,
      exitBucket: 'none',
    });
    deps.onCliResolver('not_found', 'nvm_not_found');
    const codexProbeCwd = deps.cwd ?? deps.homedir();
    deps.onCwdLabel(labelCodexProbeCwd(codexProbeCwd, deps.homedir()));
    let result: CodexGatedProbeResult;
    try {
      result = await probeCodexNativeStatusGated({
        signal,
        probeEnabled,
        probe: probeEnabled
          ? new CodexAppServerProbe({
              runner: async (request) => {
                deps.onSpawnAttempt();
                const runnerModule = await import('./spawnCodexAppServer.js');
                const runResult = await runnerModule.spawnCodexAppServerExchange(
                  request,
                  deps.spawnDeps ?? runnerModule.DEFAULT_CODEX_SPAWN_DEPS,
                );
                deps.onCliResolver(
                  runResult.cliResolver ?? 'not_found',
                  runResult.cliResolverStage ?? 'nvm_not_found',
                );
                return runResult;
              },
              extensionVersion: deps.extensionVersion,
              diagnostics: deps.diagnostics,
              // Spawn from a STABLE cwd (the user's home, where ~/.codex lives)
              // rather than the ext host's unpredictable default — codex
              // app-server startup can be cwd-sensitive.
              cwd: codexProbeCwd,
              hostEnv: deps.hostEnv,
              timeoutMs: deps.timeoutMs,
            })
          : undefined,
        now: deps.now,
      });
    } catch (error) {
      // Cancelled: the loop that asked for this probe is gone.
      if (signal.aborted) throw error;
      // Any other exception is a failed attempt, never a skipped poll.
      const blocked = codexNativeStatusBlocked('codex_probe_failed');
      return [
        {
          sourceTier: 'unknown',
          producedAtMs: deps.now().getTime(),
          scope: blocked.scope,
          unavailableReason: blocked.unavailableReason,
        },
      ];
    }
    deps.onMarkers({
      stage: result.stage,
      ioStage: result.ioStage,
      sawStderr: result.sawStderr,
      stdoutChunks: result.stdoutChunks,
      exitBucket: result.exitBucket,
    });

    // Only the raw probe outcome: the fresh valid codex_status_snapshot
    // candidate, or an unknown-tier blocker carrying the exact unavailable
    // reason. Retention runs per tick on the merged set (CockpitRuntime), so it
    // also covers the no-probe poll ticks.
    const emission: SourceCandidate = result.ok
      ? { ...result.candidate, producedAtMs: deps.now().getTime() }
      : {
          sourceTier: 'unknown',
          producedAtMs: deps.now().getTime(),
          scope: result.blocked.scope,
          unavailableReason: result.blocked.unavailableReason,
        };
    return [emission];
  };
}
