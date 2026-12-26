import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { JSON_SCHEMA, load } from 'js-yaml';

// Pin the reviewed shell bodies and step order too. Structural checks alone
// cannot rule out a second command in an otherwise valid publish step.
const reviewed = '044f0fc3311e72baba2f2377e1924a8c13a18cd8b69b0609cc6aafc071492ba2';
const reviewedCandidate = '400937cfa213c018c345e6316d82387ba29227dee32cefc0be677055e4f93723';
const rootArg = process.argv.indexOf('--root');
const fileArg = process.argv.indexOf('--file');
const root = rootArg < 0 ? resolve(import.meta.dirname, '..') : resolve(process.argv[rootArg + 1]);
const dir = join(root, '.github/workflows');
const file = fileArg < 0 ? join(dir, 'release.yml') : resolve(process.argv[fileArg + 1]);
const violations = new Set();
const fail = (rule) => violations.add(rule);
const parse = (text) => load(text, { schema: JSON_SCHEMA });
const read = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

function checkRelease(text) {
  if (createHash('sha256').update(text).digest('hex') !== reviewed)
    fail('unreviewed-release-workflow');
  const workflow = parse(text);
  if (!same(workflow.on, { push: { tags: ['v*'] } })) fail('trigger-not-tag-only');
  if (!same(workflow.permissions, { contents: 'read' })) fail('workflow-permissions-not-read');
  if (
    workflow.concurrency?.['cancel-in-progress'] !== false ||
    !workflow.concurrency.group.includes('github.ref')
  )
    fail('release-concurrency');
  const jobs = workflow.jobs;
  const release = jobs['github-release'];
  const market = jobs.marketplace;
  if (
    !same(Object.keys(jobs), [
      'source',
      'verify',
      'publisher',
      'package',
      'github-release',
      'marketplace',
    ])
  )
    fail('unexpected-jobs');
  if (
    jobs.verify.needs !== 'source' ||
    jobs.package.needs !== 'verify' ||
    jobs.publisher.needs !== 'verify' ||
    !same(release.needs, ['package', 'publisher']) ||
    !same(market.needs, ['package', 'publisher', 'github-release'])
  )
    fail('release-dependency-chain');
  if (release.environment !== 'tokengauge-release') fail('release-job-missing-environment');
  if (
    market.environment !== 'tokengauge-release' ||
    market.if !==
      "success() && needs.github-release.result == 'success' && vars.TOKENGAUGE_ENABLE_MARKETPLACE_PUBLISH == 'true'"
  )
    fail('publish-job-not-opt-in-gated');
  const permissions = {
    source: { contents: 'read', checks: 'read' },
    'github-release': { contents: 'write' },
    marketplace: { contents: 'read', 'id-token': 'write' },
  };
  if (
    /VSCE_PAT|OVSX_PAT|secrets\s*[.[]|--pat\b|--azure-credential|--skip-duplicate|--clobber|ovsx\s+publish/i.test(
      text,
    )
  )
    fail('unsupported-publisher-or-credential');
  let creates = 0;
  let publishes = 0;
  for (const [name, job] of Object.entries(jobs)) {
    if (!same(job.permissions, permissions[name])) fail('job-permissions');
    if (job !== market && job.permissions?.['id-token']) fail('id-token-write-forbidden');
    for (const step of job.steps) {
      if (
        step.uses &&
        !/^actions\/(checkout|setup-node|upload-artifact|download-artifact)@[a-f0-9]{40}$/.test(
          step.uses,
        )
      )
        fail('action-not-sha-pinned');
      const run = step.run ?? '';
      if (
        (job === market || job === release) &&
        (/npm\s|npx\s|package:vsix/.test(run) || step.uses?.startsWith('actions/checkout@'))
      )
        fail('privileged-build');
      if (/gh release (create|upload)/.test(run)) {
        creates++;
        if (job !== release || !run.includes('--verify-tag')) fail('unauthorized-release');
        if (!/^\$\{\{ github\.token \}\}$/.test(step.env?.GH_TOKEN))
          fail('gh-release-missing-github-token');
      }
      if (/vsce\s+publish/.test(run)) {
        publishes++;
        if (
          job !== market ||
          !run.startsWith('node node_modules/@vscode/vsce/vsce publish --oidc --packagePath ')
        )
          fail('unauthorized-publish');
      }
    }
  }
  if (creates !== 1 || publishes !== 1) fail('release-command-count');
}

function checkCandidate(text, releaseText) {
  if (createHash('sha256').update(text).digest('hex') !== reviewedCandidate)
    fail('unreviewed-candidate-workflow');
  const workflow = parse(text);
  const job = workflow.jobs.compare;
  const packaging = parse(releaseText).jobs.package;
  if (
    !same(workflow.permissions, { contents: 'read' }) ||
    job.permissions ||
    job.environment ||
    !same(Object.keys(workflow.on), ['workflow_dispatch']) ||
    !same(Object.keys(workflow.jobs), ['compare'])
  )
    fail('candidate-not-read-only');
  if (
    job['runs-on'] !== packaging['runs-on'] ||
    !same(job.steps.slice(0, 2), packaging.steps.slice(0, 2)) ||
    job.steps.at(-1).run !== 'node tools/release-package.mjs' ||
    job.steps.at(-1).run !== packaging.steps.find((step) => step.id === 'audit').run
  )
    fail('candidate-recipe-diverged');
}

if (!existsSync(file)) {
  if (rootArg < 0 || fileArg >= 0 || existsSync(join(root, 'package.json')))
    fail('missing-release-workflow');
} else {
  try {
    checkRelease(read(file));
  } catch {
    fail('invalid-release-workflow');
  }
}

if (fileArg < 0) {
  const others = existsSync(dir)
    ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && f !== 'release.yml')
    : [];
  if (!others.includes('verify.yml')) fail('missing-verify-workflow');
  if (existsSync(join(root, 'package.json'))) {
    for (const [tool, digest] of [
      ['release-package.mjs', '9aeb55d82a541f72ebd4249cb7a9ef222a2218d08dc81517bb4879fb8b82e23f'],
      ['release-artifact.mjs', 'f1c68ac821596014cca6942fbae936f12df9cc4f2790c793cb66992c7c8f2bec'],
    ]) {
      const path = join(root, 'tools', tool);
      if (!existsSync(path) || createHash('sha256').update(read(path)).digest('hex') !== digest)
        fail('unreviewed-packaging-script');
    }
  }
  if (existsSync(join(root, 'package.json')) && !others.includes('candidate.yml'))
    fail('missing-candidate-workflow');
  for (const path of others) {
    try {
      const source = read(join(dir, path));
      if (path === 'candidate.yml') checkCandidate(source, read(file));
      const other = parse(source);
      const marker =
        /vsce\s+publish|ovsx\s+publish|VSCE_PAT|OVSX_PAT|gh release (create|upload)|id-token|write-all|tokengauge-release/i;
      if (marker.test(JSON.stringify(other))) fail('publish-capable-workflow-without-release-gate');
    } catch {
      fail('invalid-verification-workflow');
    }
  }
}

if (violations.size) {
  for (const rule of violations) console.error(`[${rule}] ${relative(root, file)}`);
  process.exit(1);
}
console.log(
  existsSync(file)
    ? 'OK: release workflow gate passed'
    : 'OK: release workflow deferred in verify-only fixture',
);
