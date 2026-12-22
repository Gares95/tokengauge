// Child-process lifecycle of the Codex app-server runner, on every OS.
//
// Every test drives the REAL runner through the guarded spawn, which starts
// only Node fixtures under process.execPath. Platform differences live in the
// harness, never here. Each assertion waits on a process event (a close, a log
// line, a pid disappearing) under a bound; only the watchdog case keeps a short
// real timer. The guard file next to this one fails the run if any title below
// is missing, not run, or records no guarded start.

import * as assert from 'node:assert/strict';
import type { SpawnOptions } from 'node:child_process';
import { getEventListeners, once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CodexAppServerProbe,
  type CodexProbeRunRequest,
} from '../../../../src/adapters/codex/CodexAppServerProbe';
import {
  createGuardedSpawn,
  fakeCodexPath,
  fakeShellPath,
  type GuardedChild,
  type GuardedSpawn,
  type GuardPlan,
  runGuardedExchange,
  setCurrentTest,
} from '../../../_helpers/fakeCodexSpawn';

export const LIFECYCLE_TEST_TITLES: readonly string[] = [
  'The watchdog kills a child whose caller never calls kill()',
  'A write to a child that closed its stdin never raises an uncaught error',
  'An already-aborted signal starts no process and rejects with AbortError',
  'Abort during the exchange kills our child, sends nothing more and spares an unrelated one',
  'Abort during the login-shell lookup kills the shell and never starts codex',
  'Lookups that find nothing leave no abort listener on a long-lived signal',
  'A child that finishes starting after the abort is killed and not returned',
];

export const ZERO_START_TITLES: readonly string[] = [LIFECYCLE_TEST_TITLES[2]];

const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];
const POLL_STEP_MS = 25;
const POLL_BOUND_MS = 2_000;

let root = '';
let guard: GuardedSpawn | undefined;
let uncaughtListener: ((error: Error) => void) | undefined;

function makeGuard(plan: GuardPlan): GuardedSpawn {
  guard = createGuardedSpawn({ root, plan, allowedEnvKeys: ALLOWED_ENV_KEYS });
  return guard;
}

function request(overrides: Partial<CodexProbeRunRequest> = {}): CodexProbeRunRequest {
  return {
    args: ['app-server'],
    env: { PATH: root, HOME: root },
    shell: false,
    timeoutMs: 10_000,
    cwd: root,
    ...overrides,
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(condition: () => boolean, boundMs = POLL_BOUND_MS): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_STEP_MS));
  }
  return condition();
}

function logLines(entry: GuardedChild): string[] {
  if (!fs.existsSync(entry.logPath)) return [];
  return fs.readFileSync(entry.logPath, 'utf8').split('\n').filter(Boolean);
}

function loggedPid(entry: GuardedChild): number | undefined {
  const line = logLines(entry).find((candidate) => candidate.startsWith('pid '));
  return line === undefined ? undefined : Number(line.slice('pid '.length));
}

async function settle<T>(pending: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await pending };
  } catch (error) {
    return { error };
  }
}

function assertAbortError(outcome: { value: unknown } | { error: unknown }): void {
  assert.ok('error' in outcome, 'expected a rejection');
  assert.equal((outcome.error as Error).name, 'AbortError');
}

async function boundedOnce(emitter: NodeJS.EventEmitter, event: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), POLL_BOUND_MS);
  });
  const seen = once(emitter, event).then(() => true);
  const result = await Promise.race([seen, bound]);
  clearTimeout(timer);
  return result;
}

