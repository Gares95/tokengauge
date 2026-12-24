// The REAL CodexProbeRunner — the single place
// a `codex app-server` child process is spawned. It is constructed ONLY behind
// the nativeStatusProbe consent gate (extension.ts); the default profile never
// imports or invokes it (provably zero spawn).
//
// Spawn discipline (CodexAppServerProbe header contract, enforced here):
//   - fixed argv from request.args (exactly ['app-server']); shell:false.
//   - bounded explicit env allowlist from request.env (see
//     CodexAppServerProbe.buildEnv) — the full host env is NEVER passed through.
//   - hard timeout: a watchdog stays armed for the child's whole lifetime and
//     kills it after WATCHDOG_TIMEOUT_MULTIPLIER × request.timeoutMs, even if
//     the caller never calls kill().
//   - kill on EVERY settle path while the child runs — the probe calls kill()
//     in its finally; this runner also kills on spawn error.
//   - stderr is buffered (bounded) but NEVER surfaced into a result/diagnostic —
//     the probe's fail() funnel records rule-id-only.
//
// The exchange is newline-delimited JSON-RPC: writeLine appends one JSON object
// + '\n' to stdin; readResult resolves the `result` payload for a correlated id
// by scanning parsed stdout lines. Notifications / mismatched ids are ignored.

import { spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  CODEX_ERROR_REPLY,
  type CodexCliResolverLabel,
  type CodexCliResolverStage,
  type CodexProbeExchange,
  type CodexProbeRunRequest,
  type CodexProbeRunResult,
} from './CodexAppServerProbe';

// Bound the buffered stderr so a chatty child can never grow memory unbounded.
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_RESOLVER_OUTPUT_BYTES = 2048;
const SHELL_RESOLVE_COMMAND = 'command -v codex';
const USER_SHELL_RESOLVE_TIMEOUT_MS = 2_500;
const MAX_NVM_VERSION_CANDIDATES = 48;
// The probe awaits two sequential replies (initialize, then
// account/rateLimits/read), each bounded by request.timeoutMs. The watchdog is
// a backstop for a caller that never kills the child, so it allows that whole
// budget and never cuts short a slow but live exchange.
const WATCHDOG_TIMEOUT_MULTIPLIER = 2;
const CLEANUP_BOUND_MS = 2_000;
const CLEANUP_POLL_MS = 25;

export interface CodexSpawnDeps {
  readonly spawn: typeof import('node:child_process').spawn;
  readonly kill: (pid: number, signal: NodeJS.Signals | 0) => void;
}

export const DEFAULT_CODEX_SPAWN_DEPS: CodexSpawnDeps = Object.freeze({
  spawn,
  kill: (pid: number, signal: NodeJS.Signals | 0) => process.kill(pid, signal),
});

// `confirmed` only from observed evidence: on POSIX the leader's exit and the
// group probe answering ESRCH, on Windows the child's close. A signal sent is
// never evidence.
export type CodexChildCleanup = 'not_started' | 'pending' | 'confirmed' | 'unconfirmed';

export interface CodexChildObserver {
  // Once, on the app-server child's 'spawn' event: positive evidence that it
  // started. Never for the login-shell lookup.
  started?(): void;
  resolved?(label: CodexCliResolverLabel, stage: CodexCliResolverStage): void;
  cleanup(value: CodexChildCleanup): void;
}

