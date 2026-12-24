// A fail-closed spawn for tests that drive the Codex app-server runner. The one
// program it starts on its own is `process.execPath` running a Node fixture from
// test/fixtures/codex; the requested file only selects the planned fixture.
// Anything unplanned is recorded as a violation and throws. The runner swallows
// a throwing spawn and moves on to the next lookup, so assertClean() in teardown
// is what turns a violation into a failed test.
//
// The only other starts are pass-through entries, and only the POSIX resolver
// tests listed in RESOLVER_PASS_THROUGH_TITLES may declare them: a file the
// test wrote inside its own temp root, or the approved system bash, each with
// fixed arguments and environment keys and checked by real path before it
// starts.

import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type {
  CodexProbeRunRequest,
  CodexProbeRunResult,
} from '../../src/adapters/codex/CodexAppServerProbe';
import {
  type CodexProbeAttempt,
  type CodexProbeAttemptRecorder,
  type CodexProbeAttemptSnapshot,
  createCodexProbeAttemptRecorder,
} from '../../src/adapters/codex/CodexProbeAttemptRecorder';
import {
  type CodexProbeRunDeps,
  createCodexProbeRun,
} from '../../src/adapters/codex/codexProbeRun';
import {
  type CodexChildCleanup,
  type CodexChildObserver,
  type CodexSpawnDeps,
  spawnCodexAppServerExchange,
} from '../../src/adapters/codex/spawnCodexAppServer';
import type { SourceCandidate } from '../../src/core/cockpit/SourcePriorityResolver';
import { findRepoRoot } from './repoRoot';

export type FakeAppServerBehaviour =
  | 'reply'
  | 'hang-initialize'
  | 'hang-ratelimits'
  | 'drift'
  | 'exit-early'
  | 'close-stdin'
  | 'stdin-deaf'
  | 'out-of-range-reset'
  | 'error-initialize'
  | 'error-ratelimits';

// The canary the `error-*` fakes put in their error message and data.
export const FAKE_ERROR_REPLY_CANARY = 'TG-CANARY-ERRREPLY-401';

export type FakeLauncherMode = 'wait' | 'exit-first' | 'deaf-child';

export type FakeShellBehaviour = `print ${string}` | 'empty' | 'invalid' | 'hang';

// One rate-limit window of a `reply` fake: used percent and reset, in epoch seconds.
export interface FakeReplyWindow {
  readonly usedPercent: number;
  readonly resetsAt: number;
}

// The windows a `reply` fake answers with instead of the fixture's; a window
// left out is omitted from the reply.
export interface FakeReply {
  readonly primary?: FakeReplyWindow;
  readonly secondary?: FakeReplyWindow;
}

export interface PlannedAppServer {
  readonly kind: 'app-server';
  readonly behaviour: FakeAppServerBehaviour;
  // Only with `reply`.
  readonly reply?: FakeReply;
  // The fake keeps running after its stdin ends, until the harness stops it.
  readonly keepAliveAfterInput?: boolean;
}

export interface PlannedLauncher {
  readonly kind: 'launcher';
  readonly mode: FakeLauncherMode;
  readonly childBehaviour: FakeAppServerBehaviour;
}

export interface PlannedMissing {
  readonly kind: 'enoent';
}

export type PlannedStart = PlannedAppServer | PlannedLauncher | PlannedMissing;

export interface PlannedShell {
  readonly path: string;
  readonly behaviour: FakeShellBehaviour;
}

export interface PassThroughEntry {
  // The exact absolute path the runner requests; never a pattern, never bare `codex`.
  readonly path: string;
  // `temp-root`: a regular file the test wrote inside its own temp root.
  // `system-shell`: one of APPROVED_SHELLS.
  readonly source: 'temp-root' | 'system-shell';
  // Which runner start this is, which fixes the stdio the runner must pass.
  readonly role: 'app-server' | 'login-shell';
  readonly args: readonly string[];
  // Exactly the environment keys the runner passes for this start.
  readonly envKeys: readonly string[];
}

export interface GuardPlan {
  // What a request for exactly `codex` with `['app-server']` becomes.
  readonly codex?: PlannedStart;
  // Instead of `codex`: what each successive request for exactly `codex`
  // becomes, in order. A request past the end is refused.
  readonly codexStarts?: readonly PlannedStart[];
  // Absolute app-server paths inside the root, as a resolver would find them.
  readonly paths?: Readonly<Record<string, PlannedStart>>;
  readonly shell?: PlannedShell;
  readonly passThrough?: readonly PassThroughEntry[];
}

export type StartMapping =
  | 'fake-app-server'
  | 'fake-launcher'
  | 'fake-login-shell'
  | 'enoent'
  | 'pass-through';

