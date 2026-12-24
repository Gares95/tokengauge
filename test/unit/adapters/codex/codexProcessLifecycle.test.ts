// Child-process lifecycle of the Codex app-server runner, on every OS.
//
// Every test drives the REAL runner through the guarded spawn, which starts
// only Node fixtures under process.execPath. Platform differences live in the
// harness, never here. Each assertion waits on a process event (a close, a log
// line, a pid disappearing, a cleanup report) under a bound; only the two
// watchdog cases keep a short real timer. The guard file next to this one fails
// the run if any title below is missing, not run, or records no guarded start.
//
// Cleanup is reported by the runner's observer: `pending` when termination is
// requested, `confirmed` only once the harness has seen the same evidence the
// runner needs (cleanupEvidenceSeen). A signal sent is never taken as an exit,
// and nothing here says anything about work on the provider's side.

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
import type {
  CodexChildCleanup,
  CodexChildObserver,
} from '../../../../src/adapters/codex/spawnCodexAppServer';
import {
  appServerSpawnOptions,
  CLOSED_STDIN_WRITE_FAILS,
  cleanupEvidenceSeen,
  createGuardedSpawn,
  type ExistenceObservation,
  expectedEarlyExitCleanup,
  FAKE_ERROR_REPLY_CANARY,
  fakeCodexPath,
  fakeShellPath,
  type GuardedChild,
  type GuardedSpawn,
  type GuardPlan,
  LAUNCHER_SURVIVOR_GUARANTEED,
  OWNS_PROCESS_GROUPS,
  runGuardedExchange,
  setCurrentTest,
  terminationSignals,
} from '../../../_helpers/fakeCodexSpawn';
import { findRepoRoot } from '../../../_helpers/repoRoot';

export const LIFECYCLE_TEST_TITLES: readonly string[] = [
  'The watchdog kills a child whose caller never calls kill()',
  'A write to a child that closed its stdin never raises an uncaught error',
  'An already-aborted signal starts no process and rejects with AbortError',
  'Abort during the exchange kills our child, sends nothing more and spares an unrelated one',
  'Abort during the login-shell lookup kills the shell and never starts codex',
  'Lookups that find nothing leave no abort listener on a long-lived signal',
  'A child that finishes starting after the abort is killed and not returned',
  "Abort ends a launcher's native child and reports cleanup confirmed only from evidence",
  'A launcher that exits first has its group swept once and its native child ended',
  'Repeated cancellation signals the owned child or group exactly once',
  'An abort after a finished exchange signals nothing more',
  'A spawn failure signals nothing and reports cleanup not started',
  'A successful probe keeps its result shape and ends with cleanup confirmed',
  'A probe that times out ends its child and confirms cleanup',
  'A probe that fails on protocol drift ends its child and confirms cleanup',
  'After an abort no further write is even attempted through the exchange',
  'The login-shell lookup leads no process group and an abort ends only the shell',
  'The observer hears started once, on the app-server spawn and before any cleanup report, never for the lookup or a missing executable',
  'An error reply to the status call is a failed probe, never drift, and ends its child',
  'An error reply to initialize is a failed probe that sends no status call',
];

export const ZERO_START_TITLES: readonly string[] = [LIFECYCLE_TEST_TITLES[2]];

const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];
const POLL_STEP_MS = 25;
const POLL_BOUND_MS = 2_000;
// The runner's 2 s cleanup bound plus room for the last poll.
const CLEANUP_WAIT_MS = 3_000;
const INITIALIZE = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
const RATE_LIMITS_READ = { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} };
const FIXTURE_DIR = path.join(findRepoRoot(), 'test', 'fixtures', 'codex');
const FIXTURE_FILE = path.join(FIXTURE_DIR, 'app-server-ratelimits.json');

interface Fixture {
  readonly rateLimits: { readonly primary: unknown; readonly secondary: unknown };
}

const FIXTURE = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8')) as Fixture;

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

// An existence check only (the null signal), on the group a test's own fake leads.
function groupExists(leaderPid: number): boolean {
  return isAlive(-leaderPid);
}

