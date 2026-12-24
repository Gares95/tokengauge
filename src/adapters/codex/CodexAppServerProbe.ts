// The Codex native
// status probe.
//
// A bounded, non-interactive `codex app-server` stdio JSON-RPC exchange,
// verified live on codex-cli 0.137.0: spawn → initialize →
// initialized → account/rateLimits/read → ALWAYS kill. This version recognizes
// the tested 5-hour and 7-day account-window response shapes independently,
// including the alternate rateLimitsByLimitId bucket shape, and maps any
// recognized window under sourceTier `codex_status_snapshot` at confidence
// 'medium' (the app-server protocol is flagged [experimental] — never 'high').
// Unknown bucket shapes are ignored when at least one known window is present; a
// response with no recognized window still fails closed instead of being
// guessed.
//
// Privacy + honesty invariants enforced here:
//   - The runner is an injectable seam. Tests inject a fake runner so the REAL
//     codex binary never executes in unit tests.
//   - spawn discipline: fixed argv ['app-server'], shell:false, a bounded
//     explicit env allowlist (buildEnv below — PATH plus the home/XDG/locale/
//     user vars codex needs to find its own config/credentials; NEVER the full
//     process env), hard ~15s timeout, kill on EVERY settle path
//     (success/failure/timeout/dispose).
//   - FORBIDDEN by construction (and asserted in tests): `account/read`, any
//     `thread/*` method, any read of `auth.json`, any long-lived daemon. The one
//     status call is `account/rateLimits/read`; the child lives only for the
//     exchange.
//   - Strict zod on consumed fields (tolerant of added keys via `.loose()`) plus
//     a windowDurationMins 300/10080 shape check before window assignment.
//     Any drift fails CLOSED to `codex_protocol_drift` — never a fabricated gauge.
//     Drift means a SUCCESS reply with an unrecognized shape. A JSON-RPC error
//     reply is a failed probe (`codex_probe_failed`): the runner passes only the
//     fact that it was an error, never its code, message or data.
//   - The initialize response can carry path-like fields (codexHome,
//     requestUserAgent). ONLY a sanitized version/userAgent fingerprint crosses
//     into the result; the raw initialize payload never reaches the result,
//     diagnostics, candidate, or any thrown error.
//   - Every failure funnels through one fail(reason) recording a rule-id-only
// diagnostic: stderr / Error.message NEVER surface.

import { z } from 'zod';
import type { AgentId, ProviderId } from '../../core/usage/NativeUsageTaxonomy';
import type { CodexGatedProbeMarkers } from './CodexStatusSource';

// ---------------------------------------------------------------------------
// Runner seam — the only place a process is spawned. The probe drives the
// JSON-RPC protocol over the exchange handle; the runner owns spawn/kill.
// ---------------------------------------------------------------------------

export interface CodexProbeRunRequest {
  // Fixed argv — exactly ['app-server']. No user-controlled arguments.
  readonly args: readonly string[];
  // Bounded explicit env allowlist (see CodexAppServerProbe.buildEnv). The full
  // host env never crosses.
  readonly env: Readonly<Record<string, string>>;
  // shell is ALWAYS false — no shell interpretation of argv.
  readonly shell: false;
  readonly timeoutMs: number;
  // Optional sanitized I/O event seam. The runner calls
  // it at child-process I/O milestones (stdin write, first stdout chunk, each line,
  // each parse, notification, stderr) so the probe can report WHERE a hang occurs.
  // Closed-set labels only — the runner NEVER passes raw output through it.
  readonly onIo?: (event: CodexProbeIoEvent) => void;
  // Explicit cwd for the child (ext host spawns from an unpredictable
  // cwd; codex startup can be cwd-sensitive). A dir path to the child — never stored.
  readonly cwd?: string;
  // Sanitized child-exit seam — a code/signal BUCKET so a no-output
  // timeout is distinguishable from a child that exited. Bucket only; no raw code.
  readonly onExit?: (bucket: CodexProbeExitBucket) => void;
  // Standard AbortSignal cancellation. Once aborted the runner starts no
  // further process (neither codex nor the login-shell lookup), kills the
  // children it started, and rejects with signal.reason.
  readonly signal?: AbortSignal;
}

// Child-exit outcome bucket (no raw code/signal value crosses).
export type CodexProbeExitBucket = 'none' | 'zero' | 'nonzero' | 'signal';