// Cancellation (request.signal): every process start below re-checks the
// signal, so nothing is started once it has aborted; a child that finished
// starting after the abort is killed instead of returned; the call rejects
// with signal.reason.
export async function spawnCodexAppServerExchange(
  request: CodexProbeRunRequest,
  deps: CodexSpawnDeps = DEFAULT_CODEX_SPAWN_DEPS,
  observer?: CodexChildObserver,
): Promise<CodexProbeRunResult> {
  const fromPath = await spawnCodexAppServerProcess(
    'codex',
    'extension_path',
    'extension_path_found',
    'extension_path_not_found',
    request,
    deps,
    observer,
  );
  if (fromPath.found) {
    observer?.resolved?.('extension_path', 'extension_path_found');
    return keepUnlessAborted(fromPath, request.signal);
  }

  const resolved = await resolveCodexExecutableFromUserShell(request, deps);
  if (resolved !== null) {
    observer?.resolved?.(resolved.resolver, resolved.foundStage);
    const fromShell = await spawnCodexAppServerProcess(
      resolved.executable,
      resolved.resolver,
      resolved.foundStage,
      'user_shell_not_found',
      request,
      deps,
      observer,
    );
    if (fromShell.found) {
      return keepUnlessAborted(fromShell, request.signal);
    }
  }

  const userBin = resolveCodexExecutableFromCommonUserBins(request);
  if (userBin !== null) {
    observer?.resolved?.(userBin.resolver, userBin.foundStage);
    const fromUserBin = await spawnCodexAppServerProcess(
      userBin.executable,
      userBin.resolver,
      userBin.foundStage,
      'user_bin_not_found',
      request,
      deps,
      observer,
    );
    if (fromUserBin.found) {
      return keepUnlessAborted(fromUserBin, request.signal);
    }
  }

  const nvm = resolveCodexExecutableFromNvm(request);
  if (nvm !== null) {
    observer?.resolved?.(nvm.resolver, nvm.foundStage);
    const fromNvm = await spawnCodexAppServerProcess(
      nvm.executable,
      nvm.resolver,
      nvm.foundStage,
      'nvm_not_found',
      request,
      deps,
      observer,
    );
    if (fromNvm.found) {
      return keepUnlessAborted(fromNvm, request.signal);
    }
  }

  request.signal?.throwIfAborted();
  observer?.resolved?.('not_found', 'nvm_not_found');
  return notFoundResult('nvm_not_found');
}

function keepUnlessAborted(
  result: CodexProbeRunResult,
  signal: AbortSignal | undefined,
): CodexProbeRunResult {
  if (signal?.aborted) {
    result.kill();
    signal.throwIfAborted();
  }
  return result;
}