suite('Codex process lifecycle — guarded Node fakes', () => {
  setup(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-lifecycle-'));
    guard = undefined;
    setCurrentTest(this.currentTest?.title);
  });

  teardown(async () => {
    const current = guard;
    guard = undefined;
    setCurrentTest(undefined);
    if (uncaughtListener !== undefined) {
      process.removeListener('uncaughtException', uncaughtListener);
      uncaughtListener = undefined;
    }
    try {
      current?.assertClean();
    } finally {
      current?.killRemaining();
      await current?.waitForChildrenClosed();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test(LIFECYCLE_TEST_TITLES[0], async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'stdin-deaf' } });
    const result = await runGuardedExchange(request({ timeoutMs: 25 }), fake);
    assert.equal(result.found, true);
    const [started] = fake.children;
    // Deliberately no result.kill(): the runner's own watchdog must bound the
    // child's lifetime even when the caller abandons it.
    await started.closed;
    const pid = started.child.pid;
    assert.ok(pid !== undefined);
    // The watchdog may fire before the fake has logged; when it did log, it is
    // the same process.
    const logged = loggedPid(started);
    if (logged !== undefined) assert.equal(logged, pid);
    assert.ok(await waitFor(() => !isAlive(pid)), 'child outlived the watchdog (timeoutMs=25)');
    assert.deepEqual(fake.starts, [{ requested: 'codex', mapped: 'fake-app-server' }]);
  });

  // A child that closes its stdin (as a crashing or exiting app-server does)
  // makes the next write fail with EPIPE. That failure must stay inside the
  // exchange: an unhandled stream 'error' would be an uncaught exception in the
  // extension host.
  test(LIFECYCLE_TEST_TITLES[1], async () => {
    const uncaught: Error[] = [];
    uncaughtListener = (error) => uncaught.push(error);
    process.on('uncaughtException', uncaughtListener);
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'close-stdin' } });
    const result = await runGuardedExchange(request(), fake);
    const [started] = fake.children;
    try {
      assert.equal(result.found, true);
      assert.ok(result.exchange !== null);
      const stdin = started.child.stdin;
      assert.ok(stdin !== null);
      result.exchange.writeLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await result.exchange.readResult(1);
      const closed = await waitFor(() => logLines(started).includes('stdin closed'));
      assert.ok(closed, 'the fake never closed its stdin');

      const failed = boundedOnce(stdin, 'error');
      const read = { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} };
      result.exchange.writeLine(read);
      assert.ok(await failed, 'the write to a closed stdin never failed');
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(uncaught, []);
    } finally {
      result.kill();
    }
    await started.closed;
  });

  test(LIFECYCLE_TEST_TITLES[2], async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'reply' } });
    const controller = new AbortController();
    controller.abort();

    const outcome = await settle(
      runGuardedExchange(request({ timeoutMs: 60_000, signal: controller.signal }), fake),
    );
    assertAbortError(outcome);
    assert.equal(fake.starts.length, 0, 'a cancelled probe must start nothing');
  });

  test(LIFECYCLE_TEST_TITLES[3], async () => {
    const unrelatedPath = fakeCodexPath(path.join(root, 'other'));
    const fake = makeGuard({
      codex: { kind: 'app-server', behaviour: 'hang-ratelimits' },
      paths: { [unrelatedPath]: { kind: 'app-server', behaviour: 'stdin-deaf' } },
    });
    // A codex process TokenGauge did not start (e.g. the user's own session).
    const unrelatedChild = fake.spawn(unrelatedPath, ['app-server'], {
      shell: false,
      env: { PATH: root, HOME: root },
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: root,
    });
    const controller = new AbortController();
    const probe = new CodexAppServerProbe({
      extensionVersion: '1.2.3',
      timeoutMs: 60_000,
      cwd: root,
      runner: (probeRequest) =>
        runGuardedExchange({ ...probeRequest, env: { PATH: root, HOME: root }, cwd: root }, fake),
    });

    const pending = settle(probe.run(controller.signal));
    const ownReady = await waitFor(() => {
      const own = fake.children[1];
      return own !== undefined && logLines(own).includes('method account/rateLimits/read');
    });
    assert.ok(ownReady, 'the probe never reached account/rateLimits/read');
    const [unrelated, own] = fake.children;
    const atAbort = logLines(own);

    controller.abort();
    assertAbortError(await pending);
    await own.closed;

    // Read after close: nothing can still write to the log.
    const finalLog = logLines(own);
    assert.ok(finalLog.includes('method initialize'), finalLog.join(', '));
    assert.deepEqual(finalLog, atAbort, 'nothing may be sent after the abort');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(unrelated.isClosed(), false, 'an unrelated codex process must survive');
    assert.ok(unrelatedChild.pid !== undefined && isAlive(unrelatedChild.pid));
    assert.deepEqual(fake.starts, [
      { requested: unrelatedPath, mapped: 'fake-app-server' },
      { requested: 'codex', mapped: 'fake-app-server' },
    ]);

    unrelatedChild.kill('SIGKILL');
    await unrelated.closed;
  });

  // The extension-PATH lookup misses, so the runner asks the user's login
  // shell where codex is. Disabling the probe during that lookup must end the
  // chain: the shell is killed and codex is never started.
  test(LIFECYCLE_TEST_TITLES[4], async () => {
    const shell = fakeShellPath(root);
    const fake = makeGuard({
      codex: { kind: 'enoent' },
      shell: { path: shell, behaviour: 'hang' },
    });
    const controller = new AbortController();
    const pending = settle(
      runGuardedExchange(
        request({
          env: { PATH: root, HOME: root, SHELL: shell },
          timeoutMs: 60_000,
          signal: controller.signal,
        }),
        fake,
      ),
    );
    const shellReady = await waitFor(() => {
      const started = fake.children[0];
      return started !== undefined && loggedPid(started) !== undefined;
    });
    assert.ok(shellReady, 'the login-shell lookup never started');

    controller.abort();
    assertAbortError(await pending);
    await fake.children[0].closed;

    assert.deepEqual(fake.starts, [
      { requested: 'codex', mapped: 'enoent' },
      { requested: shell, mapped: 'fake-login-shell' },
    ]);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  test(LIFECYCLE_TEST_TITLES[5], async () => {
    const fake = makeGuard({ codex: { kind: 'enoent' } });
    const controller = new AbortController();
    const env = { PATH: root, HOME: root, SHELL: path.join(root, 'not-a-shell') };
    for (let run = 0; run < 20; run += 1) {
      const result = await runGuardedExchange(
        request({ env, timeoutMs: 1_000, signal: controller.signal }),
        fake,
      );
      assert.equal(result.found, false);
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(fake.starts.length, 20);
    assert.equal(fake.children.length, 0);
  });

  test(LIFECYCLE_TEST_TITLES[6], async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'reply' } });
    const controller = new AbortController();
    // The abort lands after the child was created and before it reports
    // 'spawn', so the runner holds a live child for an already-aborted probe.
    const abortAfterSpawn = (command: string, args: readonly string[], options: SpawnOptions) => {
      const child = fake.spawn(command, args, options);
      controller.abort();
      return child;
    };
    const lateStart: GuardedSpawn = {
      ...fake,
      spawn: abortAfterSpawn as unknown as GuardedSpawn['spawn'],
    };

    const outcome = await settle(
      runGuardedExchange(request({ timeoutMs: 60_000, signal: controller.signal }), lateStart),
    );
    assertAbortError(outcome);
    await fake.waitForChildrenClosed();
    const [started] = fake.children;
    assert.equal(started.isClosed(), true, 'a child that started after the abort must be killed');
    assert.deepEqual(
      logLines(started).filter((line) => line.startsWith('method ')),
      [],
      'nothing may be written to a child that started after the abort',
    );
    assert.deepEqual(fake.starts, [{ requested: 'codex', mapped: 'fake-app-server' }]);
  });
});