// The interactive stdio handle. `writeLine` writes one newline-delimited JSON-RPC
// object; `readResult` resolves the result payload for a correlated request id.
export interface CodexProbeExchange {
  writeLine(obj: unknown): void;
  readResult(id: number): Promise<unknown>;
}

// What readResult resolves for a JSON-RPC error reply. It carries no data: the
// error's code, message and data are never read.
export const CODEX_ERROR_REPLY: object = Object.freeze({});

export interface CodexProbeRunResult {
  // false when the binary could not be located (ENOENT / not on PATH).
  readonly found: boolean;
  // Sanitized executable resolver label. Never a raw path.
  readonly cliResolver?: CodexCliResolverLabel;
  // Sanitized resolver stage. Never a raw path.
  readonly cliResolverStage?: CodexCliResolverStage;
  readonly stderr: string;
  readonly exchange: CodexProbeExchange | null;
  // Terminates the child. Idempotent at the call site, but the probe invokes it
  // exactly once per run.
  kill(): void;
}

export type CodexProbeRunner = (request: CodexProbeRunRequest) => Promise<CodexProbeRunResult>;

export type CodexCliResolverLabel =
  | 'extension_path'
  | 'user_shell'
  | 'user_bin'
  | 'nvm'
  | 'configured'
  | 'not_found';

export type CodexCliResolverStage =
  | 'extension_path_found'
  | 'extension_path_not_found'
  | 'user_shell_found'
  | 'user_shell_not_found'
  | 'user_bin_found'
  | 'user_bin_not_found'
  | 'nvm_found'
  | 'nvm_not_found';

export interface CodexProbeDiagnosticLike {
  record(entry: {
    ruleId: string;
    status: string;
    severity: 'info' | 'warning' | 'error';
    details?: Readonly<Record<string, unknown>>;
  }): void;
}

export interface CodexAppServerProbeOptions {
  readonly runner: CodexProbeRunner;
  readonly extensionVersion: string;
  readonly now?: () => Date;
  readonly diagnostics?: CodexProbeDiagnosticLike;
  readonly timeoutMs?: number;
  // Explicit child cwd (the wiring passes the user's home dir).
  readonly cwd?: string;
  // The environment the allowlist reads from; tests pass a fixed map so the
  // child's environment never depends on the machine running them.
  readonly hostEnv?: NodeJS.ProcessEnv;
  // The current sanitized markers at each stage reached and each I/O event, so
  // a cancelled run, which returns no result, still tells how far it got.
  readonly onProgress?: (markers: CodexGatedProbeMarkers) => void;
}

// ---------------------------------------------------------------------------
// Strict boundary schema. Tolerant of
// added keys, strict on the fields we consume.
// ---------------------------------------------------------------------------

const RateLimitWindowSchema = z.object({
  usedPercent: z.number().int().min(0).max(100),
  windowDurationMins: z.number().int().positive().nullable().optional(),
  resetsAt: z.number().int().nonnegative().nullable().optional(),
});

const RateLimitBucketSchema = z
  .object({
    primary: RateLimitWindowSchema.nullable().optional(),
    secondary: RateLimitWindowSchema.nullable().optional(),
    planType: z.string().max(64).nullable().optional(),
    rateLimitReachedType: z.string().max(64).nullable().optional(),
  })
  .loose();

const RateLimitsByLimitIdSchema = z.record(z.string(), RateLimitBucketSchema).nullable().optional();

const CodexRateLimitsSchema = z
  .object({
    rateLimits: RateLimitBucketSchema.extend({
      rateLimitsByLimitId: RateLimitsByLimitIdSchema,
    })
      .loose()
      .nullable()
      .optional(),
    rateLimitsByLimitId: RateLimitsByLimitIdSchema,
  })
  .loose();

type RateLimitWindow = z.infer<typeof RateLimitWindowSchema>;
type RateLimitBucket = z.infer<typeof RateLimitBucketSchema>;
type CodexRateLimitsPayload = z.infer<typeof CodexRateLimitsSchema>;

// The known window durations. Codex has changed which windows appear for some
// plans; recognize each known duration independently and never fabricate an
// omitted one.
const PRIMARY_WINDOW_MINS = 300; // 5h
const SECONDARY_WINDOW_MINS = 10080; // weekly