export interface GuardedStart {
  readonly requested: string;
  readonly mapped: StartMapping;
}

// One call of a started child's kill method. Succeeded means kill() returned
// true; false or a throw is a failed request. A successful request is not an
// exit: the child counts as closed only once it emits 'close'.
export interface TerminationRequest {
  readonly succeeded: boolean;
  // Bytes in the child's log when the request was made (0 without a log).
  readonly logBytes: number;
}

// One call of the runner's `kill` dependency (`deps`) or of a started child's
// kill method (`child`). `outcome` is `delivered`, the errno code thrown, or
// `refused` when the target was not an owned child or its group.
export interface GuardedSignal {
  readonly target: number;
  readonly signal: NodeJS.Signals | number | undefined;
  readonly via: 'deps' | 'child';
  readonly outcome: string;
}

export interface GuardedChild {
  readonly child: childProcess.ChildProcess;
  // The pid Node reported at spawn, kept even when a test forces child.pid.
  readonly pid: number | undefined;
  // The `detached` value the runner asked for.
  readonly detached: boolean | undefined;
  readonly mapped: StartMapping;
  readonly requested: string;
  // The environment handed to the real spawn (the runner's plus the fake's own keys).
  readonly env: Readonly<Record<string, string>>;
  // Empty for a pass-through start, which keeps no log.
  readonly logPath: string;
  readonly closed: Promise<void>;
  readonly isClosed: () => boolean;
  readonly terminationRequests: readonly TerminationRequest[];
  readonly hasExited: () => boolean;
  // Calls of child.stdin.write, counted from the spawn on.
  readonly stdinWrites: () => number;
}

export interface GuardedSpawn {
  readonly root: string;
  readonly spawn: typeof childProcess.spawn;
  // The runner's `kill` dependency: only an owned child's pid or the group it
  // leads is ever signalled; any other target is refused before delivery.
  readonly kill: CodexSpawnDeps['kill'];
  readonly signals: GuardedSignal[];
  readonly starts: GuardedStart[];
  readonly violations: string[];
  readonly children: GuardedChild[];
  assertClean(): void;
  waitForChildrenClosed(boundMs?: number): Promise<void>;
  killRemaining(): void;
  // Teardown: ends every native child a fake launcher logged through the
  // fixture's stop file, never a signal, and waits for it under a bound.
  stopNativeChildren(boundMs?: number): Promise<void>;
}

export interface GuardedSpawnOptions {
  readonly root: string;
  readonly plan: GuardPlan;
  readonly allowedEnvKeys: readonly string[];
  // The cwd every start must carry; defaults to the root.
  readonly cwd?: string;
  // Test-only signalling failures: an errno code to throw instead of
  // delivering the runner's signal to that target.
  readonly killFault?: (target: number, signal: NodeJS.Signals | 0) => string | undefined;
  // Test-only: the pid the runner sees on every started fixture.
  readonly forcedPid?: { readonly value: number | undefined };
  // Test-only: answer the runner's null-signal check of that target as present
  // without calling process.kill, as a reused group number would.
  readonly nullSignalPresent?: (target: number) => boolean;
  // Test-only: when true, a started child's kill method delivers nothing and
  // returns false, as a refused termination does. Teardown still ends it.
  readonly childKillFault?: (pid: number, signal: NodeJS.Signals | number | undefined) => boolean;
}

// An absolute path no plan can name: the self-tests use it to prove that an
// unplanned start is refused.
export const UNPLANNED_ABSOLUTE_PATH =
  process.platform === 'win32' ? 'C:\\Windows\\System32\\where.exe' : '/usr/bin/env';

// The POSIX-only resolver tests of spawnCodexAppServer-stdio.test.ts, the only
// tests that may declare pass-through entries.
export const RESOLVER_PASS_THROUGH_TITLES: readonly string[] = [
  'Extension PATH finds Codex before invoking the shell resolver',
  'Extension PATH missing Codex but user shell resolver finds Codex',
  'shell resolver empty result returns not_found without fake I/O',
  'shell resolver invalid result returns not_found without fake I/O',
  'shell resolver timeout result returns not_found without fake I/O',
  'NativeStatusProbe=true shell-resolved Codex proceeds to app-server probe',
  'NVM fallback finds Codex under HOME .nvm',
  'NVM_DIR is respected when present',
  'Multiple NVM candidates are bounded and latest-version deterministic',
  'NVM non-executable candidate is rejected',
  'NVM basename mismatch is rejected',
  'NVM candidate escaping the NVM root is rejected',
  'NVM resolver does not include raw paths in its result surface',
  'NativeStatusProbe=true NVM-resolved Codex proceeds to app-server probe',
];

