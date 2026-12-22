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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
  extra: Pick<GuardedSpawnOptions, 'plan' | 'killFault' | 'forcedPid'>,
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
});