// A cold `codex app-server` startup in WSL/Remote can be slower
// than a warm desktop spawn; 15s gives the first initialize/rateLimits round-trip
// headroom without hanging the cockpit (the watchdog still kills the child).
const DEFAULT_TIMEOUT_MS = 15_000;

export type CodexProbeReason =
  | 'codex_cli_not_found'
  | 'codex_probe_timeout'
  | 'codex_probe_failed'
  | 'codex_protocol_drift';

// A SANITIZED stage marker recording how far the JSON-RPC exchange
// got, so an installed-VSIX timeout is diagnosable WITHOUT raw payloads — e.g. a
// timeout at `initialize_sent` means the app-server never answered initialize
// (framing/protocol/auth), while `ratelimits_sent` means initialize succeeded but
// the status call hung. NEVER carries a path/account/session/stderr.
export type CodexProbeStage =
  | 'idle'
  | 'spawn_attempted'
  | 'cli_not_found'
  | 'no_stdio'
  | 'run_threw'
  | 'spawned'
  | 'initialize_sent'
  | 'initialize_received'
  | 'initialized_sent'
  | 'ratelimits_sent'
  | 'ratelimits_received'
  | 'parsed'
  | 'completed';

// GRANULAR child-process I/O markers reported by the
// runner seam, so a hang at `initialize_sent` is diagnosable WITHOUT raw output:
// no `stdout_chunk_received` ⇒ the child never flushed stdout to our pipe (non-TTY
// buffering / piped-stdin not read); chunk but no `stdout_line_received` ⇒ framing;
// `stdout_json_parsed` but no `response_matched` ⇒ correlation/shape. Closed-set
// labels + a stderr-seen boolean only — never raw stdout/stderr/payload.
export type CodexProbeIoStage =
  | 'none'
  | 'stdin_write_started'
  | 'stdin_write_completed'
  | 'stdout_chunk_received'
  | 'stdout_line_received'
  | 'stdout_json_parsed'
  | 'notification_received'
  | 'response_matched';

export type CodexProbeIoEvent = CodexProbeIoStage | 'stderr_chunk';

const IO_STAGE_RANK: Record<CodexProbeIoStage, number> = {
  none: 0,
  stdin_write_started: 1,
  stdin_write_completed: 2,
  stdout_chunk_received: 3,
  stdout_line_received: 4,
  stdout_json_parsed: 5,
  notification_received: 6,
  response_matched: 7,
};

export interface CodexProbeWindow {
  readonly usedPercent: number;
  readonly windowDurationMins: number;
  readonly resetsAt: number | null;
}

export type CodexProbeResult =
  | {
      readonly ok: true;
      // `primary` is the known 5-hour window, when present. `secondary` is the
      // known weekly window, when present. The Codex app-server field names are
      // not trusted for presence/ordering; assignment is by windowDurationMins.
      readonly primary?: CodexProbeWindow;
      readonly secondary?: CodexProbeWindow;
      readonly planType?: string;
      readonly rateLimitReachedType?: string;
      // Sanitized version/userAgent fingerprint — the ONLY initialize field that
      // crosses. Doubles as the protocol-drift fingerprint.
      readonly codexVersion: string;
      // Always 'completed' on success.
      readonly stage: CodexProbeStage;
      // round 9: furthest child-process I/O milestone + whether any stderr was seen.
      readonly ioStage: CodexProbeIoStage;
      readonly sawStderr: boolean;
      // round 12: count of raw stdout chunks + child-exit bucket (diagnose ext-host
      // runtime differences: 0 chunks + a child exit ⇒ wrong binary / startup error).
      readonly stdoutChunks: number;
      readonly exitBucket: CodexProbeExitBucket;
    }
  | {
      readonly ok: false;
      readonly reason: CodexProbeReason;
      // How far the exchange got before failing (diagnosable cause).
      readonly stage: CodexProbeStage;
      // round 9: furthest child-process I/O milestone + whether any stderr was seen.
      readonly ioStage: CodexProbeIoStage;
      readonly sawStderr: boolean;
      // round 12: count of raw stdout chunks + child-exit bucket (diagnose ext-host
      // runtime differences: 0 chunks + a child exit ⇒ wrong binary / startup error).
      readonly stdoutChunks: number;
      readonly exitBucket: CodexProbeExitBucket;
    };

// Sentinel a hung readResult rejects with when the hard timeout fires.
const TIMEOUT_SENTINEL = Symbol('codex-probe-timeout');

