// Fixture-based regression suite for the release-workflow static gate.
//
// Mirrors tools/audit-vsix.test.mjs and tools/check-release-docs.test.mjs:
// writes temp release workflow fixtures, runs the gate via --file injection,
// and asserts pass/fail plus rule-name-only reporting (never matched content).
import { deepStrictEqual, rejects, throws } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JSON_SCHEMA, load } from 'js-yaml';
import { verifyIdentity } from './release-artifact.mjs';

import { packageInputs } from './release-package.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const gateScript = path.join(repoRoot, 'tools/check-release-workflow.mjs');

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function runGate(filePath) {
  const result = spawnSync('node', [gateScript, '--file', filePath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

function runFixture(name, content, check) {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), `tokengauge-${name}-`));
  try {
    const filePath = path.join(tempDir, 'release.yml');
    writeFileSync(filePath, content, 'utf8');
    check(runGate(filePath));
    console.log(`OK: ${name}`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// Deferred-release-mode fixtures: build a temp repo root (no release.yml at
// the default path) with the given workflow files, then run the gate with
// --root so it evaluates the deferred posture.
function runRootFixture(name, workflowFiles, check) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), `tokengauge-${name}-`));
  try {
    for (const [relPath, content] of Object.entries(workflowFiles)) {
      const filePath = path.join(tempRoot, relPath);
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content, 'utf8');
    }
    const result = spawnSync('node', [gateScript, '--root', tempRoot], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    check({ status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` });
    console.log(`OK: ${name}`);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

const VERIFY_ONLY = `name: Verify

on:
  pull_request:
  push:
    branches:
      - main

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4.2.2
      - run: npm ci
      - run: npm run check
`;

const GOOD = readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8').replaceAll(
  '\r\n',
  '\n',
);
runFixture('reviewed-workflow', GOOD, (result) => assert(result.status === 0, result.output));

for (const [name, from, to, rule] of [
  ['pull-request-trigger', 'on:', 'on:\n  pull_request:', 'trigger-not-tag-only'],
  ['missing-tag-trigger', 'tags:', 'branches:', 'trigger-not-tag-only'],
  [
    'workflow-permissions-write',
    'contents: read',
    'contents: write',
    'workflow-permissions-not-read',
  ],
  ['id-token-in-build', 'checks: read', 'id-token: write', 'id-token-write-forbidden'],
  ['extra-write', 'id-token: write', 'id-token: write\n      actions: write', 'job-permissions'],
  ['oidc-missing', 'id-token: write', 'id-token: read', 'job-permissions'],
  [
    'release-job-no-environment',
    'environment: tokengauge-release',
    'environment: other',
    'release-job-missing-environment',
  ],
  [
    'marketplace-not-var-gated',
    "vars.TOKENGAUGE_ENABLE_MARKETPLACE_PUBLISH == 'true'",
    'true',
    'publish-job-not-opt-in-gated',
  ],
  ['marketplace-ungated', 'success() &&', 'always() ||', 'publish-job-not-opt-in-gated'],
  [
    'marketplace-unprotected',
    'environment: tokengauge-release\n    permissions:\n      contents: read',
    'environment: other\n    permissions:\n      contents: read',
    'publish-job-not-opt-in-gated',
  ],
  [
    'gh-release-missing-token',
    /GH_TOKEN: [^\n]+\n {8}run: \|\n {10}cd release/,
    'GH_TOKEN: missing\n        run: |\n          cd release',
    'gh-release-missing-github-token',
  ],
  ['sha-pinning', /checkout@[a-f0-9]{40}/, 'checkout@main', 'action-not-sha-pinned'],
  ['duplicate-key', 'on:', 'on: {}\non:', 'invalid-release-workflow'],
  ['concurrent', 'cancel-in-progress: false', 'cancel-in-progress: true', 'release-concurrency'],
  [
    'skip-github',
    'needs: [package, publisher, github-release]',
    'needs: [package]',
    'release-dependency-chain',
  ],
  [
    'rebuild',
    'node node_modules/@vscode/vsce/vsce publish',
    'npm run package:vsix && node node_modules/@vscode/vsce/vsce publish',
    'privileged-build',
  ],
  ['pat', '--oidc', '--pat secret', 'unsupported-publisher-or-credential'],
  ['extra-channel', '--oidc', '--oidc && ovsx publish', 'unsupported-publisher-or-credential'],
  ['no-package', '--packagePath', '--no-dependencies', 'unauthorized-publish'],
  ['skip-existing', '--oidc', '--oidc --skip-duplicate', 'unsupported-publisher-or-credential'],
  ['open-manual', 'push:', 'workflow_dispatch:\n  push:', 'trigger-not-tag-only'],
  ['unchecked-tag', '--verify-tag', '--latest', 'unauthorized-release'],
  ['weaker-ref', 'github.ref_protected', 'true'],
  ['wrong-repository', 'Gares95/tokengauge', 'other/repo'],
  ['moved-main', '.commit.sha == $sha', 'true'],
  ['bypass-ci', 'Analyze (actions)', 'source'],
  ['retry-duplicate', 'grep -Fx', 'echo'],
  ['untrusted-artifact', 'steps.assets.outputs.artifact-id', 'inputs.id'],
  ['no-digest', 'digest-mismatch: error', 'digest-mismatch: ignore'],
  ['unapproved-bytes', 'TOKENGAUGE_APPROVED_VSIX_SHA256', 'OTHER'],
  ['no-release-verification', '- *published', '- run: true'],
  ['second-command', '--oidc', '--oidc && echo unexpected'],
]) {
  const changed = GOOD.replace(from, to);
  assert(changed !== GOOD, name + ' mutation missed');
  runFixture(name, changed, (result) => {
    assert(
      result.status === 1 &&
        result.output.includes('[' + (rule ?? 'unreviewed-release-workflow') + ']'),
      name + ' ' + result.output,
    );
    assert(
      !result.output.includes('actions/checkout') &&
        !result.output.includes('@main') &&
        !result.output.includes('secret'),
      'workflow content leaked',
    );
  });
}

runRootFixture(
  'second-publisher',
  {
    '.github/workflows/release.yml': GOOD,
    '.github/workflows/verify.yml': VERIFY_ONLY,
    '.github/workflows/other.yaml': 'permissions: {"id-token": write}',
  },
  (result) =>
    assert(
      result.status === 1 &&
        result.output.includes('publish-capable-workflow-without-release-gate'),
      'other workflow could obtain a token',
    ),
);

const candidateFile = '.github/workflows/candidate.yml';
const rehearsal = readFileSync(path.join(repoRoot, candidateFile), 'utf8').replaceAll('\r\n', '\n');
const workflows = {
  '.github/workflows/release.yml': GOOD,
  '.github/workflows/verify.yml': VERIFY_ONLY,
  'package.json': '{}',
  'tools/release-package.mjs': readFileSync(
    path.join(repoRoot, 'tools/release-package.mjs'),
    'utf8',
  ),
  'tools/release-artifact.mjs': readFileSync(
    path.join(repoRoot, 'tools/release-artifact.mjs'),
    'utf8',
  ),
};
for (const tool of ['tools/release-package.mjs', 'tools/release-artifact.mjs']) {
  runRootFixture(
    'packaging-script-changed',
    { ...workflows, [candidateFile]: rehearsal, [tool]: '' },
    (result) =>
      assert(
        result.status === 1 && result.output.includes('unreviewed-packaging-script'),
        'packaging script replacement passed',
      ),
  );
}
runRootFixture('read-only-comparison', { ...workflows, [candidateFile]: rehearsal }, (result) =>
  assert(result.status === 0, result.output),
);
for (const [name, before, after] of [
  ['candidate-trigger', 'workflow_dispatch', 'pull_request'],
  ['candidate-write', 'contents: read', 'contents: write'],
  ['candidate-token', 'contents: read', 'id-token: write'],
  ['candidate-ref', 'refs/heads/main', 'refs/heads/another'],
  ['candidate-ref-protection', 'github.ref_protected', 'true'],
  ['candidate-commit', 'test "$GITHUB_SHA"', 'echo "$GITHUB_SHA"'],
  ['candidate-approval', 'CANDIDATE_SHA256', 'APPROVED_SHA'],
  ['candidate-runner', 'ubuntu-24.04', 'ubuntu-latest'],
  ['candidate-node', '24.22.1', '22'],
  ['candidate-cache', 'package-manager-cache: false', 'package-manager-cache: true'],
  ['candidate-credentials', 'persist-credentials: false', 'persist-credentials: true'],
  ['candidate-recipe', 'node tools/release-package.mjs', 'npm run verify:vsix'],
  ['candidate-upload', 'node tools/release-package.mjs', 'gh release upload'],
]) {
  const changed = rehearsal.replace(before, after);
  assert(changed !== rehearsal, `${name} mutation missed`);
  runRootFixture(name, { ...workflows, [candidateFile]: changed }, (result) =>
    assert(result.status === 1 && result.output.includes('unreviewed-candidate-workflow'), name),
  );
}
const commit = 'a'.repeat(40);
const expected = 'b'.repeat(64);
const common = {
  GITHUB_REF_PROTECTED: 'true',
  GITHUB_REPOSITORY: 'Gares95/tokengauge',
  GITHUB_SHA: commit,
};
const pushed = {
  ...common,
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF_NAME: 'v1.2.3',
  GITHUB_REF: 'refs/tags/v1.2.3',
  APPROVED_SHA: expected,
};
const manual = {
  ...common,
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF_NAME: 'main',
  GITHUB_REF: 'refs/heads/main',
  EXPECTED_COMMIT: commit,
  CANDIDATE_SHA256: expected,
};
deepStrictEqual(packageInputs(pushed), { candidate: false, expected });
deepStrictEqual(packageInputs(manual), { candidate: true, expected });
for (const env of [manual, pushed]) {
  for (const change of [
    { GITHUB_REF_PROTECTED: 'false' },
    { GITHUB_REPOSITORY: 'fork/test' },
    { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_SHA: 'truncated' },
  ])
    throws(() => packageInputs({ ...env, ...change }));
}
for (const value of [undefined, '', 'a'.repeat(63), 'z'.repeat(64)]) {
  throws(() => packageInputs({ ...manual, CANDIDATE_SHA256: value, APPROVED_SHA: expected }));
  throws(() => packageInputs({ ...pushed, APPROVED_SHA: value, CANDIDATE_SHA256: expected }));
}
throws(() => packageInputs({ ...manual, EXPECTED_COMMIT: 'd'.repeat(40) }));
throws(() => packageInputs({ ...manual, GITHUB_EVENT_NAME: 'push' }));
throws(() => packageInputs({ ...pushed, GITHUB_EVENT_NAME: 'workflow_dispatch' }));
console.log('OK: pre-tag comparison and production approvals stay separate');

const releaseStep = load(GOOD, { schema: JSON_SCHEMA }).jobs.marketplace.steps.at(-2);
const checkState = releaseStep.run.split("<<'NODE'\n")[1].split('\nNODE')[0];
const tag = 'v1.2.3';
const digest = '3'.repeat(64);
const vsix = 'tokengauge-vscode-1.2.3.vsix';
const uploaded = { name: vsix, digest: 'sha256:' + digest, state: 'uploaded' };
const stable = {
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: [uploaded, { name: vsix + '.sha256', state: 'uploaded' }],
};
const tmp = mkdtempSync(path.join(os.tmpdir(), 'release-state-'));
try {
  for (const change of [
    {},
    { draft: true },
    { prerelease: true },
    { tag_name: 'v1.2.4' },
    { assets: [uploaded] },
    { assets: [{ ...uploaded, digest: 'sha256:wrong' }, stable.assets[1]] },
    { assets: [uploaded, { ...stable.assets[1], state: 'new' }] },
  ]) {
    writeFileSync(path.join(tmp, 'release.json'), JSON.stringify({ ...stable, ...change }));
    const result = spawnSync(process.execPath, ['--input-type=commonjs'], {
      input: checkState,
      cwd: tmp,
      env: { GITHUB_REF_NAME: tag, VSIX_SHA: digest },
    });
    assert(
      result.status === (Object.keys(change).length ? 1 : 0),
      'unexpected GitHub release decision',
    );
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log('OK: stable and partial release simulations');

const pkg = {
  name: 'tokengauge-vscode',
  publisher: 'gares-extensions',
  version: '1.2.3',
  engines: { vscode: '^1.95.0' },
  icon: 'resources/tokengauge-icon.png',
  devDependencies: { '@vscode/vsce': '4.1.1' },
};
const lock = { ...pkg, packages: { '': pkg, 'node_modules/@vscode/vsce': { version: '4.1.1' } } };
const xml =
  '<PackageManifest><Metadata><Identity Id="tokengauge-vscode" Publisher="gares-extensions" Version="1.2.3"/></Metadata></PackageManifest>';
const writer = Buffer.from('canonical');
function fixture(manifest = pkg, metadata = xml) {
  return new Map([
    ['extension/package.json', Buffer.from(JSON.stringify(manifest))],
    ['extension.vsixmanifest', Buffer.from(metadata)],
    ['extension/dist/claude-statusline-writer.mjs', writer],
  ]);
}
await verifyIdentity(tag, pkg, lock, fixture(), writer);
for (const bad of ['v01.2.3', '1.2.3', 'v1.2.3-rc', 'v1.2.3+build', 'v1.2.4'])
  await rejects(verifyIdentity(bad, pkg, lock, fixture(), writer));
for (const [key, value] of [
  ['publisher', 'other'],
  ['name', 'other'],
  ['version', '1.2.4'],
]) {
  await rejects(verifyIdentity(tag, pkg, lock, fixture({ ...pkg, [key]: value }), writer));
  await rejects(verifyIdentity(tag, pkg, lock, fixture(pkg, xml.replace(pkg[key], value)), writer));
}
await rejects(verifyIdentity(tag, pkg, { ...lock, version: '1.2.4' }, fixture(), writer));
await rejects(verifyIdentity(tag, pkg, lock, fixture(), Buffer.from('other')));
console.log('OK: stable tag, manifests, publisher, lock and canonical writer');

// Test 7: a workflow named explicitly via --file must exist — deferred-release
// mode never applies to an explicit target.
{
  const missing = path.join(os.tmpdir(), 'tokengauge-nonexistent', 'release.yml');
  const result = runGate(missing);
  assert(result.status === 1, 'explicit --file at a missing path should fail');
  assert(
    result.output.includes('[missing-release-workflow]'),
    'expected missing-release-workflow rule',
  );
  console.log('OK: explicit-file-missing');
}

// Test 8: deferred-release mode passes when a verify-only workflow exists and
// no workflow can publish.
runRootFixture(
  'deferred-verify-only',
  { '.github/workflows/verify.yml': VERIFY_ONLY },
  (result) => {
    assert(result.status === 0, `deferred verify-only root should pass, got:\n${result.output}`);
    assert(result.output.includes('deferred'), 'expected deferred-mode OK message');
  },
);

// Test 9: deferred-release mode fails when there is no CI workflow at all.
runRootFixture('deferred-no-workflows', {}, (result) => {
  assert(result.status === 1, 'root without any workflow should fail');
  assert(result.output.includes('[missing-verify-workflow]'), 'expected missing-verify-workflow');
});

// Test 10: deferred-release mode fails when any workflow contains a
// publish-capable step (each marker individually).
for (const [label, line] of [
  ['vsce-publish', '      - run: npx @vscode/vsce publish'],
  ['ovsx-publish', '      - run: npx ovsx publish'],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions ${{ }} expression literal, not a JS template.
  ['vsce-pat', '      - run: echo\n        env:\n          VSCE_PAT: ${{ secrets.VSCE_PAT }}'],
  ['gh-release', '      - run: gh release create "$GITHUB_REF_NAME"'],
  ['id-token', '    permissions:\n      id-token: write'],
]) {
  runRootFixture(
    `deferred-publish-capable-${label}`,
    { '.github/workflows/verify.yml': `${VERIFY_ONLY}${line}\n` },
    (result) => {
      assert(result.status === 1, `publish-capable marker ${label} should fail deferred mode`);
      assert(
        result.output.includes('[publish-capable-workflow-without-release-gate]'),
        'expected publish-capable-workflow-without-release-gate rule',
      );
    },
  );
}

// Test 11: whole-line comments naming forbidden patterns never trip the
// deferred-mode scan (same comment-strip semantics as the strict gate).
runRootFixture(
  'deferred-comment-mentions-publish',
  {
    '.github/workflows/verify.yml': `# This verify-only workflow deliberately has no vsce publish, ovsx publish,\n# VSCE_PAT, OVSX_PAT, gh release create, or id-token: write steps.\n${VERIFY_ONLY}`,
  },
  (result) => {
    assert(result.status === 0, `commented mentions should not trip the scan:\n${result.output}`);
  },
);

console.log('OK: check-release-workflow fixture suite passed.');
