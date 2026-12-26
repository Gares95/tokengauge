import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function packageInputs(env) {
  assert.equal(env.GITHUB_REPOSITORY, 'Gares95/tokengauge');
  assert.equal(env.GITHUB_REF_PROTECTED, 'true');
  assert.match(env.GITHUB_SHA, /^[0-9a-f]{40}$/);
  const candidate = env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  if (candidate) {
    assert.equal(env.GITHUB_REF, 'refs/heads/main');
    assert.equal(env.GITHUB_REF_NAME, 'main');
    assert.equal(env.EXPECTED_COMMIT, env.GITHUB_SHA);
  } else {
    assert.equal(env.GITHUB_EVENT_NAME, 'push');
    assert.equal(env.GITHUB_REF, `refs/tags/${env.GITHUB_REF_NAME}`);
    assert.match(env.GITHUB_REF_NAME, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  }
  const expected = candidate ? env.CANDIDATE_SHA256 : env.APPROVED_SHA;
  assert.match(expected, /^[0-9a-f]{64}$/);
  return { candidate, expected };
}

if (import.meta.main) {
  const { candidate } = packageInputs(process.env);
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  assert.equal(process.version, 'v24.22.1');
  assert.equal(execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim(), '11.19.1');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
  assert.equal(git('rev-parse', 'HEAD'), process.env.GITHUB_SHA);
  git('diff', '--cached', '--quiet', 'HEAD');
  const epoch = git('show', '-s', '--format=%ct', 'HEAD');
  assert.match(epoch, /^[1-9]\d*$/);

  // vsce inherits file modes. A umask applied only after checkout leaves
  // existing inputs unchanged, so rebuild the reviewed index in a fresh directory.
  process.umask(0o022);
  const cwd = mkdtempSync(join(process.env.RUNNER_TEMP, 'vsix-'));
  git('-c', 'core.autocrlf=false', 'checkout-index', '--all', `--prefix=${cwd}/`);
  for (const entry of git('ls-files', '--stage', '-z').split('\0').filter(Boolean)) {
    const [mode, path] = entry.split('\t');
    const file = lstatSync(join(cwd, path));
    assert.ok(file.isFile());
    assert.equal(file.mode.toString(8), mode.split(' ')[0], 'Checkout permissions differ from Git');
  }
  git(`--work-tree=${cwd}`, 'diff', '--quiet', 'HEAD');
  const env = { ...process.env, TZ: 'UTC', SOURCE_DATE_EPOCH: epoch };
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd,
    env,
    stdio: 'inherit',
  });
  const cli = JSON.parse(readFileSync(join(cwd, 'node_modules/@vscode/vsce/package.json')));
  assert.equal(cli.version, '4.1.1');
  const log = execFileSync('bash', ['-ec', 'npm run verify:vsix 2>&1'], {
    cwd,
    env,
    encoding: 'utf8',
  });
  process.stdout.write(log);
  assert.doesNotMatch(log, /^\s*WARN(ING)?\b/im);
  execFileSync(process.execPath, ['tools/release-artifact.mjs'], {
    cwd,
    stdio: 'inherit',
    env: { ...env, GIT_DIR: git('rev-parse', '--absolute-git-dir'), GIT_WORK_TREE: cwd },
  });
  if (!candidate)
    cpSync(join(cwd, 'release'), 'release', { recursive: true, force: false, errorOnExist: true });
}