function fingerprintFromInitialize(initialize: unknown): string {
  // The initialize result carries path-like fields (codexHome, requestUserAgent).
  // ONLY userAgent crosses — bounded length, no path-like content.
  if (initialize !== null && typeof initialize === 'object') {
    const ua = (initialize as { userAgent?: unknown }).userAgent;
    if (typeof ua === 'string' && ua.length > 0) {
      return ua.slice(0, 128);
    }
  }
  return 'unknown';
}

export class CodexAppServerProbe {
  private readonly runner: CodexProbeRunner;
  private readonly extensionVersion: string;
  private readonly diagnostics?: CodexProbeDiagnosticLike;
  private readonly timeoutMs: number;
  private readonly cwd?: string;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly onProgress?: (markers: CodexGatedProbeMarkers) => void;

  public constructor(options: CodexAppServerProbeOptions) {
    this.runner = options.runner;
    this.extensionVersion = options.extensionVersion;
    this.diagnostics = options.diagnostics;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cwd = options.cwd;
    this.hostEnv = options.hostEnv ?? process.env;
    this.onProgress = options.onProgress;
  }

  // Cancellation follows standard AbortSignal semantics. Once `signal` aborts
  // (the refresh loop was disposed: probe disabled, Codex card hidden, a
  // cockpit setting changed, or the extension deactivated), run() starts
  // nothing, writes no further JSON-RPC request (so no account/rateLimits/read
  // goes out after consent is withdrawn), kills its child, and rejects with
  // signal.reason. Abort wins any same-tick race with a reply. Cancellation is
  // not a probe failure, so it records no diagnostic and yields no result. An
  // abort after run() has settled has no effect.
  public async run(signal?: AbortSignal): Promise<CodexProbeResult> {
    signal?.throwIfAborted();
    // round 9: track the furthest child-process I/O milestone + a stderr-seen flag,
    // updated by the runner via onIo. By closure, these reflect the latest I/O state
    // by the time run() settles (success/timeout) — diagnosable, never raw output.
    let ioStage: CodexProbeIoStage = 'none';
    let sawStderr = false;
    // round 12: count raw stdout chunks + capture the child-exit bucket.
    let stdoutChunks = 0;
    let exitBucket: CodexProbeExitBucket = 'none';
    // Track the furthest stage reached. On a timeout the current
    // value tells us WHERE the exchange hung (initialize vs rateLimits).
    let stage: CodexProbeStage = 'spawn_attempted';
    const progress = (): void => {
      this.onProgress?.({ stage, ioStage, sawStderr, stdoutChunks, exitBucket });
    };
    const reach = (next: CodexProbeStage): void => {
      stage = next;
      progress();
    };
    const onIo = (event: CodexProbeIoEvent): void => {
      if (event === 'stderr_chunk') {
        sawStderr = true;
        progress();
        return;
      }
      if (event === 'stdout_chunk_received') {
        stdoutChunks += 1;
      }
      if (IO_STAGE_RANK[event] > IO_STAGE_RANK[ioStage]) {
        ioStage = event;
      }
      progress();
    };

    const request: CodexProbeRunRequest = {
      args: ['app-server'],
      env: this.buildEnv(),
      shell: false,
      timeoutMs: this.timeoutMs,
      onIo,
      onExit: (bucket) => {
        exitBucket = bucket;
      },
      ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };

    progress();

    // Fold the live I/O markers into every failure result/diagnostic.
    const settleFail = (
      reason: CodexProbeReason,
      kill: (() => void) | undefined,
      st: CodexProbeStage,
    ): CodexProbeResult =>
      this.fail(reason, kill, st, ioStage, sawStderr, stdoutChunks, exitBucket);

    let run: CodexProbeRunResult;
    try {
      run = await this.runner(request);
    } catch {
      signal?.throwIfAborted();
      // A throwing runner is a run failure, never a crash. No stderr surfaces.
      return settleFail('codex_probe_failed', undefined, 'run_threw');
    }
    if (signal?.aborted) {
      // The child finished starting after cancellation: never drive it.
      run.kill();
      signal.throwIfAborted();
    }

    if (!run.found || run.exchange === null) {
      // The child may still need killing if it was spawned then reported missing.
      run.kill();
      if (!run.found) {
        return settleFail('codex_cli_not_found', undefined, 'cli_not_found');
      }
      return settleFail('codex_probe_failed', undefined, 'no_stdio');
    }
    reach('spawned');

    let killed = false;
    const killOnce = (): void => {
      if (!killed) {
        killed = true;
        run.kill();
      }
    };

    try {
      const exchange = run.exchange;
      // (1) initialize — capture the userAgent version fingerprint only.
      exchange.writeLine({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'tokengauge', version: this.extensionVersion } },
      });
      reach('initialize_sent');
      const initialize = await this.withTimeout(exchange.readResult(1), signal);
      reach('initialize_received');
      if (initialize === CODEX_ERROR_REPLY) {
        return settleFail('codex_probe_failed', killOnce, stage);
      }
      const codexVersion = fingerprintFromInitialize(initialize);

