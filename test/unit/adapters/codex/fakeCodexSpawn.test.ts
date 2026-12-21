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
  createGuardedSpawn,
  fakeCodexPath,
  fakeShellPath,
  type GuardedSpawn,
  type GuardPlan,
  runGuardedExchange,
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
    return {
      shell: false,
      env: { PATH: root, HOME: root },
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: root,
      ...overrides,
    };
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

  test('Runner options outside the expected shape are refused before anything starts', () => {
    const fake = makeGuard({ codex: { kind: 'app-server', behaviour: 'reply' } });
    const refused: readonly [childProcess.SpawnOptions, RegExp][] = [
      [{ env: { PATH: root, HOME: root, EXTRA: 'x' } }, /env key outside the allowlist: EXTRA/],
      [{ env: { PATH: root, ELECTRON_RUN_AS_NODE: '1' } }, /sets ELECTRON_RUN_AS_NODE/],
      [{ shell: true }, /shell is not false/],
      [{ stdio: ['pipe', 'pipe', 'inherit'] }, /unexpected stdio/],
      [{ cwd: path.join(root, 'elsewhere') }, /unexpected cwd/],
      [{ detached: false }, /unexpected option detached/],
    ];
    for (const [overrides, message] of refused) {
      const options = appServerOptions(overrides);
      assert.throws(() => fake.spawn('codex', ['app-server'], options), message);
    }
    assert.equal(fake.violations.length, refused.length);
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
