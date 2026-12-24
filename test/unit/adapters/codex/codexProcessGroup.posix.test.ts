// Process-group signalling failures of the Codex app-server runner. POSIX only:
// Windows has no process groups and the runner ends its direct child there, so
// these cases cannot arise on it. The suite skips once, in suiteSetup, on the
// platform alone; every Windows lifecycle and cleanup case lives in
// codexProcessLifecycle.test.ts and runs everywhere.
//
// Failures are injected through the guarded `kill` dependency; the processes
// are real Node fakes. The launcher's native fake ignores its input, so only a
// signal to the group can end it.

import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { CodexProbeRunRequest } from '../../../../src/adapters/codex/CodexAppServerProbe';
import type { CodexChildCleanup } from '../../../../src/adapters/codex/spawnCodexAppServer';
import {
  createGuardedSpawn,
  type GuardedChild,
  type GuardedSpawn,
  type GuardedSpawnOptions,
  runGuardedExchange,
  setCurrentTest,
  terminationSignals,
} from '../../../_helpers/fakeCodexSpawn';

export const PROCESS_GROUP_TEST_TITLES: readonly string[] = [
  'A refused group signal falls back to the leader and ends unconfirmed at the bound',
  'An EPERM group probe while only zombies remain keeps polling until ESRCH confirms',
  'A pid that is not a real process id is never signalled',
  'A leader that exits on its own is never signalled to end, even while its group number still answers',
];

const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];
const POLL_STEP_MS = 25;
const POLL_BOUND_MS = 2_000;
// The runner's 2 s cleanup bound plus room for the last poll.
const CLEANUP_WAIT_MS = 3_000;
const TEST_TIMEOUT_MS = 10_000;

let root = '';
let guards: GuardedSpawn[] = [];

function makeGuard(
  dir: string,
  extra: Pick<GuardedSpawnOptions, 'plan' | 'killFault' | 'forcedPid' | 'nullSignalPresent'>,
): GuardedSpawn {
  const guard = createGuardedSpawn({ root: dir, allowedEnvKeys: ALLOWED_ENV_KEYS, ...extra });
  guards.push(guard);
  return guard;
}