async function waitFor(condition: () => boolean, boundMs = POLL_BOUND_MS): Promise<boolean> {
  const deadline = performance.now() + boundMs;
  while (performance.now() < deadline) {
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

function childPid(entry: GuardedChild): number | undefined {
  const line = logLines(entry).find((candidate) => candidate.startsWith('child '));
  return line === undefined ? undefined : Number(line.slice('child '.length));
}

function ownChild(fake: GuardedSpawn): GuardedChild | undefined {
  return fake.children.find((entry) => entry.requested === 'codex');
}

interface Cleanup {
  readonly observer: CodexChildObserver;
  readonly reports: CodexChildCleanup[];
  // For each report: whether the harness had already seen the runner's evidence.
  readonly evidence: boolean[];
}

function observeCleanup(fake: GuardedSpawn): Cleanup {
  const reports: CodexChildCleanup[] = [];
  const evidence: boolean[] = [];
  const observer: CodexChildObserver = {
    cleanup(value) {
      reports.push(value);
      const own = ownChild(fake);
      evidence.push(own !== undefined && cleanupEvidenceSeen(fake, own));
    },
  };
  return { observer, reports, evidence };
}

function cleanupEnded(cleanup: Cleanup): boolean {
  return cleanup.reports.includes('confirmed') || cleanup.reports.includes('unconfirmed');
}

function probeThrough(fake: GuardedSpawn, cleanup: Cleanup, timeoutMs = 60_000) {
  return new CodexAppServerProbe({
    extensionVersion: '1.2.3',
    timeoutMs,
    cwd: root,
    runner: (probeRequest) =>
      runGuardedExchange(
        { ...probeRequest, env: { PATH: root, HOME: root }, cwd: root },
        fake,
        cleanup.observer,
      ),
  });
}

// A codex process TokenGauge did not start, e.g. the user's own session: in
// its own process group where the OS has them, as the runner's starts are.
function startUnrelated(fake: GuardedSpawn, file: string): GuardedChild {
  fake.spawn(file, ['app-server'], appServerSpawnOptions(root, { PATH: root, HOME: root }));
  const started = fake.children.at(-1);
  assert.ok(started !== undefined && started.requested === file);
  return started;
}

function assertSpared(fake: GuardedSpawn, unrelated: GuardedChild): void {
  const pid = unrelated.pid;
  assert.ok(pid !== undefined);
  assert.equal(unrelated.isClosed(), false, 'an unrelated codex process must survive');
  assert.ok(isAlive(pid), 'an unrelated codex process must survive');
  const targets = fake.signals.map((call) => call.target);
  assert.ok(!targets.includes(pid) && !targets.includes(-pid), 'an unrelated pid was signalled');
}

async function endUnrelated(unrelated: GuardedChild): Promise<void> {
  unrelated.child.kill('SIGKILL');
  await unrelated.closed;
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
      await current?.stopNativeChildren();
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

      let writeError = 'none';
      stdin.once('error', (error: NodeJS.ErrnoException) => {
        writeError = error.code ?? 'no code';
      });
      const failed = boundedOnce(stdin, 'error');
      const read = { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} };
      const writesBefore = started.stdinWrites();
      result.exchange.writeLine(read);
      const wrote = await failed;
      assert.equal(started.stdinWrites() - writesBefore, 1, 'the write was never attempted');
      const afterClose = logLines(started).slice(logLines(started).indexOf('stdin closed') + 1);
      assert.ok(
        !afterClose.includes('method account/rateLimits/read'),
        'the fake received the request sent after it closed its stdin',
      );
      // Facts about the controlled fake only, to tell why a write did not fail.
      const facts = [
        `fake log: ${logLines(started).join(' | ')}`,
        `fake exited: ${started.hasExited()} (code ${started.child.exitCode}, signal ${started.child.signalCode})`,
        `parent stdin: destroyed ${stdin.destroyed}, writable ${stdin.writable}, writableEnded ${stdin.writableEnded}`,
        `write error: ${writeError}`,
      ];
      if (CLOSED_STDIN_WRITE_FAILS) {
        assert.ok(wrote, `the write to a closed stdin never failed; ${facts.join('; ')}`);
      } else if (!wrote) {
        // Windows: the write completed without the pipe error, a platform-specific
        // limit of this real-process test; the cause is not established.
        console.log(`closed-stdin write completed without a pipe error; ${facts.join('; ')}`);
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(uncaught, []);
    } finally {
      result.kill();
      // A failed check must not leave the fake running for the next test; the
      // wait is bounded and never throws, so the original failure stays reported.
      await fake.waitForChildrenClosed();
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
    const unrelatedChild = fake.spawn(
      unrelatedPath,
      ['app-server'],
      appServerSpawnOptions(root, { PATH: root, HOME: root }),
    );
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

  // The published Codex launcher starts the native binary as its own child. The
  // native fake ignores its input, so closing stdin cannot end it: only the
  // signal to the probe's process group can.
  test(LIFECYCLE_TEST_TITLES[7], async () => {
    const unrelatedPath = fakeCodexPath(path.join(root, 'other'));
    const fake = makeGuard({
      codex: { kind: 'launcher', mode: 'wait', childBehaviour: 'stdin-deaf' },
      paths: { [unrelatedPath]: { kind: 'app-server', behaviour: 'stdin-deaf' } },
    });
    const unrelated = startUnrelated(fake, unrelatedPath);
    const cleanup = observeCleanup(fake);
    const controller = new AbortController();
    const pending = settle(probeThrough(fake, cleanup).run(controller.signal));
    // Mid-exchange: initialize is written and its reply awaited.
    const ready = await waitFor(() => {
      const own = ownChild(fake);
      if (own === undefined || own.stdinWrites() === 0) return false;
      const native = childPid(own);
      return native !== undefined && logLines(own).includes(`pid ${native}`);
    });
    assert.ok(ready, 'the native child never started or initialize was never written');
    const own = ownChild(fake);
    assert.ok(own !== undefined && own.mapped === 'fake-launcher');
    const nativePid = childPid(own);
    assert.ok(nativePid !== undefined && nativePid !== own.pid);

    controller.abort();
    const atAbort = [...cleanup.reports];
    assertAbortError(await pending);
    assert.deepEqual(atAbort, ['pending'], 'pending at the termination request, nothing more');
    assert.ok(await waitFor(() => own.isClosed()), 'the launcher never closed');
    assert.ok(await waitFor(() => !isAlive(nativePid)), "the launcher's native child survived");
    assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));

    assert.deepEqual(cleanup.reports, ['pending', 'confirmed']);
    assert.deepEqual(cleanup.evidence, [false, true], 'confirmed only after the evidence was seen');
    assert.equal(terminationSignals(fake).length, 1);
    // TokenGauge signals only what it started: the launcher's group on POSIX,
    // the launcher alone on Windows, where the native child ends because the
    // Node fixture launcher's job object closes, not because of TokenGauge.
    const launcherPid = own.pid;
    assert.ok(launcherPid !== undefined);
    assert.deepEqual(
      terminationSignals(fake).map((call) => [call.via, call.target]),
      [OWNS_PROCESS_GROUPS ? ['deps', -launcherPid] : ['child', launcherPid]],
    );
    if (!OWNS_PROCESS_GROUPS) {
      assert.deepEqual(
        fake.signals.filter((call) => call.via === 'deps'),
        [],
        'a pid or group signal on Windows',
      );
    }
    assertSpared(fake, unrelated);
    await endUnrelated(unrelated);
  });

  // The launcher's exit is reported only after libuv has reaped it, so its
  // group number may no longer be TokenGauge's: nothing may be signalled to
  // end it. On Windows the Node fixture launcher's job object, not TokenGauge,
  // ends the native child when the launcher exits.
  test(LIFECYCLE_TEST_TITLES[8], async () => {
    const unrelatedPath = fakeCodexPath(path.join(root, 'other'));
    const fake = makeGuard({
      codex: { kind: 'launcher', mode: 'exit-first', childBehaviour: 'stdin-deaf' },
      paths: { [unrelatedPath]: { kind: 'app-server', behaviour: 'stdin-deaf' } },
    });
    const unrelated = startUnrelated(fake, unrelatedPath);
    const cleanup = observeCleanup(fake);
    // The test's own existence checks of what the launcher left behind, up to
    // the cleanup report; one is taken in the same turn as the report.
    const observations: ExistenceObservation[] = [];
    let reportAtMs: number | undefined;
    const observeLeftover = (): void => {
      const launcher = ownChild(fake);
      const native = launcher === undefined ? undefined : childPid(launcher);
      if (launcher?.pid === undefined || native === undefined) return;
      const present = isAlive(native) || (OWNS_PROCESS_GROUPS && groupExists(launcher.pid));
      observations.push({ atMs: performance.now(), present });
    };
    const observer: CodexChildObserver = {
      cleanup(value) {
        if (value === 'confirmed' || value === 'unconfirmed') {
          observeLeftover();
          reportAtMs = performance.now();
        }
        cleanup.observer.cleanup(value);
      },
    };
    const controller = new AbortController();
    const result = await runGuardedExchange(
      request({ timeoutMs: 60_000, signal: controller.signal }),
      fake,
      observer,
    );
    const sampler = setInterval(() => {
      if (reportAtMs === undefined) observeLeftover();
    }, POLL_STEP_MS);
    sampler.unref();
    assert.equal(result.found, true);
    assert.ok(result.exchange !== null);
    const own = ownChild(fake);
    assert.ok(own !== undefined);
    let staleResult = false;
    void result.exchange.readResult(1).then(() => {
      staleResult = true;
    });
    const launched = await waitFor(() => childPid(own) !== undefined);
    assert.ok(launched, 'the launcher never started a child');
    const nativePid = childPid(own);
    assert.ok(nativePid !== undefined);

    // Nothing cancels: the launcher's own exit ends the exchange.
    assert.ok(await waitFor(() => cleanup.reports.length > 0), 'the exit was never reported');
    const stdio = [own.child.stdin, own.child.stdout, own.child.stderr];
    const writes = own.stdinWrites();
    result.exchange.writeLine(INITIALIZE);
    fs.writeFileSync(`${own.logPath}.reply`, '');
    const lateReply = (): boolean => logLines(own).includes(`late reply ${nativePid}`);
    const replied = OWNS_PROCESS_GROUPS ? await waitFor(lateReply) : lateReply();
    assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));
    clearInterval(sampler);
    const fromObservations = expectedEarlyExitCleanup(observations, reportAtMs, performance.now());
    const nativeAtBound = OWNS_PROCESS_GROUPS
      ? isAlive(nativePid)
      : !(await waitFor(() => !isAlive(nativePid)));
    controller.abort();
    result.kill();
    await new Promise((resolve) => setImmediate(resolve));

    // Linux keeps the native child running, so the strict survivor outcome
    // holds there; on macOS the native child may end by itself, so the cleanup
    // must match the test's own existence checks, never the other way round.
    const strict = !OWNS_PROCESS_GROUPS || LAUNCHER_SURVIVOR_GUARANTEED;
    const depsSignals = fake.signals.filter((call) => call.via === 'deps');
    const observed = {
      terminationSignals: terminationSignals(fake).map(
        (call) => `${call.via} ${call.target} ${String(call.signal)}`,
      ),
      depsSignals: [...new Set(depsSignals.map((call) => call.signal))],
      stdioDestroyed: stdio.map((stream) => stream?.destroyed),
      writesAfterExit: own.stdinWrites() - writes,
      staleResult,
      reports: cleanup.reports,
      evidence: cleanup.evidence,
      ...(OWNS_PROCESS_GROUPS ? { fromObservations } : {}),
      ...(strict ? { lateReplySent: replied, nativeAliveAtBound: nativeAtBound } : {}),
    };
    assertSpared(fake, unrelated);
    await endUnrelated(unrelated);
    const expectedReport = !OWNS_PROCESS_GROUPS
      ? 'confirmed'
      : LAUNCHER_SURVIVOR_GUARANTEED
        ? 'unconfirmed'
        : fromObservations;
    assert.deepEqual(observed, {
      terminationSignals: [],
      depsSignals: OWNS_PROCESS_GROUPS ? [0] : [],
      stdioDestroyed: [true, true, true],
      writesAfterExit: 0,
      staleResult: false,
      reports: ['pending', expectedReport],
      evidence: [false, expectedReport === 'confirmed'],
      ...(OWNS_PROCESS_GROUPS ? { fromObservations: expectedReport } : {}),
      ...(strict
        ? { lateReplySent: OWNS_PROCESS_GROUPS, nativeAliveAtBound: OWNS_PROCESS_GROUPS }
        : {}),
    });

    // The harness, not TokenGauge, ends what was left running: through the
    // fixture's stop file, with no signal.
    const signalsBefore = fake.signals.length;
    const runningBeforeStop = OWNS_PROCESS_GROUPS && isAlive(nativePid);
    if (runningBeforeStop) {
      assert.throws(() => fake.assertClean(), /native children still running/);
    }
    await fake.stopNativeChildren();
    assert.ok(await waitFor(() => !isAlive(nativePid)), 'the native child never stopped');
    if (runningBeforeStop) assert.ok(logLines(own).includes(`stopped ${nativePid}`));
    assert.equal(fake.signals.length, signalsBefore, 'a signal was sent after the exchange ended');
    fake.assertClean();
  });

  test(LIFECYCLE_TEST_TITLES[9], async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'stdin-deaf' } });
    const cleanup = observeCleanup(fake);
    const controller = new AbortController();
    const timeoutMs = 50;
    const result = await runGuardedExchange(
      request({ timeoutMs, signal: controller.signal }),
      fake,
      cleanup.observer,
    );
    assert.equal(result.found, true);

    controller.abort();
    result.kill();
    // Past the point where the watchdog (2 x timeoutMs) would have fired.
    await new Promise((resolve) => setTimeout(resolve, timeoutMs * 4));
    assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));

    const own = ownChild(fake);
    assert.ok(own !== undefined && own.pid !== undefined);
    const sent = terminationSignals(fake);
    assert.equal(sent.length, 1, sent.map((call) => `${call.via} ${call.target}`).join(', '));
    assert.equal(Math.abs(sent[0].target), own.pid);
    assert.deepEqual(cleanup.reports, ['pending', 'confirmed']);
    await own.closed;
  });

  test(LIFECYCLE_TEST_TITLES[10], async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'reply' } });
    const cleanup = observeCleanup(fake);
    const controller = new AbortController();
    const outcome = await probeThrough(fake, cleanup).run(controller.signal);
    assert.equal(outcome.ok, true);
    assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));
    const own = ownChild(fake);
    assert.ok(own !== undefined);
    await own.closed;
    const sentBefore = terminationSignals(fake).length;

    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(sentBefore, 1, 'the finished exchange ended its child once');
    assert.equal(terminationSignals(fake).length, sentBefore, 'the late abort signalled again');
    assert.deepEqual(cleanup.reports, ['pending', 'confirmed']);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  test(LIFECYCLE_TEST_TITLES[11], async () => {
    const fake = makeGuard({ codex: { kind: 'enoent' } });
    const cleanup = observeCleanup(fake);
    const result = await runGuardedExchange(request(), fake, cleanup.observer);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(result.found, false);
    assert.deepEqual(cleanup.reports, ['not_started']);
    assert.deepEqual(fake.signals, []);
    assert.deepEqual(fake.starts, [{ requested: 'codex', mapped: 'enoent' }]);
  });

  test(LIFECYCLE_TEST_TITLES[12], async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'reply' } });
    const cleanup = observeCleanup(fake);
    const controller = new AbortController();
    const outcome = await probeThrough(fake, cleanup).run(controller.signal);

    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.stage, 'completed');
    assert.deepEqual(outcome.primary, FIXTURE.rateLimits.primary);
    assert.deepEqual(outcome.secondary, FIXTURE.rateLimits.secondary);
    assert.equal(outcome.planType, 'plus');
    assert.ok(outcome.codexVersion.includes('0.137.0'));
    assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));
    assert.deepEqual(cleanup.reports, ['pending', 'confirmed']);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    await fake.children[0].closed;
  });

  for (const [index, behaviour, reason] of [
    [13, 'hang-ratelimits', 'codex_probe_timeout'],
    [14, 'drift', 'codex_protocol_drift'],
  ] as const) {
    test(LIFECYCLE_TEST_TITLES[index], async () => {
      const unrelatedPath = fakeCodexPath(path.join(root, 'other'));
      const fake = makeGuard({
        codex: { kind: 'app-server', behaviour },
        paths: { [unrelatedPath]: { kind: 'app-server', behaviour: 'stdin-deaf' } },
      });
      const unrelated = startUnrelated(fake, unrelatedPath);
      const cleanup = observeCleanup(fake);
      const outcome = await probeThrough(fake, cleanup, 500).run(new AbortController().signal);

      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.reason, reason);
      const own = ownChild(fake);
      assert.ok(own !== undefined);
      const pid = loggedPid(own);
      assert.ok(pid !== undefined);
      assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));
      await own.closed;
      assert.ok(await waitFor(() => !isAlive(pid)), 'the probe child survived');
      assert.deepEqual(cleanup.reports, ['pending', 'confirmed']);
      assertSpared(fake, unrelated);
      await endUnrelated(unrelated);
    });
  }

  // An error reply says why only in free text, so the probe reports a failed
  // check and keeps nothing of the reply.
  for (const [index, behaviour, stage, methods] of [
    [
      18,
      'error-ratelimits',
      'ratelimits_received',
      ['method initialize', 'method initialized', 'method account/rateLimits/read'],
    ],
    [19, 'error-initialize', 'initialize_received', ['method initialize']],
  ] as const) {
    test(LIFECYCLE_TEST_TITLES[index], async () => {
      const fake = makeGuard({ codex: { kind: 'app-server', behaviour } });
      const cleanup = observeCleanup(fake);
      const probe = probeThrough(fake, cleanup, 10_000);
      const outcome = await probe.run(new AbortController().signal);

      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.reason, 'codex_probe_failed');
      assert.equal(outcome.stage, stage);
      assert.equal(JSON.stringify(outcome).includes(FAKE_ERROR_REPLY_CANARY), false);
      const own = ownChild(fake);
      assert.ok(own !== undefined);
      const pid = loggedPid(own);
      assert.ok(pid !== undefined);
      assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));
      await own.closed;
      assert.ok(await waitFor(() => !isAlive(pid)), 'the probe child survived');
      assert.deepEqual(cleanup.reports, ['pending', 'confirmed']);
      assert.deepEqual(
        logLines(own).filter((line) => line.startsWith('method ')),
        methods,
      );
    });
  }

  // Counted at the child's stdin itself, so a write the runner merely attempts
  // after the abort is caught even though a killed child could not log it.
  test(LIFECYCLE_TEST_TITLES[15], async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'hang-initialize' } });
    const cleanup = observeCleanup(fake);
    const controller = new AbortController();
    const result = await runGuardedExchange(
      request({ timeoutMs: 60_000, signal: controller.signal }),
      fake,
      cleanup.observer,
    );
    assert.ok(result.exchange !== null);
    const [own] = fake.children;
    const stdin = own.child.stdin;
    assert.ok(stdin !== null);
    result.exchange.writeLine(INITIALIZE);
    assert.ok(await waitFor(() => logLines(own).includes('method initialize')));
    assert.equal(own.stdinWrites(), 1);

    controller.abort();
    assert.equal(stdin.destroyed, true, 'stdin must be closed on release');
    result.exchange.writeLine(RATE_LIMITS_READ);
    result.exchange.writeLine(RATE_LIMITS_READ);
    assert.equal(own.stdinWrites(), 1, 'a write was attempted through the cancelled exchange');

    await own.closed;
    const methods = logLines(own).filter((line) => line.startsWith('method '));
    assert.deepEqual(methods, ['method initialize']);
    assert.ok(await waitFor(() => cleanupEnded(cleanup), CLEANUP_WAIT_MS));
    assert.deepEqual(cleanup.reports, ['pending', 'confirmed']);
  });

  test(LIFECYCLE_TEST_TITLES[16], async () => {
    const shell = fakeShellPath(root);
    const fake = makeGuard({
      codex: { kind: 'enoent' },
      shell: { path: shell, behaviour: 'hang' },
    });
    const cleanup = observeCleanup(fake);
    const controller = new AbortController();
    const pending = settle(
      runGuardedExchange(
        request({
          env: { PATH: root, HOME: root, SHELL: shell },
          timeoutMs: 60_000,
          signal: controller.signal,
        }),
        fake,
        cleanup.observer,
      ),
    );
    const shellReady = await waitFor(() => {
      const started = fake.children[0];
      return started !== undefined && loggedPid(started) !== undefined;
    });
    assert.ok(shellReady, 'the login-shell lookup never started');

    controller.abort();
    assertAbortError(await pending);
    const [lookup] = fake.children;
    await lookup.closed;

    assert.equal(lookup.mapped, 'fake-login-shell');
    assert.equal(lookup.detached, undefined, 'the login shell must not lead its own group');
    assert.deepEqual(
      fake.signals.filter((call) => call.via === 'deps'),
      [],
      'no pid or group signal for the lookup',
    );
    assert.deepEqual(
      terminationSignals(fake).map((call) => call.target),
      [lookup.pid],
    );
    // Only the extension-PATH miss reaches the observer; the lookup never does.
    assert.deepEqual(cleanup.reports, ['not_started']);
    assert.equal(fake.children.length, 1, 'codex is never started');
  });

  test(LIFECYCLE_TEST_TITLES[17], async () => {
    const shell = fakeShellPath(root);
    const codex = fakeCodexPath(path.join(root, 'bin'));
    const fake = makeGuard({
      codex: { kind: 'enoent' },
      shell: { path: shell, behaviour: `print ${codex}` },
      paths: { [codex]: { kind: 'app-server', behaviour: 'reply' } },
    });
    const events: string[] = [];
    const childAtStarted: (string | undefined)[] = [];
    const observer: CodexChildObserver = {
      started() {
        events.push('started');
        const latest = fake.children.at(-1);
        childAtStarted.push(latest?.pid !== undefined ? latest.requested : undefined);
      },
      cleanup(value) {
        events.push(value);
      },
    };

    // Nothing to start: no SHELL for the lookup, and no codex under this HOME.
    const missing = await runGuardedExchange(
      request({ env: { PATH: root, HOME: path.join(root, 'empty-home') } }),
      fake,
      observer,
    );
    assert.equal(missing.found, false);
    assert.deepEqual(events, ['not_started']);
    assert.deepEqual(fake.starts, [{ requested: 'codex', mapped: 'enoent' }]);

    events.length = 0;
    const found = await runGuardedExchange(
      request({ env: { PATH: root, HOME: root, SHELL: shell } }),
      fake,
      observer,
    );
    assert.equal(found.found, true);
    assert.equal(found.cliResolver, 'user_shell');
    assert.deepEqual(fake.starts.slice(1), [
      { requested: 'codex', mapped: 'enoent' },
      { requested: shell, mapped: 'fake-login-shell' },
      { requested: codex, mapped: 'fake-app-server' },
    ]);
    // The extension-PATH miss, then the app-server's spawn event; the lookup
    // child, which also started, never reached the observer.
    assert.deepEqual(events, ['not_started', 'started']);
    assert.deepEqual(childAtStarted, [codex]);

    found.kill();
    const [own] = fake.children.filter((entry) => entry.requested === codex);
    assert.ok(own !== undefined);
    const ended = (): boolean => events.includes('confirmed') || events.includes('unconfirmed');
    assert.ok(await waitFor(ended, CLEANUP_WAIT_MS));
    await own.closed;
    assert.deepEqual(events, ['not_started', 'started', 'pending', 'confirmed']);
  });
});
