// Fails the run when a Codex lifecycle test is skipped, missing, not run or
// returns before its guarded start, and when any test could reach the runner
// or the production probe run without the guarded spawn, or enable the probe
// in an integration test.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startRegistry } from '../../../_helpers/fakeCodexSpawn';
import {
  findSourceViolations,
  findStartViolations,
  findSuiteViolations,
} from '../../../_helpers/lifecycleNoSkipGuard';
import { findRepoRoot } from '../../../_helpers/repoRoot';

const LIFECYCLE_SOURCE = 'test/unit/adapters/codex/codexProcessLifecycle.test.ts';
const LIFECYCLE_COMPILED = 'codexProcessLifecycle.test.js';
const RUNNER_ENTRY = 'spawnCodexAppServerExchange';
const RUNNER_CALLERS = [
  'test/_helpers/fakeCodexSpawn.ts',
  'test/unit/adapters/codex/codexProcessLifecycle.guard.test.ts',
];
const PROBE_RUN_ENTRY = 'createCodexProbeRun';

interface LifecycleTitles {
  readonly LIFECYCLE_TEST_TITLES: readonly string[];
  readonly ZERO_START_TITLES: readonly string[];
}

// Required here rather than imported at the top: Mocha attributes a suite to
// the file being loaded when it is defined, and this file loads first.
function lifecycleTitles(): LifecycleTitles {
  return require('./codexProcessLifecycle.test') as LifecycleTitles;
}

function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...filesUnder(full));
    } else if (entry.isFile()) {
      found.push(full);
    }
  }
  return found;
}

function repoRelative(repoRoot: string, file: string): string {
  return path.relative(repoRoot, file).split(path.sep).join('/');
}

suiteTeardown(function () {
  let root = this.test?.parent;
  while (root?.parent !== undefined) {
    root = root.parent;
  }
  assert.ok(root !== undefined, 'lifecycle guard: no root suite');
  const { LIFECYCLE_TEST_TITLES, ZERO_START_TITLES } = lifecycleTitles();
  const source = fs.readFileSync(path.join(findRepoRoot(), LIFECYCLE_SOURCE), 'utf8');
  const problems = [
    ...findSuiteViolations(root, { file: LIFECYCLE_COMPILED, titles: LIFECYCLE_TEST_TITLES }),
    ...findSourceViolations(source).map((problem) => `${LIFECYCLE_SOURCE} ${problem}`),
    ...findStartViolations(startRegistry, {
      titles: LIFECYCLE_TEST_TITLES,
      zeroStartTitles: ZERO_START_TITLES,
    }),
  ];
  assert.deepEqual(problems, [], `lifecycle guard: ${problems.join('; ')}`);
});

suite('Codex lifecycle guard: source checks', () => {
  test('Only the guarded spawn helper reaches the Codex runner from test code', () => {
    const repoRoot = findRepoRoot();
    const callers = filesUnder(path.join(repoRoot, 'test'))
      .filter((file) => fs.readFileSync(file, 'utf8').includes(RUNNER_ENTRY))
      .map((file) => repoRelative(repoRoot, file))
      .filter((file) => !RUNNER_CALLERS.includes(file));
    assert.deepEqual(callers, [], `unguarded runner callers: ${callers.join(', ')}`);
  });

  test('Only the guarded spawn helper builds the production Codex probe run in test code', () => {
    const repoRoot = findRepoRoot();
    const builders = filesUnder(path.join(repoRoot, 'test'))
      .filter((file) => fs.readFileSync(file, 'utf8').includes(PROBE_RUN_ENTRY))
      .map((file) => repoRelative(repoRoot, file))
      .filter((file) => !RUNNER_CALLERS.includes(file));
    assert.deepEqual(builders, [], `unguarded probe run builders: ${builders.join(', ')}`);
  });

  test('No integration test enables the Codex native status probe', () => {
    const repoRoot = findRepoRoot();
    const enabling: string[] = [];
    for (const file of filesUnder(path.join(repoRoot, 'test', 'integration'))) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        const enables = line.includes('update(') || line.includes('true');
        if (line.includes('nativeStatusProbe') && enables) {
          enabling.push(`${repoRelative(repoRoot, file)}:${index + 1}`);
        }
      }
    }
    assert.deepEqual(enabling, [], `integration lines enabling the probe: ${enabling.join(', ')}`);
  });
});