function spawnCodexAppServerProcess(
  executable: string,
  cliResolver: CodexCliResolverLabel,
  foundStage: CodexCliResolverStage,
  notFoundStage: CodexCliResolverStage,
  request: CodexProbeRunRequest,
  deps: CodexSpawnDeps,
  observer: CodexChildObserver | undefined,
): Promise<CodexProbeRunResult> {
  return new Promise<CodexProbeRunResult>((resolve, reject) => {
    // Never start codex for a cancelled probe.
    if (request.signal?.aborted) {
      reject(request.signal.reason);
      return;
    }
    let settled = false;
    let stderr = '';

    let child: ReturnType<typeof spawn>;
    try {
      child = deps.spawn(executable, [...request.args], {
        shell: false,
        env: { ...request.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        // A stable cwd (the user's home) — the ext host's default
        // cwd is unpredictable and codex app-server startup can be cwd-sensitive.
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
      });
    } catch {
      observer?.cleanup('not_started');
      resolve({
        found: false,
        cliResolver,
        cliResolverStage: notFoundStage,
        stderr: '',
        exchange: null,
        kill: () => {},
      });
      return;
    }

    const stdin = child.stdin;
    const stdout = child.stdout;
    let owned: 'running' | 'released' = 'running';
    let spawned = false;
    let leaderExited = false;
    let closed = false;

    const killChild = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone — nothing to do.
      }
    };

    // On POSIX the child leads a new process group that only this probe owns,
    // so ending the group also ends a launcher's native child. A process that
    // starts its own session leaves the group and is not reached.
    const endOwnedProcesses = (): void => {
      const group = ownedProcessGroup(child.pid);
      if (group === undefined) {
        killChild();
        return;
      }
      try {
        deps.kill(-group, 'SIGKILL');
      } catch (error) {
        // ESRCH: the group is already gone. Anything else ends the leader at least.
        if (errnoCode(error) !== 'ESRCH') killChild();
      }
    };

    const cleanupObserved = (group: number | undefined): boolean => {
      if (process.platform === 'win32') return closed;
      if (!leaderExited || group === undefined) return false;
      try {
        deps.kill(-group, 0);
        return false;
      } catch (error) {
        // macOS answers EPERM while only zombies remain, so EPERM keeps polling.
        return errnoCode(error) === 'ESRCH';
      }
    };

    // Runs on unref'd timers after the result path has moved on, and never
    // signals once it has reported.
    const checkCleanup = (): void => {
      const group = ownedProcessGroup(child.pid);
      const startedAt = performance.now();
      const poll = (): void => {
        if (cleanupObserved(group)) {
          observer?.cleanup('confirmed');
          return;
        }
        if (performance.now() - startedAt >= CLEANUP_BOUND_MS) {
          observer?.cleanup('unconfirmed');
          return;
        }
        const timer = setTimeout(poll, CLEANUP_POLL_MS);
        if (typeof timer.unref === 'function') timer.unref();
      };
      const first = setTimeout(poll, CLEANUP_POLL_MS);
      if (typeof first.unref === 'function') first.unref();
    };

    // Every terminal path (caller kill, abort, watchdog, spawn error, child
    // exit) goes through here, and only the first one acts.
    const release = (terminate: boolean): void => {
      if (owned === 'released') return;
      owned = 'released';
      clearTimeout(watchdog);
      request.signal?.removeEventListener('abort', onAbort);
      if (!spawned && child.pid === undefined) {
        observer?.cleanup('not_started');
        return;
      }
      if (terminate) {
        endOwnedProcesses();
      } else {
        rl.close();
        stdout?.destroy();
        child.stderr?.destroy();
      }
      if (stdin !== null) stdin.destroy();
      observer?.cleanup('pending');
      checkCleanup();
    };

    // libuv reaps the leader before it reports the exit, so once the exit is
    // reported its pid and group may no longer be ours: only triggers outside
    // that reap pass (abort, caller, watchdog, spawn error) ever terminate.
    const kill = (): void =>
      release(!leaderExited && child.exitCode === null && child.signalCode === null);

    // Hard watchdog: independent of the probe's per-call timeout, guarantees the
    // child cannot outlive the bounded exchange. It stays armed until the child
    // is killed or exits — resolving the run result on 'spawn' does NOT clear it.
    const watchdog = setTimeout(kill, Math.max(1, request.timeoutMs) * WATCHDOG_TIMEOUT_MULTIPLIER);
    if (typeof watchdog.unref === 'function') {
      watchdog.unref();
    }

    // Abort ends this probe's own processes and nothing else. kill() also removes
    // the listener, so a signal shared by every probe of a loop accumulates none.
    const onAbort = (): void => kill();
    request.signal?.addEventListener('abort', onAbort, { once: true });

    // Resolve the run result exactly once. `found:false` only on ENOENT.
    const settle = (result: CodexProbeRunResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    child.once('exit', () => {
      leaderExited = true;
    });
    child.once('close', () => {
      closed = true;
    });

    // Kept for the child's lifetime: a refused ChildProcess.kill is emitted as
    // 'error', which would otherwise be uncaught.
    child.on('error', () => {
      kill();
      settle({
        found: false,
        cliResolver,
        cliResolverStage: notFoundStage,
        stderr: '',
        exchange: null,
        kill,
      });
    });

    if (stdin === null || stdout === null) {
      kill();
      settle({
        found: true,
        cliResolver,
        cliResolverStage: foundStage,
        stderr: '',
        exchange: null,
        kill,
      });
      return;
    }

    // Writing to a child that already closed its stdin (exited or crashed)
    // fails asynchronously with EPIPE. Without a listener that stream 'error' is
    // an uncaught exception in the extension host. The probe already reports
    // the lost reply as a readResult timeout, so the error itself is dropped.
    stdin.on('error', () => {});

    if (child.stderr !== null) {
      child.stderr.on('data', (chunk: Buffer) => {
        // round 9: a stderr-seen marker (boolean only) — never the raw stderr text.
        request.onIo?.('stderr_chunk');
        if (stderr.length < MAX_STDERR_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - stderr.length);
        }
      });
    }

    // A RAW stdout-chunk marker, distinct from a parsed
    // line, so "child produced output at all" is separable from "we parsed a line".
    // No raw bytes cross — the listener only signals that a chunk arrived.
    stdout.on('data', () => request.onIo?.('stdout_chunk_received'));

    // Parsed stdout lines awaiting correlation. A readResult before its line
    // arrives parks a resolver keyed by id; a line for an unawaited id is queued.
    const pendingById = new Map<number, (value: unknown) => void>();
    const bufferedById = new Map<number, unknown>();

    const rl = createInterface({ input: stdout });
    rl.on('line', (line: string) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      request.onIo?.('stdout_line_received');
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return; // non-JSON banner / log line — ignore.
      }
      if (parsed === null || typeof parsed !== 'object') return;
      request.onIo?.('stdout_json_parsed');
      const record = parsed as { id?: unknown; result?: unknown; error?: unknown };
      if (typeof record.id !== 'number') {
        // A method/notification line (e.g. remoteControl/status/changed) — observed,
        // ignored for correlation. Marker only; no payload crosses.
        request.onIo?.('notification_received');
        return;
      }
      const id = record.id;
      // An error reply is passed on only as the fact that it was one; nothing
      // inside `error` is read.
      const payload =
        record.result === undefined && typeof record.error === 'object' && record.error !== null
          ? CODEX_ERROR_REPLY
          : record.result;
      request.onIo?.('response_matched');
      const waiter = pendingById.get(id);
      if (waiter !== undefined) {
        pendingById.delete(id);
        waiter(payload);
      } else {
        bufferedById.set(id, payload);
      }
    });

    const exchange: CodexProbeExchange = {
      writeLine: (obj: unknown): void => {
        if (owned === 'released') return;
        try {
          request.onIo?.('stdin_write_started');
          stdin.write(`${JSON.stringify(obj)}\n`);
          request.onIo?.('stdin_write_completed');
        } catch {
          // A write after the child died surfaces as a readResult timeout in the
          // probe — never a throw here (async EPIPE is absorbed by the stdin
          // 'error' listener above).
        }
      },
      readResult: (id: number): Promise<unknown> => {
        if (bufferedById.has(id)) {
          const value = bufferedById.get(id);
          bufferedById.delete(id);
          return Promise.resolve(value);
        }
        return new Promise<unknown>((resolveResult) => {
          pendingById.set(id, resolveResult);
        });
      },
    };

    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      // Report a sanitized exit BUCKET (never the raw code/signal)
      // so a no-output timeout can be told apart from a child that exited early
      // (wrong binary / startup error vs a genuine hang).
      request.onExit?.(
        signal !== null ? 'signal' : code === 0 ? 'zero' : code === null ? 'none' : 'nonzero',
      );
      kill();
    });

    child.once('spawn', () => {
      spawned = true;
      observer?.started?.();
      settle({ found: true, cliResolver, cliResolverStage: foundStage, stderr, exchange, kill });
    });
  });
}

