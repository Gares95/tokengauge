// Self-tests of the fail-closed spawn the Codex lifecycle tests run on, and of
// the production defaults the runner and probe keep when nothing is injected.

import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import {
  CodexAppServerProbe,
  type CodexProbeRunRequest,
} from '../../../../src/adapters/codex/CodexAppServerProbe';
import { DEFAULT_CODEX_SPAWN_DEPS } from '../../../../src/adapters/codex/spawnCodexAppServer';
import {
  APPROVED_SHELLS,
  appServerSpawnOptions,
  createGuardedSpawn,
  detachedOptionAllowed,
  expectedEarlyExitCleanup,
  fakeCodexPath,
  fakeShellPath,
  type GuardedSpawn,
  type GuardPlan,
  OWNS_PROCESS_GROUPS,
  type PassThroughEntry,
  POSIX_PASS_THROUGH,
  RESOLVER_PASS_THROUGH_TITLES,
  runGuardedExchange,
  setCurrentTest,
  UNPLANNED_ABSOLUTE_PATH,
} from '../../../_helpers/fakeCodexSpawn';
import { findRepoRoot } from '../../../_helpers/repoRoot';

const FIXTURE_DIR = path.join(findRepoRoot(), 'test', 'fixtures', 'codex');
const FIXTURE_FILE = path.join(FIXTURE_DIR, 'app-server-ratelimits.json');
const FIXTURE = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8')) as Record<string, unknown>;

// The environment keys these self-tests allow the runner to pass.
const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];