export const APPROVED_SHELLS: readonly string[] = ['/bin/bash', '/usr/bin/bash'];

// Pass-through needs a POSIX shell and executable bits; on Windows every
// pass-through start is refused.
export const POSIX_PASS_THROUGH = process.platform !== 'win32';

// The runner starts the app-server as the leader of its own process group on
// POSIX and signals that group; Windows has no process groups.
export const OWNS_PROCESS_GROUPS = process.platform !== 'win32';

// A write to a fake that closed its stdin fails through the pipe error on Linux
// and macOS; on Windows CI it has completed without one, for a reason not
// established, so the real pipe-error path is not exercised there.
export const CLOSED_STDIN_WRITE_FAILS = process.platform !== 'win32';

// Only Linux has kept an early-exiting fake launcher's native child running;
// on macOS CI it ended by itself, so there the outcome follows what was seen.
export const LAUNCHER_SURVIVOR_GUARANTEED = process.platform === 'linux';

export interface ExistenceObservation {
  readonly atMs: number;
  readonly present: boolean;
}

// The cleanup report a leftover process must produce, from a test's own
// existence checks: confirmed only when the latest check made at or before the
// report, and before the harness's own stop-file teardown, found it gone.
export function expectedEarlyExitCleanup(
  observations: readonly ExistenceObservation[],
  reportAtMs: number | undefined,
  teardownAtMs: number,
): 'confirmed' | 'unconfirmed' {
  if (reportAtMs === undefined || reportAtMs >= teardownAtMs) return 'unconfirmed';
  const before = observations.filter((seen) => seen.atMs <= reportAtMs && seen.atMs < teardownAtMs);
  const latest = before.reduce<ExistenceObservation | undefined>(
    (last, seen) => (last === undefined || seen.atMs >= last.atMs ? seen : last),
    undefined,
  );
  return latest !== undefined && !latest.present ? 'confirmed' : 'unconfirmed';
}

// Only an app-server start on POSIX leads its own process group (`true`). On
// Windows the runner passes the default (`false`), which may also be absent,
// never `true`. The login-shell lookup never passes the option at all.
export function detachedOptionAllowed(
  role: PassThroughEntry['role'],
  ownsProcessGroups: boolean,
  options: childProcess.SpawnOptions,
): boolean {
  const detached = Object.hasOwn(options, 'detached') ? options.detached : undefined;
  if (role === 'login-shell') return detached === undefined;
  return ownsProcessGroups ? detached === true : detached !== true;
}