function ownedProcessGroup(pid: number | undefined): number | undefined {
  if (process.platform === 'win32') return undefined;
  // Signalling -1 would reach every process of the user, and 0 the caller's own group.
  return pid !== undefined && Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function notFoundResult(cliResolverStage: CodexCliResolverStage): CodexProbeRunResult {
  return {
    found: false,
    cliResolver: 'not_found',
    cliResolverStage,
    stderr: '',
    exchange: null,
    kill: () => {},
  };
}

async function resolveCodexExecutableFromUserShell(
  request: CodexProbeRunRequest,
  deps: CodexSpawnDeps,
): Promise<ResolvedCodexExecutable | null> {
  const shellPath = validateUserShell(request.env.SHELL);
  if (shellPath === null) {
    return null;
  }
  // Never start the login-shell lookup for a cancelled probe.
  request.signal?.throwIfAborted();

  const args = shellArgsForResolver(shellPath);
  const timeoutMs = Math.max(1, Math.min(USER_SHELL_RESOLVE_TIMEOUT_MS, request.timeoutMs));
  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    let outputOverflow = false;

    let child: ReturnType<typeof spawn>;
    try {
      child = deps.spawn(shellPath, args, {
        shell: false,
        env: { ...request.env },
        stdio: ['ignore', 'pipe', 'ignore'],
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
      });
    } catch {
      resolve(null);
      return;
    }

    const kill = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone — nothing to do.
      }
    };

    const timer = setTimeout(() => {
      kill();
      settle(null);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    const settle = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      resolve(
        value === null
          ? null
          : { executable: value, resolver: 'user_shell', foundStage: 'user_shell_found' },
      );
    };

    // Abort ends the lookup at once: the shell is killed and no executable is
    // reported, so the caller's next abort check stops the whole chain.
    const onAbort = (): void => {
      kill();
      settle(null);
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    if (child.stdout === null) {
      kill();
      settle(null);
      return;
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length >= MAX_RESOLVER_OUTPUT_BYTES) {
        outputOverflow = true;
        kill();
        return;
      }
      const remaining = MAX_RESOLVER_OUTPUT_BYTES - output.length;
      const text = chunk.toString('utf8');
      output += text.slice(0, remaining);
      if (text.length > remaining) {
        outputOverflow = true;
        kill();
      }
    });

    child.on('error', () => {
      kill();
      settle(null);
    });

    child.once('close', (code: number | null) => {
      if (code !== 0 || outputOverflow) {
        settle(null);
        return;
      }
      settle(validateResolvedCodexExecutable(output));
    });
  });
}