      // Never send the backend-touching status call once cancelled.
      signal?.throwIfAborted();
      // (2) initialized notification.
      exchange.writeLine({ jsonrpc: '2.0', method: 'initialized' });
      reach('initialized_sent');

      // (3) the ONE status call. NEVER account/read, NEVER thread/*.
      exchange.writeLine({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
      reach('ratelimits_sent');
      const rawRateLimits = await this.withTimeout(exchange.readResult(2), signal);
      reach('ratelimits_received');
      if (rawRateLimits === CODEX_ERROR_REPLY) {
        return settleFail('codex_probe_failed', killOnce, stage);
      }

      const parsed = CodexRateLimitsSchema.safeParse(rawRateLimits);
      if (!parsed.success) {
        return settleFail('codex_protocol_drift', killOnce, stage);
      }
      const windows = knownWindowsFromPayload(parsed.data);
      if (windows === null || (windows.primary === undefined && windows.secondary === undefined)) {
        return settleFail('codex_protocol_drift', killOnce, stage);
      }
      reach('parsed');

      killOnce();
      const planType = parsed.data.rateLimits?.planType;
      const rateLimitReachedType = parsed.data.rateLimits?.rateLimitReachedType;
      return {
        ok: true,
        ...(windows.primary !== undefined ? { primary: windows.primary } : {}),
        ...(windows.secondary !== undefined ? { secondary: windows.secondary } : {}),
        ...(typeof planType === 'string' ? { planType: planType.slice(0, 64) } : {}),
        ...(typeof rateLimitReachedType === 'string'
          ? { rateLimitReachedType: rateLimitReachedType.slice(0, 64) }
          : {}),
        codexVersion,
        stage: 'completed',
        ioStage,
        sawStderr,
        stdoutChunks,
        exitBucket,
      };
    } catch (error) {
      // Cancelled: `finally` kills the child; nothing is recorded or returned.
      signal?.throwIfAborted();
      if (error === TIMEOUT_SENTINEL) {
        // `stage` is the last step reached — initialize_sent (app-server never
        // answered initialize) or ratelimits_sent (initialize ok, status hung).
        return settleFail('codex_probe_timeout', killOnce, stage);
      }
      return settleFail('codex_probe_failed', killOnce, stage);
    } finally {
      killOnce();
    }
  }

