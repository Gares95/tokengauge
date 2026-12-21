// A fail-closed spawn for tests that drive the Codex app-server runner. The one
// program it ever starts is `process.execPath` running a Node fixture from
// test/fixtures/codex; the requested file only selects the planned fixture.
// Anything unplanned is recorded as a violation and throws. The runner swallows
// a throwing spawn and moves on to the next lookup, so assertClean() in teardown
// is what turns a violation into a failed test.

import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type {
  CodexProbeRunRequest,
  CodexProbeRunResult,
} from '../../src/adapters/codex/CodexAppServerProbe';
import { spawnCodexAppServerExchange } from '../../src/adapters/codex/spawnCodexAppServer';
import { findRepoRoot } from './repoRoot';

export type FakeAppServerBehaviour =
  | 'reply'
  | 'hang-initialize'
  | 'hang-ratelimits'
  | 'drift'
  | 'exit-early'
  | 'close-stdin'
  | 'stdin-deaf';

export type FakeLauncherMode = 'wait' | 'exit-first' | 'deaf-child';

export type FakeShellBehaviour = `print ${string}` | 'empty' | 'invalid' | 'hang';

export interface PlannedAppServer {
  readonly kind: 'app-server';
  readonly behaviour: FakeAppServerBehaviour;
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

export interface GuardPlan {
  // What a request for exactly `codex` with `['app-server']` becomes.
  readonly codex?: PlannedStart;
  // Absolute app-server paths inside the root, as a resolver would find them.
  readonly paths?: Readonly<Record<string, PlannedStart>>;
  readonly shell?: PlannedShell;
}

export type StartMapping = 'fake-app-server' | 'fake-launcher' | 'fake-login-shell' | 'enoent';

export interface GuardedStart {
  readonly requested: string;
  readonly mapped: StartMapping;
}

export interface GuardedChild {
  readonly child: childProcess.ChildProcess;
  readonly mapped: StartMapping;
  readonly requested: string;
  // The environment handed to the real spawn (the runner's plus the fake's own keys).
  readonly env: Readonly<Record<string, string>>;
  readonly logPath: string;
  readonly closed: Promise<void>;
  readonly isClosed: () => boolean;
}

export interface GuardedSpawn {
  readonly spawn: typeof childProcess.spawn;
  readonly starts: GuardedStart[];
  readonly violations: string[];
  readonly children: GuardedChild[];
  assertClean(): void;
  waitForChildrenClosed(boundMs?: number): Promise<void>;
  killRemaining(): void;
}

export interface GuardedSpawnOptions {
  readonly root: string;
  readonly plan: GuardPlan;
  readonly allowedEnvKeys: readonly string[];
  // The cwd every start must carry; defaults to the root.
  readonly cwd?: string;
}

// An absolute path no plan can name: the self-tests use it to prove that an
// unplanned start is refused.
export const UNPLANNED_ABSOLUTE_PATH =
  process.platform === 'win32' ? 'C:\\Windows\\System32\\where.exe' : '/usr/bin/env';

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
): Promise<CodexProbeRunResult> {
  return spawnCodexAppServerExchange(request, { spawn: guard.spawn });
}

interface CheckedOptions {
  readonly options: childProcess.SpawnOptions;
  readonly env: Record<string, string>;
}

const OPTION_KEYS = new Set(['shell', 'env', 'stdio', 'cwd']);
const APP_SERVER_STDIO = ['pipe', 'pipe', 'pipe'];
const SHELL_STDIO = ['ignore', 'pipe', 'ignore'];

function fixturePath(name: string): string {
  return path.join(findRepoRoot(), 'test', 'fixtures', 'codex', name);
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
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

export function createGuardedSpawn(options: GuardedSpawnOptions): GuardedSpawn {
  const { root, plan } = options;
  const expectedCwd = options.cwd ?? root;
  const allowedEnvKeys = new Set(options.allowedEnvKeys);
  const starts: GuardedStart[] = [];
  const violations: string[] = [];
  const children: GuardedChild[] = [];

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
    stdio: readonly string[],
  ): CheckedOptions => {
    if (spawnOptions === undefined) return refuse(`${command}: no spawn options`);
    for (const key of Object.keys(spawnOptions)) {
      if (!OPTION_KEYS.has(key)) refuse(`${command}: unexpected option ${key}`);
    }
    if (spawnOptions.shell !== false) refuse(`${command}: shell is not false`);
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

  // The only real start: process.execPath running a fixture. ELECTRON_RUN_AS_NODE
  // makes the extension host's executable behave as Node; it is added here, never
  // by the runner.
  const startFixture = (
    requested: string,
    mapped: Exclude<StartMapping, 'enoent'>,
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
    let closed = false;
    const closedPromise = new Promise<void>((resolve) => {
      child.once('close', () => {
        closed = true;
        resolve();
      });
    });
    children.push({
      child,
      mapped,
      requested,
      env,
      logPath,
      closed: closedPromise,
      isClosed: () => closed,
    });
    return child;
  };

  const startPlanned = (
    requested: string,
    entry: PlannedStart,
    args: readonly string[],
    spawnOptions: childProcess.SpawnOptions | undefined,
  ): childProcess.ChildProcess => {
    if (!sameList(args, ['app-server'])) refuse(`${requested}: unexpected arguments`);
    const checked = checkOptions(requested, spawnOptions, APP_SERVER_STDIO);
    if (entry.kind === 'enoent') {
      countStart(requested, 'enoent');
      return missingExecutable(requested, args);
    }
    if (entry.kind === 'app-server') {
      const fixtureArgs = (logPath: string) => [entry.behaviour, logPath];
      return startFixture(requested, 'fake-app-server', fixtureArgs, checked, () => ({}));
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
      if (plan.codex === undefined) return refuse('codex: no planned start');
      return startPlanned(command, plan.codex, args, spawnOptions);
    }
    if (!path.isAbsolute(command) || !isInside(root, command)) {
      return refuse(`${command}: not a planned executable`);
    }
    const shell = plan.shell;
    if (shell !== undefined && command === shell.path) {
      const validFlag = args.length === 2 && (args[0] === '-lc' || args[0] === '-c');
      if (!validFlag) refuse(`${command}: unexpected shell arguments`);
      const checked = checkOptions(command, spawnOptions, SHELL_STDIO);
      const extraEnv = (logPath: string) => ({
        TG_FAKE_SHELL: shell.behaviour,
        TG_FAKE_LOG: logPath,
      });
      return startFixture(command, 'fake-login-shell', () => args, checked, extraEnv);
    }
    const entry = plan.paths?.[command];
    if (entry === undefined) return refuse(`${command}: not a planned executable`);
    return startPlanned(command, entry, args, spawnOptions);
  };

  return {
    spawn: guarded as unknown as typeof childProcess.spawn,
    starts,
    violations,
    children,
    assertClean(): void {
      assert.deepEqual(violations, [], `guarded spawn violations: ${violations.join('; ')}`);
      const open = children.filter((entry) => !entry.isClosed());
      const described = open.map((entry) => `${entry.mapped} pid ${entry.child.pid}`);
      assert.deepEqual(described, [], `children that never closed: ${described.join(', ')}`);
    },
    async waitForChildrenClosed(boundMs = 2_000): Promise<void> {
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundMs);
      });
      await Promise.race([Promise.all(children.map((entry) => entry.closed)), bound]);
      clearTimeout(timer);
    },
    killRemaining(): void {
      for (const entry of children) {
        if (!entry.isClosed()) entry.child.kill('SIGKILL');
      }
    },
  };
}