// The options the runner passes for an app-server start, for tests that start
// a fake themselves.
export function appServerSpawnOptions(
  root: string,
  env: Readonly<Record<string, string>>,
): childProcess.SpawnOptions {
  return {
    shell: false,
    env: { ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(OWNS_PROCESS_GROUPS ? { detached: true } : {}),
    cwd: root,
  };
}

// The runner's evidence for `confirmed`, as the guard saw it: on POSIX the
// leader exited and the last group probe answered ESRCH; on Windows the child
// closed.
export function cleanupEvidenceSeen(guard: GuardedSpawn, entry: GuardedChild): boolean {
  if (!OWNS_PROCESS_GROUPS) return entry.isClosed();
  if (!entry.hasExited() || entry.pid === undefined) return false;
  const group = -entry.pid;
  const probes = guard.signals.filter((call) => call.target === group && call.signal === 0);
  return probes.at(-1)?.outcome === 'ESRCH';
}

// Signals the runner sent to end a child (probes with signal 0 excluded).
export function terminationSignals(guard: GuardedSpawn): GuardedSignal[] {
  return guard.signals.filter((call) => call.signal !== 0);
}

const startCounts = new Map<string, number>();
let currentTest: string | undefined;

// Guarded starts per test title, set through setCurrentTest() in `setup`.
export const startRegistry: ReadonlyMap<string, number> = startCounts;

export function setCurrentTest(title: string | undefined): void {
  currentTest = title;
}

export function fakeShellPath(dir: string): string {
  return path.join(dir, process.platform === 'win32' ? 'bash.exe' : 'bash');
}

export function fakeCodexPath(dir: string): string {
  return path.join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
}

export function runGuardedExchange(
  request: CodexProbeRunRequest,
  guard: GuardedSpawn,
  observer?: CodexChildObserver,
): Promise<CodexProbeRunResult> {
  return spawnCodexAppServerExchange(request, { spawn: guard.spawn, kill: guard.kill }, observer);
}

type GuardFixedDeps = 'spawnDeps' | 'hostEnv' | 'homedir' | 'cwd';

// The production probe run, always through the guarded spawn with an
// environment and home inside the guard's temp root; overrides can never
// replace the spawn, the environment or the home. Each run gets its own attempt
// recorder unless the test passes one.
export function createGuardedProbeRun(
  guard: GuardedSpawn,
  overrides: Partial<Omit<CodexProbeRunDeps, GuardFixedDeps>> = {},
): (signal: AbortSignal) => Promise<readonly SourceCandidate[]> {
  return createCodexProbeRun({
    probeEnabled: () => true,
    extensionVersion: '1.2.3',
    now: () => new Date(),
    diagnostics: { record: () => {} },
    onSpawnAttempt: () => {},
    recorder: createCodexProbeAttemptRecorder({ now: () => new Date() }),
    ...overrides,
    homedir: () => guard.root,
    hostEnv: { PATH: guard.root, HOME: guard.root, SHELL: fakeShellPath(guard.root) },
    spawnDeps: { spawn: guard.spawn, kill: guard.kill },
  });
}

// One call the production orchestrator or child observer made on an attempt.
export interface RecordedAttemptCall {
  // 1-based, in begin order.
  readonly attempt: number;
  // The newest attempt when the call was made.
  readonly latest: number;
  readonly method: 'begin' | keyof CodexProbeAttempt;
  readonly value?: string;
  // What the real cleanup() returned.
  readonly recorded?: boolean;
  readonly before: CodexProbeAttemptSnapshot;
  readonly after: CodexProbeAttemptSnapshot;
}

export interface RecordingAttemptRecorder extends CodexProbeAttemptRecorder {
  readonly calls: readonly RecordedAttemptCall[];
  begun(): number;
  // Every cleanup value the attempt's observer reported, recorded or not.
  cleanupReports(attempt: number): CodexChildCleanup[];
  childStarted(attempt: number): boolean;
}

// Wraps the production recorder without deciding anything: every call goes to
// the real attempt, whose result is returned unchanged, so generation ownership
// alone decides what is recorded. It only notes the calls the production code
// makes; `onCall` runs after each one.
export function recordAttemptCalls(
  real: CodexProbeAttemptRecorder,
  onCall: (call: RecordedAttemptCall) => void = () => {},
): RecordingAttemptRecorder {
  const calls: RecordedAttemptCall[] = [];
  let begun = 0;
  return {
    calls,
    begun: () => begun,
    cleanupReports: (attempt) =>
      calls.flatMap((call) =>
        call.attempt === attempt && call.method === 'cleanup'
          ? [call.value as CodexChildCleanup]
          : [],
      ),
    childStarted: (attempt) =>
      calls.some((call) => call.attempt === attempt && call.method === 'childStarted'),
    snapshot: () => real.snapshot(),
    begin(): CodexProbeAttempt {
      const before = real.snapshot();
      const attempt = real.begin();
      begun += 1;
      const index = begun;
      const note = (
        method: RecordedAttemptCall['method'],
        callBefore: CodexProbeAttemptSnapshot,
        extra: Pick<RecordedAttemptCall, 'value' | 'recorded'> = {},
      ): void => {
        const call = {
          attempt: index,
          latest: begun,
          method,
          ...extra,
          before: callBefore,
          after: real.snapshot(),
        };
        calls.push(call);
        onCall(call);
      };
      note('begin', before);
      return {
        progress(markers) {
          const callBefore = real.snapshot();
          attempt.progress(markers);
          note('progress', callBefore, { value: markers.stage });
        },
        finish(outcome, markers) {
          const callBefore = real.snapshot();
          attempt.finish(outcome, markers);
          note('finish', callBefore, { value: outcome });
        },
        cancel() {
          const callBefore = real.snapshot();
          attempt.cancel();
          note('cancel', callBefore);
        },
        childStarted() {
          const callBefore = real.snapshot();
          attempt.childStarted();
          note('childStarted', callBefore);
        },
        childExit(bucket) {
          const callBefore = real.snapshot();
          attempt.childExit(bucket);
          note('childExit', callBefore, { value: bucket });
        },
        cleanup(value) {
          const callBefore = real.snapshot();
          const recorded = attempt.cleanup(value);
          note('cleanup', callBefore, { value, recorded });
          return recorded;
        },
        cliResolver(label, stage) {
          const callBefore = real.snapshot();
          attempt.cliResolver(label, stage);
          note('cliResolver', callBefore, { value: label });
        },
        cwd(label) {
          const callBefore = real.snapshot();
          attempt.cwd(label);
          note('cwd', callBefore, { value: label });
        },
      };
    },
  };
}

interface CheckedOptions {
  readonly options: childProcess.SpawnOptions;
  readonly env: Record<string, string>;
}

const OPTION_KEYS = new Set(['shell', 'env', 'stdio', 'cwd', 'detached']);
const APP_SERVER_STDIO = ['pipe', 'pipe', 'pipe'];
const SHELL_STDIO = ['ignore', 'pipe', 'ignore'];

function fixturePath(name: string): string {
  return path.join(findRepoRoot(), 'test', 'fixtures', 'codex', name);
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function replyArgs(reply: FakeReply | undefined): string[] {
  const args: string[] = [];
  for (const name of ['primary', 'secondary'] as const) {
    const window = reply?.[name];
    if (window !== undefined) args.push(name, String(window.usedPercent), String(window.resetsAt));
  }
  return args;
}

function writePlaceholder(file: string): void {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function sameList(actual: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index])
  );
}