  // Minimal, explicit env — the full host env is never spread in.
  // BUT `codex app-server` needs the user's home to locate its OWN
  // ~/.codex/auth.json + config: HOME (POSIX) / USERPROFILE (win32), and CODEX_HOME
  // when the user points codex elsewhere. Regression note: with PATH only,
  // the rateLimits call could not authenticate in WSL/Remote and the exchange hung →
  // codex_probe_timeout every time. These home vars are passed to the user's OWN
  // codex tool so it can find its own credentials; they are NEVER persisted,
  // displayed, or surfaced in any result/diagnostic/error (the rule-id-only fail
  // funnel + no-stderr discipline are unchanged). Still NOT the full host env.
  private buildEnv(): Record<string, string> {
    // A freshly-spawned codex app-server over a non-interactive
    // pipe needs more than PATH/HOME to start cleanly — the XDG_* dirs, locale, and
    // shell/user/term vars a full login shell provides (and that the WORKING
    // interactive test had, but our minimal spawn did not). Forward an explicit
    // ALLOWLIST (never the full host env) — each only when present. These go to the
    // user's OWN codex tool; they are never stored, displayed, or surfaced.
    const env: Record<string, string> = { PATH: this.hostEnv.PATH ?? '' };
    const forward = [
      'HOME',
      'CODEX_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
      'XDG_RUNTIME_DIR',
      'LANG',
      'LC_ALL',
      'LC_CTYPE',
      'SHELL',
      'USER',
      'LOGNAME',
      'TERM',
      'TMPDIR',
      'NVM_DIR',
      'NVM_BIN',
    ];
    if (process.platform === 'win32') {
      forward.push('USERPROFILE', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA');
    }
    for (const key of forward) {
      const value = this.hostEnv[key];
      if (value !== undefined) {
        env[key] = value;
      }
    }
    return env;
  }

  // Bound one reply by timeoutMs and stop waiting the moment `signal` aborts.
  // The first of reply / timeout / abort settles; the timer and the abort
  // listener are both removed, so a signal reused across every probe of a loop
  // accumulates no listeners.
  private withTimeout<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(TIMEOUT_SENTINEL);
      }, this.timeoutMs);
      // Don't keep the event loop alive solely for this timer.
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      p.then(
        (v) => {
          cleanup();
          resolve(v);
        },
        (e) => {
          cleanup();
          reject(e);
        },
      );
    });
  }

  // The single fail funnel — records a rule-id-only diagnostic (ruleId mirrors
  // the reason with dashes). NO stderr, NO Error.message ever crosses.
  private fail(
    reason: CodexProbeReason,
    kill: (() => void) | undefined,
    stage: CodexProbeStage,
    ioStage: CodexProbeIoStage,
    sawStderr: boolean,
    stdoutChunks: number,
    exitBucket: CodexProbeExitBucket,
  ): CodexProbeResult {
    kill?.();
    const ruleId = reason.replace(/_/g, '-');
    this.diagnostics?.record({
      ruleId,
      status: 'rejected',
      severity: 'warning',
      // Stage/ioStage/exitBucket are closed-set labels; sawStderr is
      // a boolean and stdoutChunks a count — no path/account/session/raw stdout/stderr
      // ever crosses.
      details: { source: 'codex-app-server', stage, ioStage, sawStderr, stdoutChunks, exitBucket },
    });
    return { ok: false, reason, stage, ioStage, sawStderr, stdoutChunks, exitBucket };
  }
}

interface KnownCodexWindows {
  readonly primary?: CodexProbeWindow;
  readonly secondary?: CodexProbeWindow;
}

function knownWindow(
  window: RateLimitWindow | null | undefined,
): { readonly kind: 'primary' | 'secondary'; readonly value: CodexProbeWindow } | undefined {
  if (window === null || window === undefined) return undefined;
  if (window.windowDurationMins === PRIMARY_WINDOW_MINS) {
    return {
      kind: 'primary',
      value: {
        usedPercent: window.usedPercent,
        windowDurationMins: PRIMARY_WINDOW_MINS,
        resetsAt: window.resetsAt ?? null,
      },
    };
  }
  if (window.windowDurationMins === SECONDARY_WINDOW_MINS) {
    return {
      kind: 'secondary',
      value: {
        usedPercent: window.usedPercent,
        windowDurationMins: SECONDARY_WINDOW_MINS,
        resetsAt: window.resetsAt ?? null,
      },
    };
  }
  return undefined;
}

// Map the app-server's two window slots by duration, not by required presence.
// Duplicate known durations are ambiguous and fail closed; unknown/future
// durations are ignored when a known 5h or weekly window is present.
function knownWindowsFrom(
  ...slots: readonly (RateLimitWindow | null | undefined)[]
): KnownCodexWindows | null {
  let primaryWindow: CodexProbeWindow | undefined;
  let secondaryWindow: CodexProbeWindow | undefined;
  for (const slot of slots) {
    const matched = knownWindow(slot);
    if (matched === undefined) continue;
    if (matched.kind === 'primary') {
      if (primaryWindow !== undefined) return null;
      primaryWindow = matched.value;
    } else {
      if (secondaryWindow !== undefined) return null;
      secondaryWindow = matched.value;
    }
  }
  return {
    ...(primaryWindow !== undefined ? { primary: primaryWindow } : {}),
    ...(secondaryWindow !== undefined ? { secondary: secondaryWindow } : {}),
  };
}

function hasKnownWindow(windows: KnownCodexWindows | null): windows is KnownCodexWindows {
  return windows !== null && (windows.primary !== undefined || windows.secondary !== undefined);
}

function knownWindowsFromBucket(
  bucket: RateLimitBucket | null | undefined,
): KnownCodexWindows | null {
  if (bucket === null || bucket === undefined) return {};
  return knownWindowsFrom(bucket.primary, bucket.secondary);
}