function validateUserShell(raw: string | undefined): string | null {
  if (raw === undefined || raw.length === 0 || raw.length > 512) return null;
  if (raw.includes('\0') || /[\r\n]/.test(raw)) return null;
  if (!isAbsolute(raw)) return null;
  const base = stripKnownExecutableExtension(basename(raw).toLowerCase());
  if (!new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish']).has(base)) return null;
  return raw;
}

function shellArgsForResolver(shellPath: string): readonly string[] {
  const base = stripKnownExecutableExtension(basename(shellPath).toLowerCase());
  if (base === 'sh' || base === 'dash') {
    return ['-c', SHELL_RESOLVE_COMMAND];
  }
  return ['-lc', SHELL_RESOLVE_COMMAND];
}

function validateResolvedCodexExecutable(raw: string): string | null {
  if (raw.length === 0 || raw.length > MAX_RESOLVER_OUTPUT_BYTES) return null;
  if (raw.includes('\0')) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_RESOLVER_OUTPUT_BYTES) return null;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length !== 1) return null;
  const value = lines[0].trim();
  if (value.length === 0 || /[\r\n]/.test(value)) return null;
  if (!isAbsolute(value)) return null;
  if (!isCodexExecutableBasename(value)) return null;
  if (!isExecutableFile(value)) return null;
  return value;
}

function resolveCodexExecutableFromCommonUserBins(
  request: CodexProbeRunRequest,
): ResolvedCodexExecutable | null {
  const home = validateAbsolutePath(request.env.HOME);
  if (home === null) return null;
  const roots = [join(home, '.local', 'bin'), join(home, 'bin'), join(home, '.npm-global', 'bin')];
  for (const root of roots) {
    const candidate = join(root, 'codex');
    if (validateRootedCodexExecutable(candidate, root) !== null) {
      return { executable: candidate, resolver: 'user_bin', foundStage: 'user_bin_found' };
    }
  }
  return null;
}