function missingExecutable(command: string, args: readonly string[]): childProcess.ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: (): boolean => false,
  });
  const error = Object.assign(new Error(`spawn ${command} ENOENT`), {
    code: 'ENOENT',
    errno: -2,
    syscall: `spawn ${command}`,
    path: command,
    spawnargs: [...args],
  });
  // As Node reports a missing executable: an asynchronous 'error', then 'close'.
  process.nextTick(() => {
    child.emit('error', error);
    child.stdin.destroy();
    child.stdout.end();
    child.stderr.end();
    child.emit('close', -2, null);
  });
  return child as unknown as childProcess.ChildProcess;
}

// Declaration-time checks. A refused entry is recorded as a violation and
// dropped, so a later start of its path is refused as unplanned.
function acceptedPassThrough(
  entries: readonly PassThroughEntry[],
  root: string,
  owner: string | undefined,
  violations: string[],
): readonly PassThroughEntry[] {
  if (entries.length === 0) return [];
  if (owner === undefined || !RESOLVER_PASS_THROUGH_TITLES.includes(owner)) {
    violations.push(`pass-through declared outside the listed resolver tests: ${owner ?? '-'}`);
    return [];
  }
  return entries.filter((entry) => {
    if (entry.path === 'codex' || !path.isAbsolute(entry.path)) {
      violations.push(`${entry.path}: bare codex or a relative path is never pass-through`);
      return false;
    }
    if (entry.source === 'system-shell') {
      if (!APPROVED_SHELLS.includes(entry.path) || entry.role !== 'login-shell') {
        violations.push(`${entry.path}: not the approved shell`);
        return false;
      }
      return true;
    }
    if (!isInside(root, entry.path)) {
      violations.push(`${entry.path}: pass-through file outside the test root`);
      return false;
    }
    return true;
  });
}

function logSize(logPath: string): number {
  if (logPath === '') return 0;
  return fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
}