function request(dir: string, signal: AbortSignal): CodexProbeRunRequest {
  return {
    args: ['app-server'],
    env: { PATH: dir, HOME: dir },
    shell: false,
    timeoutMs: 60_000,
    cwd: dir,
    signal,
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

function childPid(entry: GuardedChild): number | undefined {
  const line = logLines(entry).find((candidate) => candidate.startsWith('child '));
  return line === undefined ? undefined : Number(line.slice('child '.length));
}

function ended(reports: readonly CodexChildCleanup[]): boolean {
  return reports.includes('confirmed') || reports.includes('unconfirmed');
}

function groupProbes(guard: GuardedSpawn, pid: number): string[] {
  return guard.signals
    .filter((call) => call.target === -pid && call.signal === 0)
    .map((call) => call.outcome);
}

interface ScriptedChild extends EventEmitter {
  readonly pid: number;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

interface Scripted {
  readonly spawn: GuardedSpawn['spawn'];
  readonly kill: GuardedSpawn['kill'];
  // `deps <target> <signal>` or `child <signal>`, in order.
  readonly signals: string[];
}

// Starts no process, so the exit and the watchdog deadline land at chosen
// times. After the exit the null-signal check answers present `present`
// times, as a reused group number would, then ESRCH.
function scriptedLeader(exitAfterMs: number | undefined, present: number): Scripted {
  const signals: string[] = [];
  let child: ScriptedChild | undefined;
  let presentLeft = present;
  const exited = (): boolean =>
    child !== undefined && (child.exitCode !== null || child.signalCode !== null);
  const end = (code: number | null, signal: NodeJS.Signals | null): void => {
    const ending = child;
    if (ending === undefined || exited()) return;
    ending.exitCode = code;
    ending.signalCode = signal;
    ending.emit('exit', code, signal);
    ending.stdout.end();
    ending.stderr.end();
    setImmediate(() => ending.emit('close', code, signal));
  };
  const spawn = (): ScriptedChild => {
    const started = Object.assign(new EventEmitter(), {
      pid: 4_200_001,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: (signal?: NodeJS.Signals | number): boolean => {
        signals.push(`child ${String(signal)}`);
        setImmediate(() => end(null, 'SIGKILL'));
        return true;
      },
    }) as ScriptedChild;
    child = started;
    setImmediate(() => started.emit('spawn'));
    if (exitAfterMs !== undefined) setTimeout(() => end(0, null), exitAfterMs);
    return started;
  };
  const kill = (target: number, signal: NodeJS.Signals | 0): void => {
    signals.push(`deps ${target} ${String(signal)}`);
    if (signal !== 0) {
      setImmediate(() => end(null, signal));
      return;
    }
    if (!exited()) return;
    if (presentLeft > 0) {
      presentLeft -= 1;
      return;
    }
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  };
  return { spawn: spawn as unknown as GuardedSpawn['spawn'], kill, signals };
}

suite('Codex process group — POSIX signalling failures', () => {
  suiteSetup(function () {
    if (process.platform === 'win32') this.skip();
  });

  setup(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-group-'));
    guards = [];
    setCurrentTest(this.currentTest?.title);
  });

  teardown(async () => {
    const current = guards;
    guards = [];
    setCurrentTest(undefined);
    try {
      for (const guard of current) await guard.stopNativeChildren();
      for (const guard of current) guard.assertClean();
    } finally {
      for (const guard of current) {
        guard.killRemaining();
        await guard.waitForChildrenClosed();
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // With the group refused, only the leader can be ended; its native child
  // keeps the group alive, so nothing may be reported as confirmed.
  test(PROCESS_GROUP_TEST_TITLES[0], async function () {
    this.timeout(TEST_TIMEOUT_MS);
    const fake = makeGuard(root, {
      plan: { codex: { kind: 'launcher', mode: 'wait', childBehaviour: 'stdin-deaf' } },
      killFault: (target) => (target < 0 ? 'EPERM' : undefined),
    });
    const reports: CodexChildCleanup[] = [];
    const controller = new AbortController();
    const result = await runGuardedExchange(request(root, controller.signal), fake, {
      cleanup: (value) => reports.push(value),
    });
    assert.equal(result.found, true);
    const [launcher] = fake.children;
    const nativeReady = await waitFor(() => {
      const native = childPid(launcher);
      return native !== undefined && logLines(launcher).includes(`pid ${native}`);
    });
    assert.ok(nativeReady, 'the native child never started');
    const nativePid = childPid(launcher);
    const leaderPid = launcher.pid;
    assert.ok(nativePid !== undefined && leaderPid !== undefined);

    controller.abort();
    assert.ok(await waitFor(() => ended(reports), CLEANUP_WAIT_MS), 'cleanup never ended');
    const probesAtEnd = groupProbes(fake, leaderPid).length;
    await new Promise((resolve) => setTimeout(resolve, POLL_STEP_MS * 4));

    assert.deepEqual(reports, ['pending', 'unconfirmed']);
    assert.deepEqual(
      terminationSignals(fake).map((call) => [call.via, call.target, call.outcome]),
      [
        ['deps', -leaderPid, 'EPERM'],
        ['child', leaderPid, 'delivered'],
      ],
    );
    const probes = groupProbes(fake, leaderPid);
    assert.ok(probes.length > 1, 'polling must continue after a refused probe');
    assert.ok(probes.every((outcome) => outcome === 'EPERM'));
    assert.equal(probes.length, probesAtEnd, 'nothing may be signalled once cleanup has ended');
    assert.ok(launcher.hasExited(), 'the leader fallback ended the launcher');
    assert.ok(isAlive(nativePid), 'the native child was never reached');

    // The test's own leftover: end it so the launcher's pipes close.
    process.kill(nativePid, 'SIGKILL');
    assert.ok(await waitFor(() => launcher.isClosed()), 'the launcher never closed');
  });

  test(PROCESS_GROUP_TEST_TITLES[1], async function () {
    this.timeout(TEST_TIMEOUT_MS);
    let firstProbe = true;
    const fake = makeGuard(root, {
      plan: { codex: { kind: 'launcher', mode: 'wait', childBehaviour: 'stdin-deaf' } },
      killFault: (target, signal) => {
        if (target >= 0 || signal !== 0 || !firstProbe) return undefined;
        firstProbe = false;
        return 'EPERM';
      },
    });
    const reports: CodexChildCleanup[] = [];
    const probesAtReport: string[][] = [];
    const controller = new AbortController();
    const result = await runGuardedExchange(request(root, controller.signal), fake, {
      cleanup: (value) => {
        reports.push(value);
        const leader = fake.children[0]?.pid;
        probesAtReport.push(leader === undefined ? [] : groupProbes(fake, leader));
      },
    });
    assert.equal(result.found, true);
    const [launcher] = fake.children;
    assert.ok(await waitFor(() => childPid(launcher) !== undefined), 'no native child');
    const nativePid = childPid(launcher);
    assert.ok(nativePid !== undefined && launcher.pid !== undefined);

    controller.abort();
    assert.ok(await waitFor(() => ended(reports), CLEANUP_WAIT_MS), 'cleanup never ended');

    assert.deepEqual(reports, ['pending', 'confirmed']);
    assert.deepEqual(probesAtReport[0], [], 'no probe before the termination request');
    const atConfirmed = probesAtReport[1];
    assert.equal(atConfirmed[0], 'EPERM', 'the first probe answered EPERM');
    assert.equal(atConfirmed.at(-1), 'ESRCH', 'confirmed before the probe answered ESRCH');
    assert.equal(atConfirmed.filter((outcome) => outcome === 'ESRCH').length, 1);
    assert.ok(atConfirmed.length >= 2, 'polling continued after EPERM');
    assert.ok(await waitFor(() => !isAlive(nativePid)), 'the native child survived');
    assert.ok(await waitFor(() => launcher.isClosed()), 'the launcher never closed');
  });

  // Node never reports such a pid for a started child; the values are forced
  // on real children, which the runner then ends through their own handle.
  test(PROCESS_GROUP_TEST_TITLES[2], async function () {
    this.timeout(TEST_TIMEOUT_MS);
    const forced = [undefined, 0, 1, 1.5];
    const cases = await Promise.all(
      forced.map(async (value, index) => {
        const dir = path.join(root, `case-${index}`);
        fs.mkdirSync(dir);
        const fake = makeGuard(dir, {
          plan: { codex: { kind: 'app-server', behaviour: 'hang-ratelimits' } },
          forcedPid: { value },
        });
        const reports: CodexChildCleanup[] = [];
        const controller = new AbortController();
        const result = await runGuardedExchange(request(dir, controller.signal), fake, {
          cleanup: (report) => reports.push(report),
        });
        assert.equal(result.found, true);
        const [started] = fake.children;
        assert.equal(started.child.pid, value, 'the forced pid reaches the runner');
        controller.abort();
        result.kill();
        await waitFor(() => ended(reports), CLEANUP_WAIT_MS);
        await started.closed;
        return { value, fake, reports, started };
      }),
    );

    for (const { value, fake, reports, started } of cases) {
      const label = `pid ${String(value)}`;
      assert.deepEqual(
        fake.signals.filter((call) => call.via === 'deps'),
        [],
        `${label}: the kill dependency was called`,
      );
      assert.deepEqual(
        fake.signals.map((call) => [call.via, call.target]),
        [['child', started.pid]],
        `${label}: only the child's own handle is signalled`,
      );
      // Without a usable group id there is no evidence, so no confirmation.
      assert.deepEqual(reports, ['pending', 'unconfirmed'], label);
    }
  });

  // Once the exit is reported the leader has been reaped, and its group number
  // may belong to someone else: every later trigger must stay silent, and only
  // ESRCH confirms. An attempt cancelled before the exit still ends its group.
  test(PROCESS_GROUP_TEST_TITLES[3], async function () {
    this.timeout(TEST_TIMEOUT_MS);
    // A real fake that exits at once; its group answers present five times.
    let presentLeft = 5;
    const fake = makeGuard(root, {
      plan: { codex: { kind: 'app-server', behaviour: 'exit-early' } },
      nullSignalPresent: (target) => {
        if (target >= 0 || presentLeft === 0) return false;
        presentLeft -= 1;
        return true;
      },
    });
    const reports: CodexChildCleanup[] = [];
    const probesAtReport: string[][] = [];
    const controller = new AbortController();
    const result = await runGuardedExchange(request(root, controller.signal), fake, {
      cleanup: (value) => {
        reports.push(value);
        const leader = fake.children[0]?.pid;
        probesAtReport.push(leader === undefined ? [] : groupProbes(fake, leader));
      },
    });
    assert.equal(result.found, true);
    const [leader] = fake.children;
    const pid = leader.pid;
    assert.ok(pid !== undefined);
    const answered = await waitFor(() => groupProbes(fake, pid).includes('present'));
    assert.ok(answered, 'the group number never answered present');
    controller.abort();
    result.kill();
    leader.child.emit('error', new Error('a late error after the exit'));
    const atTriggers = { reports: [...reports], presentLeft };
    assert.ok(await waitFor(() => ended(reports), CLEANUP_WAIT_MS), 'cleanup never ended');
    await leader.closed;

    // The watchdog's deadline passes inside the present window: scripted, so
    // the exit comes at 10 ms and the deadline at 100 ms.
    fs.mkdirSync(path.join(root, 'watchdog'));
    const watchdogGuard = makeGuard(path.join(root, 'watchdog'), { plan: {} });
    const exitsFirst = scriptedLeader(10, 5);
    const watchdogReports: CodexChildCleanup[] = [];
    const watchdogStart = performance.now();
    await runGuardedExchange(
      { ...request(watchdogGuard.root, new AbortController().signal), timeoutMs: 50 },
      { ...watchdogGuard, spawn: exitsFirst.spawn, kill: exitsFirst.kill },
      { cleanup: (value) => watchdogReports.push(value) },
    );
    assert.ok(await waitFor(() => ended(watchdogReports), CLEANUP_WAIT_MS));
    assert.ok(await waitFor(() => performance.now() - watchdogStart > 150));

    // Cancelled before its exit: the leader is still ours, so the group ends once.
    fs.mkdirSync(path.join(root, 'cancel'));
    const cancelGuard = makeGuard(path.join(root, 'cancel'), { plan: {} });
    const runs = scriptedLeader(undefined, 0);
    const cancelReports: CodexChildCleanup[] = [];
    const cancel = new AbortController();
    const running = await runGuardedExchange(
      request(cancelGuard.root, cancel.signal),
      { ...cancelGuard, spawn: runs.spawn, kill: runs.kill },
      { cleanup: (value) => cancelReports.push(value) },
    );
    cancel.abort();
    assert.ok(await waitFor(() => ended(cancelReports), CLEANUP_WAIT_MS));
    running.kill();
    cancel.abort();

    const terminating = (signals: readonly string[]): string[] =>
      signals.filter((entry) => !entry.endsWith(' 0'));
    const probes = (signals: readonly string[]): number =>
      signals.filter((entry) => entry.endsWith(' 0')).length;
    assert.deepEqual(
      {
        exitedFirst: {
          terminationSignals: terminationSignals(fake).map((call) => `${call.via} ${call.target}`),
          triggersInsideWindow: atTriggers.presentLeft > 0 && atTriggers.presentLeft < 5,
          reportsAtTriggers: atTriggers.reports,
          probes: groupProbes(fake, pid),
          reports,
          probesAtReport,
        },
        watchdog: {
          terminationSignals: terminating(exitsFirst.signals),
          probes: probes(exitsFirst.signals),
          reports: watchdogReports,
        },
        cancelledFirst: {
          terminationSignals: terminating(runs.signals),
          reports: cancelReports,
        },
      },
      {
        exitedFirst: {
          terminationSignals: [],
          triggersInsideWindow: true,
          reportsAtTriggers: ['pending'],
          probes: ['present', 'present', 'present', 'present', 'present', 'ESRCH'],
          reports: ['pending', 'confirmed'],
          probesAtReport: [[], ['present', 'present', 'present', 'present', 'present', 'ESRCH']],
        },
        watchdog: {
          terminationSignals: [],
          probes: 6,
          reports: ['pending', 'confirmed'],
        },
        cancelledFirst: {
          terminationSignals: ['deps -4200001 SIGKILL'],
          reports: ['pending', 'confirmed'],
        },
      },
    );
  });
});