function resolveCodexExecutableFromNvm(
  request: CodexProbeRunRequest,
): ResolvedCodexExecutable | null {
  const roots = nvmRoots(request.env);
  for (const root of roots) {
    const active = validateNvmActiveCandidate(root, request.env.NVM_BIN);
    if (active !== null) {
      return { executable: active, resolver: 'nvm', foundStage: 'nvm_found' };
    }

    const versionsRoot = join(root, 'versions', 'node');
    let entries: string[];
    try {
      entries = readdirSync(versionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .filter((name) => /^[A-Za-z0-9._-]{1,64}$/.test(name))
        .sort(compareNodeVersionDesc)
        .slice(0, MAX_NVM_VERSION_CANDIDATES);
    } catch {
      continue;
    }

    for (const versionDir of entries) {
      const candidate = join(versionsRoot, versionDir, 'bin', 'codex');
      if (validateRootedCodexExecutable(candidate, root) !== null) {
        return { executable: candidate, resolver: 'nvm', foundStage: 'nvm_found' };
      }
    }
  }
  return null;
}

interface ResolvedCodexExecutable {
  readonly executable: string;
  readonly resolver: CodexCliResolverLabel;
  readonly foundStage: CodexCliResolverStage;
}

function nvmRoots(env: Readonly<Record<string, string>>): readonly string[] {
  const out: string[] = [];
  const explicit = validateAbsolutePath(env.NVM_DIR);
  if (explicit !== null) out.push(resolve(explicit));
  const home = validateAbsolutePath(env.HOME);
  if (home !== null) out.push(resolve(home, '.nvm'));
  return Array.from(new Set(out));
}

function validateNvmActiveCandidate(root: string, nvmBin: string | undefined): string | null {
  const bin = validateAbsolutePath(nvmBin);
  if (bin === null) return null;
  return validateRootedCodexExecutable(join(bin, 'codex'), root);
}

function validateAbsolutePath(raw: string | undefined): string | null {
  if (raw === undefined || raw.length === 0 || raw.length > 1024) return null;
  if (raw.includes('\0') || /[\r\n]/.test(raw)) return null;
  if (!isAbsolute(raw)) return null;
  return raw;
}

function validateRootedCodexExecutable(candidate: string, root: string): string | null {
  if (!isCodexExecutableBasename(candidate)) return null;
  if (!isUnderRoot(candidate, root)) return null;
  if (!isExecutableFile(candidate)) return null;
  if (!realPathIsUnderRoot(candidate, root)) return null;
  return candidate;
}

function isExecutableFile(value: string): boolean {
  try {
    const stat = statSync(value);
    if (!stat.isFile()) return false;
    accessSync(value, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isUnderRoot(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel.length === 0 || (!rel.startsWith('..') && !isAbsolute(rel));
}

function realPathIsUnderRoot(candidate: string, root: string): boolean {
  try {
    const realCandidate = realpathSync(candidate);
    const realRoot = realpathSync(root);
    return isUnderRoot(realCandidate, realRoot);
  } catch {
    return false;
  }
}

function compareNodeVersionDesc(a: string, b: string): number {
  const parsedA = parseNodeVersion(a);
  const parsedB = parseNodeVersion(b);
  for (let i = 0; i < parsedA.length; i += 1) {
    const delta = parsedB[i] - parsedA[i];
    if (delta !== 0) return delta;
  }
  return b.localeCompare(a);
}

function parseNodeVersion(value: string): readonly number[] {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(value);
  if (match === null) return [0, 0, 0];
  return [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function isCodexExecutableBasename(value: string): boolean {
  const base = stripKnownExecutableExtension(basename(value).toLowerCase());
  return base === 'codex';
}

function stripKnownExecutableExtension(value: string): string {
  return value.replace(/\.(exe|cmd|bat|ps1)$/i, '');
}