suite('Fake Codex spawn: fail-closed harness', () => {
  let root = '';
  let guard: GuardedSpawn | undefined;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fake-spawn-'));
    guard = undefined;
  });

  teardown(async () => {
    if (guard !== undefined) {
      guard.killRemaining();
      await guard.waitForChildrenClosed();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeGuard(plan: GuardPlan): GuardedSpawn {
    guard = createGuardedSpawn({ root, plan, allowedEnvKeys: ALLOWED_ENV_KEYS });
    return guard;
  }

  function appServerOptions(overrides: childProcess.SpawnOptions = {}): childProcess.SpawnOptions {
    return { ...appServerSpawnOptions(root, { PATH: root, HOME: root }), ...overrides };
  }

  function request(env: Record<string, string>): CodexProbeRunRequest {
    return { args: ['app-server'], env, shell: false, timeoutMs: 4_000, cwd: root };
  }

  function logLines(file: string): string[] {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  }

  test('A bare codex app-server request starts the Node fake through process.execPath', async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'reply' } });
    const result = await runGuardedExchange(request({ PATH: root, HOME: root }), fake);
    try {
      assert.equal(result.found, true);
      assert.equal(result.cliResolver, 'extension_path');
      assert.ok(result.exchange !== null);
      result.exchange.writeLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.deepEqual(await result.exchange.readResult(1), FIXTURE.initialize);
    } finally {
      result.kill();
    }
    await fake.waitForChildrenClosed();

    assert.deepEqual(fake.starts, [{ requested: 'codex', mapped: 'fake-app-server' }]);
    const [started] = fake.children;
    assert.equal(started.child.spawnfile, process.execPath);
    const fixture = path.join(FIXTURE_DIR, 'fake-app-server.cjs');
    assert.deepEqual(started.child.spawnargs.slice(1), [fixture, 'reply', started.logPath]);
    fake.assertClean();
  });

  test('A planned ENOENT for bare codex emits ENOENT and starts nothing', async () => {
    const fake = makeGuard({ codex: { kind: 'enoent' } });
    const child = fake.spawn('codex', ['app-server'], appServerOptions());
    const [error] = (await once(child, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ENOENT');

    const result = await runGuardedExchange(request({ PATH: root, HOME: root }), fake);
    assert.equal(result.found, false);
    assert.equal(result.exchange, null);

    assert.deepEqual(fake.starts, [
      { requested: 'codex', mapped: 'enoent' },
      { requested: 'codex', mapped: 'enoent' },
    ]);
    assert.equal(fake.children.length, 0);
    fake.assertClean();
  });

  test('An absolute path outside the test root is refused, recorded and fails assertClean', () => {
    const fake = makeGuard({});
    assert.throws(
      () => fake.spawn(UNPLANNED_ABSOLUTE_PATH, ['app-server'], appServerOptions()),
      /guarded spawn refused/,
    );
    assert.equal(fake.violations.length, 1);
    assert.ok(fake.violations[0].includes(UNPLANNED_ABSOLUTE_PATH), fake.violations[0]);
    assert.deepEqual(fake.starts, []);
    assert.throws(() => fake.assertClean(), /guarded spawn violations/);
  });

  test('assertClean fails while a started child has not closed and passes once it has', async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'stdin-deaf' } });
    const child = fake.spawn('codex', ['app-server'], appServerOptions());
    assert.throws(() => fake.assertClean(), /children that never closed/);

    child.kill('SIGKILL');
    await once(child, 'close');
    fake.assertClean();
  });

  test('A refused child termination delivers nothing and is recorded, and teardown still ends the child', async () => {
    guard = createGuardedSpawn({
      root,
      plan: { codex: { kind: 'app-server', behaviour: 'stdin-deaf' } },
      allowedEnvKeys: ALLOWED_ENV_KEYS,
      childKillFault: () => true,
    });
    const fake = guard;
    const child = fake.spawn('codex', ['app-server'], appServerOptions());
    const [started] = fake.children;
    assert.ok(started.pid !== undefined);

    assert.equal(child.kill('SIGKILL'), false);
    assert.equal(child.killed, false, 'the refused termination was delivered');
    assert.deepEqual(fake.signals, [
      { target: started.pid, signal: 'SIGKILL', via: 'child', outcome: 'refused' },
    ]);
    assert.deepEqual(
      started.terminationRequests.map((request) => request.succeeded),
      [false],
    );
    assert.equal(started.isClosed(), false);

    fake.killRemaining();
    await started.closed;
    assert.equal(child.killed, true, 'teardown did not end the refused child');
    assert.equal(fake.signals.length, 1, 'teardown went through the refusing wrapper');
  });

  test('A fake kept alive after its input ends stays running until the stop file ends it', async () => {
    const fake = makeGuard({
      codex: { kind: 'app-server', behaviour: 'hang-ratelimits', keepAliveAfterInput: true },
    });
    const child = fake.spawn('codex', ['app-server'], appServerOptions());
    const [started] = fake.children;
    const lines = (): string[] => (fs.existsSync(started.logPath) ? logLines(started.logPath) : []);
    const until = async (condition: () => boolean): Promise<boolean> => {
      const deadline = performance.now() + 1_000;
      while (!condition() && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return condition();
    };
    assert.ok(await until(() => lines().includes(`pid ${child.pid}`)), 'the fake never started');

    child.stdin?.end();
    assert.ok(await until(() => lines().includes('input closed')), 'the input never closed');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(started.hasExited(), false, 'the fake exited when its input ended');
    assert.equal(started.isClosed(), false);

    fs.writeFileSync(`${started.logPath}.stop`, '');
    await started.closed;
    assert.ok(lines().includes(`stopped ${child.pid}`), lines().join(', '));
    assert.deepEqual(fake.signals, [], 'a signal ended the fake');
  });

  test('The detached option fits the start: true for a POSIX app-server, the default on Windows, never for the login shell', () => {
    const cases: [PassThroughEntry['role'], boolean, childProcess.SpawnOptions, boolean][] = [
      ['app-server', false, {}, true],
      ['app-server', false, { detached: false }, true],
      ['app-server', false, { detached: true }, false],
      ['app-server', true, { detached: true }, true],
      ['app-server', true, {}, false],
      ['app-server', true, { detached: false }, false],
    ];
    for (const ownsGroups of [true, false]) {
      cases.push(
        ['login-shell', ownsGroups, {}, true],
        ['login-shell', ownsGroups, { detached: false }, false],
        ['login-shell', ownsGroups, { detached: true }, false],
      );
    }
    for (const [role, ownsGroups, options, allowed] of cases) {
      const label = `${role}, owns groups ${ownsGroups}, ${JSON.stringify(options)}`;
      assert.equal(detachedOptionAllowed(role, ownsGroups, options), allowed, label);
    }
  });

  test('A leftover reads confirmed only when the test saw it gone at or before the report and before its own teardown', () => {
    const present = (atMs: number) => ({ atMs, present: true });
    const gone = (atMs: number) => ({ atMs, present: false });
    const cases: [string, Parameters<typeof expectedEarlyExitCleanup>, string][] = [
      ['present at the report', [[present(10), present(20)], 30, 100], 'unconfirmed'],
      ['seen gone before the report', [[present(10), gone(20)], 30, 100], 'confirmed'],
      ['seen gone in the report turn', [[present(10), gone(30)], 30, 100], 'confirmed'],
      ['gone only after the teardown', [[present(10), gone(150)], 50, 100], 'unconfirmed'],
      ['report after the teardown', [[present(10), gone(120)], 130, 100], 'unconfirmed'],
      ['report before any disappearance', [[present(10), gone(20)], 15, 100], 'unconfirmed'],
      ['seen again after a gone check', [[gone(10), present(20)], 30, 100], 'unconfirmed'],
      ['no observation', [[], 30, 100], 'unconfirmed'],
      ['no report', [[gone(10)], undefined, 100], 'unconfirmed'],
    ];
    for (const [label, args, expected] of cases) {
      assert.equal(expectedEarlyExitCleanup(...args), expected, label);
    }
  });

  test('Runner options outside the expected shape are refused before anything starts', () => {
    const shell = fakeShellPath(root);
    const fake = makeGuard({
      codex: { kind: 'app-server', behaviour: 'reply' },
      shell: { path: shell, behaviour: 'empty' },
    });
    // An app-server start leads its own process group exactly where the OS has
    // them; elsewhere only the default is accepted, so `true` is refused.
    const detachedRefused: readonly childProcess.SpawnOptions[] = OWNS_PROCESS_GROUPS
      ? [{ detached: false }, { detached: undefined }]
      : [{ detached: true }];
    const refused: [childProcess.SpawnOptions, RegExp][] = [
      [{ env: { PATH: root, HOME: root, EXTRA: 'x' } }, /env key outside the allowlist: EXTRA/],
      [{ env: { PATH: root, ELECTRON_RUN_AS_NODE: '1' } }, /sets ELECTRON_RUN_AS_NODE/],
      [{ shell: true }, /shell is not false/],
      [{ stdio: ['pipe', 'pipe', 'inherit'] }, /unexpected stdio/],
      [{ cwd: path.join(root, 'elsewhere') }, /unexpected cwd/],
    ];
    for (const overrides of detachedRefused) {
      refused.push([overrides, /unexpected option detached/]);
    }
    for (const [overrides, message] of refused) {
      const options = appServerOptions(overrides);
      assert.throws(() => fake.spawn('codex', ['app-server'], options), message);
    }
    // The login-shell lookup never leads a process group.
    const shellOptions: childProcess.SpawnOptions = {
      shell: false,
      env: { PATH: root, HOME: root, SHELL: shell },
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: root,
      detached: true,
    };
    const shellArgs = ['-lc', 'command -v codex'];
    assert.throws(() => fake.spawn(shell, shellArgs, shellOptions), /unexpected option detached/);
    assert.equal(fake.violations.length, refused.length + 1);
    assert.deepEqual(fake.starts, []);
    assert.equal(fake.children.length, 0);
  });

  test('ELECTRON_RUN_AS_NODE is added only to the real spawn, never to the runner options', async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'exit-early' } });
    const runnerOptions = appServerOptions();
    const child = fake.spawn('codex', ['app-server'], runnerOptions);
    await once(child, 'close');

    assert.deepEqual(runnerOptions.env, { PATH: root, HOME: root });
    const [started] = fake.children;
    assert.equal(started.env.ELECTRON_RUN_AS_NODE, '1');
    assert.deepEqual(logLines(started.logPath), [`pid ${child.pid}`]);
    fake.assertClean();
  });

  test('The reply fake answers with the fixture shapes and logs only its pid and methods', async () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'reply' } });
    const child = fake.spawn('codex', ['app-server'], appServerOptions());
    const { stdin, stdout } = child;
    assert.ok(stdin !== null && stdout !== null);
    const replies = createInterface({ input: stdout });
    const exchange = async (id: number, method: string): Promise<unknown> => {
      const reply = once(replies, 'line');
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: {} })}\n`);
      const [line] = (await reply) as [string];
      return JSON.parse(line);
    };

    assert.deepEqual(await exchange(1, 'initialize'), {
      jsonrpc: '2.0',
      id: 1,
      result: FIXTURE.initialize,
    });
    assert.deepEqual(await exchange(2, 'account/rateLimits/read'), {
      jsonrpc: '2.0',
      id: 2,
      result: { rateLimits: FIXTURE.rateLimits, rateLimitsByLimitId: FIXTURE.rateLimitsByLimitId },
    });
    stdin.end();
    await once(child, 'close');

    assert.deepEqual(logLines(fake.children[0].logPath), [
      `pid ${child.pid}`,
      'method initialize',
      'method account/rateLimits/read',
    ]);
    fake.assertClean();
  });

  test('A planned launcher starts the fake app-server as its own child', async () => {
    const launcher = { kind: 'launcher', mode: 'wait', childBehaviour: 'exit-early' } as const;
    const fake = makeGuard({ codex: launcher });
    const child = fake.spawn('codex', ['app-server'], appServerOptions());
    await once(child, 'close');

    assert.deepEqual(fake.starts, [{ requested: 'codex', mapped: 'fake-launcher' }]);
    const lines = logLines(fake.children[0].logPath).sort();
    assert.equal(lines.length, 2);
    const nativePid = /^child (\d+)$/.exec(lines[0])?.[1];
    assert.ok(nativePid !== undefined && nativePid !== String(child.pid), lines.join(', '));
    assert.equal(lines[1], `pid ${nativePid}`);
    fake.assertClean();
  });

  test('A planned login shell resolves a planned codex path for the runner', async () => {
    const shell = fakeShellPath(root);
    const codex = fakeCodexPath(path.join(root, 'bin'));
    const fake = makeGuard({
      codex: { kind: 'enoent' },
      shell: { path: shell, behaviour: `print ${codex}` },
      paths: { [codex]: { kind: 'app-server', behaviour: 'reply' } },
    });
    const env = { PATH: root, HOME: root, SHELL: shell };
    const result = await runGuardedExchange(request(env), fake);
    result.kill();
    await fake.waitForChildrenClosed();

    assert.equal(result.found, true);
    assert.equal(result.cliResolver, 'user_shell');
    assert.deepEqual(fake.starts, [
      { requested: 'codex', mapped: 'enoent' },
      { requested: shell, mapped: 'fake-login-shell' },
      { requested: codex, mapped: 'fake-app-server' },
    ]);
    fake.assertClean();
  });
});

// The keys a pass-through entry in these self-tests expects, and the wider set
// the guard itself allows, so that an entry check is what refuses the extra key.
const PASS_ENV_KEYS = ['PATH', 'HOME', 'SHELL'];
const PASS_ALLOWED_ENV_KEYS = [...PASS_ENV_KEYS, 'NVM_DIR'];
const SHELL_ARGS = ['-lc', 'command -v codex'];

suite('Fake Codex spawn: pass-through limits', () => {
  let root = '';
  let guard: GuardedSpawn | undefined;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fake-pass-'));
    guard = undefined;
    // The harness authorizes pass-through by the title set here. These tests
    // stand in for one of the listed resolver tests unless they set their own.
    setCurrentTest(RESOLVER_PASS_THROUGH_TITLES[0]);
  });

  teardown(async () => {
    setCurrentTest(undefined);
    if (guard !== undefined) {
      guard.killRemaining();
      await guard.waitForChildrenClosed();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeGuard(guardRoot: string, plan: GuardPlan): GuardedSpawn {
    guard = createGuardedSpawn({ root: guardRoot, plan, allowedEnvKeys: PASS_ALLOWED_ENV_KEYS });
    return guard;
  }

  function appServerEntry(file: string): PassThroughEntry {
    return {
      path: file,
      source: 'temp-root',
      role: 'app-server',
      args: ['app-server'],
      envKeys: PASS_ENV_KEYS,
    };
  }

  function shellEntry(file: string): PassThroughEntry {
    return {
      path: file,
      source: 'system-shell',
      role: 'login-shell',
      args: SHELL_ARGS,
      envKeys: PASS_ENV_KEYS,
    };
  }

  function appServerOptions(cwd: string): childProcess.SpawnOptions {
    return appServerSpawnOptions(cwd, { PATH: cwd, HOME: cwd, SHELL: cwd });
  }

  function shellOptions(env: Record<string, string>): childProcess.SpawnOptions {
    return { shell: false, env, stdio: ['ignore', 'pipe', 'ignore'], cwd: root };
  }

  function writeStandIn(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(file, 0o755);
  }

  function assertRefused(fake: GuardedSpawn, start: () => unknown, reason: RegExp): void {
    assert.throws(start, /guarded spawn refused/);
    const problems = fake.violations.join('; ');
    assert.ok(
      fake.violations.some((problem) => reason.test(problem)),
      `expected ${reason}: ${problems}`,
    );
    assert.throws(() => fake.assertClean(), /guarded spawn violations/);
    assert.deepEqual(fake.starts, []);
    assert.deepEqual(fake.children, []);
  }

  test('A pass-through entry outside the test root is refused and nothing starts', () => {
    const outside = UNPLANNED_ABSOLUTE_PATH;
    const fake = makeGuard(root, { passThrough: [appServerEntry(outside)] });
    const start = () => fake.spawn(outside, ['app-server'], appServerOptions(root));
    assertRefused(fake, start, /outside the test root/);
  });

  test('A pass-through path through a symlink that leaves the test root is refused', () => {
    const inner = path.join(root, 'inner');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(inner);
    writeStandIn(path.join(outside, 'codex'));
    fs.symlinkSync(outside, path.join(inner, 'linked'), 'junction');
    const requested = path.join(inner, 'linked', 'codex');
    const fake = makeGuard(inner, { passThrough: [appServerEntry(requested)] });
    const start = () => fake.spawn(requested, ['app-server'], appServerOptions(inner));
    assertRefused(fake, start, /resolves outside the test root/);
  });

  test('A pass-through entry under a test root that is itself a symlink is refused', () => {
    const elsewhere = path.join(root, 'elsewhere');
    writeStandIn(path.join(elsewhere, 'codex'));
    const linkedRoot = path.join(root, 'linked-root');
    fs.symlinkSync(elsewhere, linkedRoot, 'junction');
    const requested = path.join(linkedRoot, 'codex');
    const fake = makeGuard(linkedRoot, { passThrough: [appServerEntry(requested)] });
    const start = () => fake.spawn(requested, ['app-server'], appServerOptions(linkedRoot));
    assertRefused(fake, start, /test root is a symbolic link/);
  });

  test('The approved shell with arguments other than its entry is refused', () => {
    const shell = APPROVED_SHELLS[0];
    const fake = makeGuard(root, { passThrough: [shellEntry(shell)] });
    const env = { PATH: root, HOME: root, SHELL: shell };
    const start = () => fake.spawn(shell, ['-c', 'command -v codex; id'], shellOptions(env));
    assertRefused(fake, start, /unexpected arguments/);
  });

  test('The approved shell with an environment key outside its entry is refused', () => {
    const shell = APPROVED_SHELLS[0];
    const fake = makeGuard(root, { passThrough: [shellEntry(shell)] });
    const env = { PATH: root, HOME: root, SHELL: shell, NVM_DIR: root };
    const start = () => fake.spawn(shell, SHELL_ARGS, shellOptions(env));
    assertRefused(fake, start, /environment keys differ/);
  });

  test('A shell other than the approved bash is refused', () => {
    const other = '/bin/sh';
    const fake = makeGuard(root, { passThrough: [shellEntry(other)] });
    const env = { PATH: root, HOME: root, SHELL: other };
    const start = () => fake.spawn(other, ['-c', 'command -v codex'], shellOptions(env));
    assertRefused(fake, start, /not the approved shell/);
  });

  test('Bare codex is never pass-through: it stays a planned fake or ENOENT', async () => {
    const entry: PassThroughEntry = { ...appServerEntry(root), path: 'codex' };
    const planned = makeGuard(root, { codex: { kind: 'enoent' }, passThrough: [entry] });
    const child = planned.spawn('codex', ['app-server'], appServerOptions(root));
    const [error] = (await once(child, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ENOENT');
    assert.deepEqual(planned.starts, [{ requested: 'codex', mapped: 'enoent' }]);
    assert.deepEqual(planned.children, []);
    assert.ok(planned.violations.some((problem) => /bare codex/.test(problem)));
    assert.throws(() => planned.assertClean(), /guarded spawn violations/);

    const unplanned = makeGuard(root, { passThrough: [entry] });
    const start = () => unplanned.spawn('codex', ['app-server'], appServerOptions(root));
    assertRefused(unplanned, start, /bare codex/);
  });

  test('A pass-through entry declared outside the listed resolver tests is refused', function () {
    setCurrentTest(this.test?.title);
    const standIn = path.join(root, 'codex');
    writeStandIn(standIn);
    const fake = makeGuard(root, { passThrough: [appServerEntry(standIn)] });
    const start = () => fake.spawn(standIn, ['app-server'], appServerOptions(root));
    assertRefused(fake, start, /outside the listed resolver tests/);
  });

  test('An approved stand-in in the test root starts once and is recorded', async () => {
    const standIn = path.join(root, 'bin', 'codex');
    writeStandIn(standIn);
    const fake = makeGuard(root, { passThrough: [appServerEntry(standIn)] });
    const start = () => fake.spawn(standIn, ['app-server'], appServerOptions(root));
    if (POSIX_PASS_THROUGH) {
      const child = start();
      await fake.children[0].closed;
      assert.equal(child.spawnfile, standIn);
      assert.deepEqual(fake.starts, [{ requested: standIn, mapped: 'pass-through' }]);
      assert.equal(fake.children.length, 1);
      assert.equal(fake.children[0].env.ELECTRON_RUN_AS_NODE, undefined);
      fake.assertClean();
    } else {
      // Windows has no approved shell or executable bits: every pass-through
      // start is refused there.
      assertRefused(fake, start, /pass-through is POSIX-only/);
    }
  });
});

const FULL_HOST_ENV: NodeJS.ProcessEnv = {
  PATH: '/opt/tools/bin',
  HOME: '/home/dev',
  CODEX_HOME: '/home/dev/.codex',
  XDG_CONFIG_HOME: '/home/dev/.config',
  XDG_DATA_HOME: '/home/dev/.local/share',
  XDG_STATE_HOME: '/home/dev/.local/state',
  XDG_CACHE_HOME: '/home/dev/.cache',
  XDG_RUNTIME_DIR: '/run/user/1000',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'en_US.UTF-8',
  LC_CTYPE: 'en_US.UTF-8',
  SHELL: '/bin/bash',
  USER: 'dev',
  LOGNAME: 'dev',
  TERM: 'xterm-256color',
  TMPDIR: '/tmp',
  NVM_DIR: '/home/dev/.nvm',
  NVM_BIN: '/home/dev/.nvm/versions/node/v22.11.0/bin',
  USERPROFILE: 'C:\\Users\\dev',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
  EDITOR: 'vim',
  UNLISTED_SETTING: 'never forwarded',
};

// The allowlist adds these four keys on win32 only.
const WIN32_EXPECTED_ENV: Readonly<Record<string, string>> = {
  USERPROFILE: 'C:\\Users\\dev',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
};

// What the allowlist forwarded from FULL_HOST_ENV before hostEnv existed.
const FULL_EXPECTED_ENV: Readonly<Record<string, string>> = {
  PATH: '/opt/tools/bin',
  HOME: '/home/dev',
  CODEX_HOME: '/home/dev/.codex',
  XDG_CONFIG_HOME: '/home/dev/.config',
  XDG_DATA_HOME: '/home/dev/.local/share',
  XDG_STATE_HOME: '/home/dev/.local/state',
  XDG_CACHE_HOME: '/home/dev/.cache',
  XDG_RUNTIME_DIR: '/run/user/1000',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'en_US.UTF-8',
  LC_CTYPE: 'en_US.UTF-8',
  SHELL: '/bin/bash',
  USER: 'dev',
  LOGNAME: 'dev',
  TERM: 'xterm-256color',
  TMPDIR: '/tmp',
  NVM_DIR: '/home/dev/.nvm',
  NVM_BIN: '/home/dev/.nvm/versions/node/v22.11.0/bin',
  ...(process.platform === 'win32' ? WIN32_EXPECTED_ENV : {}),
};

const SPARSE_HOST_ENV: NodeJS.ProcessEnv = {
  HOME: '/home/dev',
  LANG: 'C.UTF-8',
  UNLISTED_SETTING: 'never forwarded',
};

const SPARSE_EXPECTED_ENV: Readonly<Record<string, string>> = {
  PATH: '',
  HOME: '/home/dev',
  LANG: 'C.UTF-8',
};

// Builds a probe request and returns the environment it carried. With
// `processEnv`, process.env is that fixed map only while the probe is
// constructed and run() builds the request synchronously, so the real
// environment is never read.
async function envOfRequest(options: {
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly processEnv?: NodeJS.ProcessEnv;
}): Promise<Readonly<Record<string, string>> | undefined> {
  let captured: Readonly<Record<string, string>> | undefined;
  const saved = process.env;
  if (options.processEnv !== undefined) process.env = options.processEnv;
  let run: ReturnType<CodexAppServerProbe['run']>;
  try {
    const probe = new CodexAppServerProbe({
      extensionVersion: '1.2.3',
      ...(options.hostEnv !== undefined ? { hostEnv: options.hostEnv } : {}),
      runner: async (request) => {
        captured = request.env;
        throw new Error('the request is all this test needs');
      },
    });
    run = probe.run();
  } finally {
    process.env = saved;
  }
  const result = await run;
  assert.equal(result.ok, false);
  return captured;
}

suite('Codex runner and probe defaults', () => {
  test("The runner's default spawn dependency is Node's own spawn", () => {
    assert.equal(DEFAULT_CODEX_SPAWN_DEPS.spawn, childProcess.spawn);
    assert.ok(Object.isFrozen(DEFAULT_CODEX_SPAWN_DEPS));
  });

  // Replaced only for the call: nothing is signalled.
  test("The runner's default kill dependency is process.kill", () => {
    const calls: [number, string | number | undefined][] = [];
    const realKill = process.kill;
    process.kill = (pid: number, signal?: string | number): true => {
      calls.push([pid, signal]);
      return true;
    };
    try {
      DEFAULT_CODEX_SPAWN_DEPS.kill(-4242, 'SIGKILL');
      DEFAULT_CODEX_SPAWN_DEPS.kill(-4242, 0);
    } finally {
      process.kill = realKill;
    }
    assert.deepEqual(calls, [
      [-4242, 'SIGKILL'],
      [-4242, 0],
    ]);
  });

  test('A probe without hostEnv forwards the same allowlisted environment as before', async () => {
    const cases = [
      { host: FULL_HOST_ENV, expected: FULL_EXPECTED_ENV },
      { host: SPARSE_HOST_ENV, expected: SPARSE_EXPECTED_ENV },
    ];
    for (const { host, expected } of cases) {
      assert.deepEqual(await envOfRequest({ processEnv: host }), expected);
      assert.deepEqual(await envOfRequest({ hostEnv: host }), expected);
    }
  });
});