function bucketsFromLimitIdMap(
  byLimitId: Readonly<Record<string, RateLimitBucket>> | null | undefined,
): readonly RateLimitBucket[] {
  if (byLimitId === null || byLimitId === undefined) return [];
  // Bucket identifiers are deliberately ignored; they can be account/plan-shaped
  // implementation details and are never persisted or surfaced.
  return Object.values(byLimitId);
}

function knownWindowsFromBuckets(buckets: readonly RateLimitBucket[]): KnownCodexWindows | null {
  const slots: (RateLimitWindow | null | undefined)[] = [];
  for (const bucket of buckets) {
    slots.push(bucket.primary, bucket.secondary);
  }
  return knownWindowsFrom(...slots);
}

function knownWindowsFromPayload(payload: CodexRateLimitsPayload): KnownCodexWindows | null {
  const direct = knownWindowsFromBucket(payload.rateLimits);
  if (direct === null || hasKnownWindow(direct)) return direct;

  const nestedByLimitId = knownWindowsFromBuckets(
    bucketsFromLimitIdMap(payload.rateLimits?.rateLimitsByLimitId),
  );
  if (nestedByLimitId === null || hasKnownWindow(nestedByLimitId)) return nestedByLimitId;

  return knownWindowsFromBuckets(bucketsFromLimitIdMap(payload.rateLimitsByLimitId));
}

// ---------------------------------------------------------------------------
// Probe result → codex_status_snapshot SourceCandidate. The config.toml
// model/reasoning extractor below is intentionally inactive in shipped probe
// behavior for v1; it remains exported for bounded helper tests and future wiring
// only. Do not document config.toml as an active source unless runtime code calls
// the helper.
// ---------------------------------------------------------------------------

// Local structural mirror of SourcePriorityResolver.SourceCandidate's codex
// subset — imported as a type elsewhere; defined inline to avoid a hard import
// cycle in the value module.
export interface CodexStatusCandidate {
  readonly sourceTier: 'codex_status_snapshot';
  readonly producedAtMs: number;
  readonly scope: { readonly provider: ProviderId; readonly agent: AgentId };
  readonly confidence: 'medium';
  readonly session?: {
    readonly usedPct: number;
    readonly leftPct: number;
    readonly resetsAt?: string;
  };
  readonly weekly?: {
    readonly usedPct: number;
    readonly leftPct: number;
    readonly resetsAt?: string;
  };
  readonly agentVersion: string;
  readonly planType?: string;
  readonly model?: string;
  readonly reasoning?: string;
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, n));
}

function epochToIso(resetsAt: number | null): string | undefined {
  if (resetsAt === null) return undefined;
  return new Date(resetsAt * 1000).toISOString();
}

export interface MapCandidateExtras {
  readonly model?: string;
  readonly reasoning?: string;
}

// Map a successful probe result to a fully-shaped codex_status_snapshot
// candidate. context is intentionally ABSENT (no safe source per research Q5 —
// honest unavailable, never fabricated). thread/workspace/session identifiers are
// NEVER sourced from probe output.
export function mapProbeResultToCandidate(
  result: Extract<CodexProbeResult, { ok: true }>,
  now: () => Date,
  extras: MapCandidateExtras = {},
): CodexStatusCandidate {
  const session = result.primary !== undefined ? windowToField(result.primary) : undefined;
  const weekly = result.secondary !== undefined ? windowToField(result.secondary) : undefined;
  return {
    sourceTier: 'codex_status_snapshot',
    producedAtMs: now().getTime(),
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'medium',
    ...(session !== undefined ? { session } : {}),
    ...(weekly !== undefined ? { weekly } : {}),
    agentVersion: result.codexVersion,
    ...(result.planType !== undefined ? { planType: result.planType } : {}),
    ...(extras.model !== undefined ? { model: extras.model } : {}),
    ...(extras.reasoning !== undefined ? { reasoning: extras.reasoning } : {}),
  };
}

function windowToField(window: CodexProbeWindow): {
  usedPct: number;
  leftPct: number;
  resetsAt?: string;
} {
  const usedPct = clampPct(window.usedPercent);
  const leftPct = clampPct(100 - window.usedPercent);
  const resetsAt = epochToIso(window.resetsAt);
  return {
    usedPct,
    leftPct,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}