function realPathOrUndefined(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

function logLinesOf(logPath: string): string[] {
  if (logPath === '' || !fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
}

// An existence check only: it delivers nothing, and a reused pid can only make
// teardown wait and fail, never reach another process.
function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function pollUntil(condition: () => boolean, boundMs: number): Promise<boolean> {
  const deadline = performance.now() + boundMs;
  while (!condition() && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

export function createGuardedSpawn(options: GuardedSpawnOptions): GuardedSpawn {
  const { root, plan } = options;
  const expectedCwd = options.cwd ?? root;
  const allowedEnvKeys = new Set(options.allowedEnvKeys);
  const starts: GuardedStart[] = [];
  const violations: string[] = [];
  const children: GuardedChild[] = [];
  const signals: GuardedSignal[] = [];
  const unwrappedKill = new Map<childProcess.ChildProcess, (signal: NodeJS.Signals) => boolean>();
  const passThrough = acceptedPassThrough(plan.passThrough ?? [], root, currentTest, violations);
  if (plan.codex !== undefined && plan.codexStarts !== undefined) {
    throw new Error('guarded spawn: plan both codex and codexStarts');
  }
  const planned = [plan.codex, ...(plan.codexStarts ?? []), ...Object.values(plan.paths ?? {})];
  for (const entry of planned) {
    if (entry?.kind === 'app-server' && entry.reply !== undefined && entry.behaviour !== 'reply') {
      throw new Error(`guarded spawn: reply windows planned for ${entry.behaviour}`);
    }
  }
  let codexRequests = 0;

  for (const file of Object.keys(plan.paths ?? {})) {
    if (!path.isAbsolute(file) || !isInside(root, file)) {
      throw new Error(`guarded spawn: planned path outside the test root: ${file}`);
    }
    writePlaceholder(file);
  }
  if (plan.shell !== undefined) {
    if (!path.isAbsolute(plan.shell.path) || !isInside(root, plan.shell.path)) {
      throw new Error(`guarded spawn: planned shell outside the test root: ${plan.shell.path}`);
    }
    writePlaceholder(plan.shell.path);
  }

  const refuse = (problem: string): never => {
    violations.push(problem);
    throw new Error(`guarded spawn refused: ${problem}`);
  };

  const checkOptions = (
    command: string,
    spawnOptions: childProcess.SpawnOptions | undefined,
    role: PassThroughEntry['role'],
  ): CheckedOptions => {
    if (spawnOptions === undefined) return refuse(`${command}: no spawn options`);
    for (const key of Object.keys(spawnOptions)) {
      if (!OPTION_KEYS.has(key)) refuse(`${command}: unexpected option ${key}`);
    }
    if (!detachedOptionAllowed(role, OWNS_PROCESS_GROUPS, spawnOptions)) {
      refuse(`${command}: unexpected option detached`);
    }
    if (spawnOptions.shell !== false) refuse(`${command}: shell is not false`);
    const stdio = role === 'app-server' ? APP_SERVER_STDIO : SHELL_STDIO;
    if (!sameList(spawnOptions.stdio, stdio)) refuse(`${command}: unexpected stdio`);
    if (spawnOptions.cwd !== expectedCwd) refuse(`${command}: unexpected cwd`);
    if (spawnOptions.env === undefined) return refuse(`${command}: no env`);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(spawnOptions.env)) {
      if (key === 'ELECTRON_RUN_AS_NODE') refuse(`${command}: runner env sets ${key}`);
      if (!allowedEnvKeys.has(key)) refuse(`${command}: env key outside the allowlist: ${key}`);
      if (value !== undefined) env[key] = value;
    }
    return { options: spawnOptions, env };
  };

  const countStart = (requested: string, mapped: StartMapping): void => {
    starts.push({ requested, mapped });
    if (currentTest !== undefined) {
      startCounts.set(currentTest, (startCounts.get(currentTest) ?? 0) + 1);
    }
  };

  const track = (
    child: childProcess.ChildProcess,
    requested: string,
    mapped: Exclude<StartMapping, 'enoent'>,
    checked: CheckedOptions,
    env: Readonly<Record<string, string>>,
    logPath: string,
  ): childProcess.ChildProcess => {
    const pid = child.pid;
    if (options.forcedPid !== undefined) {
      Object.defineProperty(child, 'pid', { value: options.forcedPid.value, configurable: true });
    }
    let closed = false;
    let exited = false;
    const closedPromise = new Promise<void>((resolve) => {
      child.once('close', () => {
        closed = true;
        resolve();
      });
    });
    child.once('exit', () => {
      exited = true;
    });
    let writes = 0;
    const stdin = child.stdin;
    if (stdin !== null) {
      const write = stdin.write.bind(stdin) as (...args: unknown[]) => boolean;
      stdin.write = ((...args: unknown[]): boolean => {
        writes += 1;
        return write(...args);
      }) as typeof stdin.write;
    }
    const terminationRequests: TerminationRequest[] = [];
    const signalChild = child.kill.bind(child);
    unwrappedKill.set(child, signalChild);
    child.kill = (signal?: NodeJS.Signals | number): boolean => {
      const logBytes = logSize(logPath);
      if (options.childKillFault?.(pid ?? 0, signal) === true) {
        terminationRequests.push({ succeeded: false, logBytes });
        signals.push({ target: pid ?? 0, signal, via: 'child', outcome: 'refused' });
        return false;
      }
      let succeeded = false;
      let outcome = 'not delivered';
      try {
        succeeded = signalChild(signal);
        if (succeeded) outcome = 'delivered';
        return succeeded;
      } finally {
        terminationRequests.push({ succeeded, logBytes });
        signals.push({ target: pid ?? 0, signal, via: 'child', outcome });
      }
    };
    children.push({
      child,
      pid,
      detached: checked.options.detached,
      mapped,
      requested,
      env,
      logPath,
      closed: closedPromise,
      isClosed: () => closed,
      terminationRequests,
      hasExited: () => exited,
      stdinWrites: () => writes,
    });
    return child;
  };

  // The only start of a fake: process.execPath running a fixture.
  // ELECTRON_RUN_AS_NODE makes the extension host's executable behave as Node; it
  // is added here, never by the runner.
  const startFixture = (
    requested: string,
    mapped: Exclude<StartMapping, 'enoent' | 'pass-through'>,
    fixtureArgs: (logPath: string) => readonly string[],
    checked: CheckedOptions,
    extraEnv: (logPath: string) => Readonly<Record<string, string>>,
  ): childProcess.ChildProcess => {
    const logPath = path.join(root, `fake-start-${starts.length}.log`);
    const env = { ...checked.env, ...extraEnv(logPath), ELECTRON_RUN_AS_NODE: '1' };
    countStart(requested, mapped);
    const fixture = fixturePath(`${mapped}.cjs`);
    const child = childProcess.spawn(process.execPath, [fixture, ...fixtureArgs(logPath)], {
      ...checked.options,
      env,
    });
    return track(child, requested, mapped, checked, env, logPath);
  };

  // Every check runs before anything starts, on the path as resolved now, so a
  // symlink swapped in after the plan was written is still caught.
  const startPassThrough = (
    command: string,
    entry: PassThroughEntry,
    args: readonly string[],
    spawnOptions: childProcess.SpawnOptions | undefined,
  ): childProcess.ChildProcess => {
    if (!sameList(args, entry.args)) refuse(`${command}: unexpected arguments`);
    const checked = checkOptions(command, spawnOptions, entry.role);
    const envKeys = Object.keys(checked.options.env ?? {}).sort();
    if (!sameList(envKeys, [...entry.envKeys].sort())) {
      refuse(`${command}: environment keys differ from the entry: ${envKeys.join(',')}`);
    }
    const real = realPathOrUndefined(command);
    if (real === undefined) return refuse(`${command}: cannot be resolved`);
    if (entry.source === 'temp-root') {
      const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
      if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        refuse(`${command}: the test root is a symbolic link or not a directory`);
      }
      const realRoot = realPathOrUndefined(root);
      const realTmp = realPathOrUndefined(os.tmpdir());
      if (realRoot === undefined || realTmp === undefined || !isInside(realTmp, realRoot)) {
        refuse(`${command}: the test root does not resolve inside the temp folder`);
      }
      if (realRoot === undefined || !isInside(realRoot, real)) {
        refuse(`${command}: resolves outside the test root`);
      }
    } else {
      const approved = APPROVED_SHELLS.map(realPathOrUndefined);
      if (!approved.includes(real)) refuse(`${command}: does not resolve to the approved shell`);
    }
    if (!fs.statSync(real).isFile()) refuse(`${command}: not a regular file`);
    if (!POSIX_PASS_THROUGH) refuse(`${command}: pass-through is POSIX-only`);
    countStart(command, 'pass-through');
    const child = childProcess.spawn(command, [...args], checked.options);
    return track(child, command, 'pass-through', checked, checked.env, '');
  };

  const startPlanned = (
    requested: string,
    entry: PlannedStart,
    args: readonly string[],
    spawnOptions: childProcess.SpawnOptions | undefined,
  ): childProcess.ChildProcess => {
    if (!sameList(args, ['app-server'])) refuse(`${requested}: unexpected arguments`);
    const checked = checkOptions(requested, spawnOptions, 'app-server');
    if (entry.kind === 'enoent') {
      countStart(requested, 'enoent');
      return missingExecutable(requested, args);
    }
    if (entry.kind === 'app-server') {
      const fixtureArgs = (logPath: string) => [
        entry.behaviour,
        logPath,
        ...replyArgs(entry.reply),
      ];
      const keepAlive: Record<string, string> =
        entry.keepAliveAfterInput === true ? { TG_FAKE_KEEP_ALIVE: '1' } : {};
      return startFixture(requested, 'fake-app-server', fixtureArgs, checked, () => keepAlive);
    }
    const fixtureArgs = (logPath: string) => [entry.mode, logPath, entry.childBehaviour];
    return startFixture(requested, 'fake-launcher', fixtureArgs, checked, () => ({}));
  };

  const guarded = (
    command: string,
    args: readonly string[] = [],
    spawnOptions?: childProcess.SpawnOptions,
  ): childProcess.ChildProcess => {
    if (command === 'codex') {
      const planned = plan.codexStarts?.[codexRequests] ?? plan.codex;
      codexRequests += 1;
      if (planned === undefined) return refuse('codex: no planned start');
      return startPlanned(command, planned, args, spawnOptions);
    }
    const entry = passThrough.find((candidate) => candidate.path === command);
    if (entry !== undefined) return startPassThrough(command, entry, args, spawnOptions);
    if (!path.isAbsolute(command) || !isInside(root, command)) {
      return refuse(`${command}: not a planned executable`);
    }
    const shell = plan.shell;
    if (shell !== undefined && command === shell.path) {
      const validFlag = args.length === 2 && (args[0] === '-lc' || args[0] === '-c');
      if (!validFlag) refuse(`${command}: unexpected shell arguments`);
      const checked = checkOptions(command, spawnOptions, 'login-shell');
      const extraEnv = (logPath: string) => ({
        TG_FAKE_SHELL: shell.behaviour,
        TG_FAKE_LOG: logPath,
      });
      return startFixture(command, 'fake-login-shell', () => args, checked, extraEnv);
    }
    const planned = plan.paths?.[command];
    if (planned === undefined) return refuse(`${command}: not a planned executable`);
    return startPlanned(command, planned, args, spawnOptions);
  };

  // A group target is accepted only for a child that was asked to lead its own
  // group, so a probe or kill can never reach a group this test did not create.
  const ownerOf = (target: number): GuardedChild | undefined => {
    for (const entry of children) {
      if (entry.pid === undefined) continue;
      if (target === entry.pid) return entry;
      if (target === -entry.pid && entry.detached === true) return entry;
    }
    return undefined;
  };

  const ownedTarget = (target: number, signal: NodeJS.Signals | 0): GuardedChild => {
    const owner = ownerOf(target);
    if (owner !== undefined) return owner;
    signals.push({ target, signal, via: 'deps', outcome: 'refused' });
    return refuse(`kill ${target} ${signal}: not an owned child or the group it leads`);
  };

  const kill = (target: number, signal: NodeJS.Signals | 0): void => {
    const owner = ownedTarget(target, signal);
    const termination = signal !== 0;
    const logBytes = termination ? logSize(owner.logPath) : 0;
    const requests = owner.terminationRequests as TerminationRequest[];
    if (signal === 0 && options.nullSignalPresent?.(target) === true) {
      signals.push({ target, signal, via: 'deps', outcome: 'present' });
      return;
    }
    const fault = options.killFault?.(target, signal);
    try {
      if (fault !== undefined) {
        throw Object.assign(new Error(`kill ${fault}`), { code: fault, syscall: 'kill' });
      }
      process.kill(target, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'error';
      signals.push({ target, signal, via: 'deps', outcome: code });
      if (termination) requests.push({ succeeded: false, logBytes });
      throw error;
    }
    signals.push({ target, signal, via: 'deps', outcome: 'delivered' });
    if (termination) requests.push({ succeeded: true, logBytes });
  };

  // The native child each fake launcher logged, with the launcher's log.
  const nativeChildren = (): { readonly pid: number; readonly logPath: string }[] =>
    children.flatMap((entry) => {
      if (entry.mapped !== 'fake-launcher') return [];
      const line = logLinesOf(entry.logPath).find((candidate) => candidate.startsWith('child '));
      const pid = line === undefined ? Number.NaN : Number(line.slice('child '.length));
      return Number.isInteger(pid) && pid > 1 ? [{ pid, logPath: entry.logPath }] : [];
    });

  const nativeRunning = (native: { readonly pid: number; readonly logPath: string }): boolean =>
    !logLinesOf(native.logPath).includes(`stopped ${native.pid}`) && pidExists(native.pid);

  return {
    root,
    spawn: guarded as unknown as typeof childProcess.spawn,
    kill,
    signals,
    starts,
    violations,
    children,
    assertClean(): void {
      assert.deepEqual(violations, [], `guarded spawn violations: ${violations.join('; ')}`);
      const foreign = signals.filter((call) => ownerOf(call.target) === undefined);
      const targets = foreign.map((call) => `${call.via} ${call.target} ${String(call.signal)}`);
      assert.deepEqual(targets, [], `signals to a target that is not owned: ${targets.join(', ')}`);
      const open = children.filter((entry) => !entry.isClosed());
      const described = open.map((entry) => `${entry.mapped} pid ${entry.pid}`);
      assert.deepEqual(described, [], `children that never closed: ${described.join(', ')}`);
      const running = nativeChildren()
        .filter(nativeRunning)
        .map((native) => `native pid ${native.pid}`);
      assert.deepEqual(running, [], `native children still running: ${running.join(', ')}`);
    },
    async waitForChildrenClosed(boundMs = 2_000): Promise<void> {
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundMs);
      });
      await Promise.race([Promise.all(children.map((entry) => entry.closed)), bound]);
      clearTimeout(timer);
    },
    // Teardown only. A group is signalled only while its leader has not exited,
    // so its id cannot have been reused.
    killRemaining(): void {
      for (const entry of children) {
        if (entry.isClosed()) continue;
        if (entry.detached === true && entry.pid !== undefined && !entry.hasExited()) {
          try {
            process.kill(-entry.pid, 'SIGKILL');
          } catch {
            // the group is already gone
          }
        }
        (unwrappedKill.get(entry.child) ?? entry.child.kill.bind(entry.child))('SIGKILL');
      }
    },
    async stopNativeChildren(boundMs = 2_000): Promise<void> {
      const natives = nativeChildren();
      for (const native of natives) fs.writeFileSync(`${native.logPath}.stop`, '');
      await pollUntil(() => !natives.some(nativeRunning), boundMs);
    },
  };
}
