// Fails the run when a Codex lifecycle test is skipped, missing, not run or
// returns before its guarded start, and when any test could reach the runner
// or the production probe run without the guarded spawn, or enable the probe
// in an integration test. The only Codex lifecycle files allowed a skip are the
// POSIX-only ones listed below, and the process-group file only on win32. The
// real-process freshness sequences must all run, unskipped, on every platform.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { OWNS_PROCESS_GROUPS, startRegistry } from '../../../_helpers/fakeCodexSpawn';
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
const PROCESS_GROUP_SOURCE = 'test/unit/adapters/codex/codexProcessGroup.posix.test.ts';
const PROCESS_GROUP_COMPILED = 'codexProcessGroup.posix.test.js';
// Deliberate POSIX-only exceptions: the 14 shell-resolver tests, and the
// process-group signalling failures (Windows has no process groups).
const POSIX_ONLY_FILES = [
  'test/unit/adapters/codex/spawnCodexAppServer-stdio.test.ts',
  PROCESS_GROUP_SOURCE,
];
const FRESHNESS_SOURCE = 'test/unit/cockpit/CockpitRuntime.cdx1209.process.test.ts';
const FRESHNESS_COMPILED = 'CockpitRuntime.cdx1209.process.test.js';
const LIFECYCLE_TEST_FILES = [
  'test/unit/cockpit/codexProbeLifecycle.test.ts',
  'test/unit/cockpit/CockpitRuntime.codex.test.ts',
  FRESHNESS_SOURCE,
];
const PLATFORM_SKIP = "if (process.platform === 'win32') this.skip();";
const ABORT_SOURCE = 'src/cockpit/NativeStatusRefreshLoop.ts';

interface LifecycleTitles {
  readonly LIFECYCLE_TEST_TITLES: readonly string[];
  readonly ZERO_START_TITLES: readonly string[];
}

// Required here rather than imported at the top: Mocha attributes a suite to
// the file being loaded when it is defined, and this file loads first.
function lifecycleTitles(): LifecycleTitles {
  return require('./codexProcessLifecycle.test') as LifecycleTitles;
}

function freshnessTitles(): readonly string[] {
  const loaded = require('../../cockpit/CockpitRuntime.cdx1209.process.test') as {
    readonly CDX1209_TEST_TITLES: readonly string[];
  };
  return loaded.CDX1209_TEST_TITLES;
}

function processGroupTitles(): readonly string[] {
  const loaded = require('./codexProcessGroup.posix.test') as {
    readonly PROCESS_GROUP_TEST_TITLES: readonly string[];
  };
  return loaded.PROCESS_GROUP_TEST_TITLES;
}

const STRING_LITERAL = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g;

// Code only: string literals and line comments are blanked, so a skip that a
// test merely mentions is not counted.
function codeOf(line: string): string {
  return line.replace(STRING_LITERAL, "''").replace(/\/\/.*$/, '');
}

function skipLines(text: string): number[] {
  const found: number[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (/\.skip\(/.test(codeOf(line))) found.push(index);
  }
  return found;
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
  const groupTitles = processGroupTitles();
  const freshness = freshnessTitles();
  const freshnessSource = fs.readFileSync(path.join(findRepoRoot(), FRESHNESS_SOURCE), 'utf8');
  // On Windows the process-group suite skips by platform; everywhere else every
  // one of its tests must have run and started a guarded process.
  const groupProblems = OWNS_PROCESS_GROUPS
    ? [
        ...findSuiteViolations(root, { file: PROCESS_GROUP_COMPILED, titles: groupTitles }),
        ...findStartViolations(startRegistry, { titles: groupTitles, zeroStartTitles: [] }),
      ]
    : [];
  const problems = [
    ...findSuiteViolations(root, { file: LIFECYCLE_COMPILED, titles: LIFECYCLE_TEST_TITLES }),
    ...findSourceViolations(source).map((problem) => `${LIFECYCLE_SOURCE} ${problem}`),
    ...findStartViolations(startRegistry, {
      titles: LIFECYCLE_TEST_TITLES,
      zeroStartTitles: ZERO_START_TITLES,
    }),
    ...groupProblems,
    ...findSuiteViolations(root, { file: FRESHNESS_COMPILED, titles: freshness }),
    ...findSourceViolations(freshnessSource).map((problem) => `${FRESHNESS_SOURCE} ${problem}`),
    ...findStartViolations(startRegistry, { titles: freshness, zeroStartTitles: [] }),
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

  test('Only the listed POSIX-only files skip a Codex lifecycle test, and the process-group file only by platform in suiteSetup', () => {
    const repoRoot = findRepoRoot();
    const codexDir = path.join(repoRoot, 'test', 'unit', 'adapters', 'codex');
    const codexFiles = filesUnder(codexDir).map((file) => repoRelative(repoRoot, file));
    const files = [...codexFiles, ...LIFECYCLE_TEST_FILES];
    const skipping = files.filter((file) => {
      const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
      return skipLines(text).length > 0;
    });
    const unlisted = skipping.filter((file) => !POSIX_ONLY_FILES.includes(file));
    assert.deepEqual(unlisted, [], `skips outside the POSIX-only list: ${unlisted.join(', ')}`);

    const lines = fs.readFileSync(path.join(repoRoot, PROCESS_GROUP_SOURCE), 'utf8').split(/\r?\n/);
    const skips = skipLines(lines.join('\n'));
    assert.equal(skips.length, 1, 'the process-group file skips in exactly one place');
    const [at] = skips;
    assert.equal(lines[at].trim(), PLATFORM_SKIP, 'the only skip condition is the platform');
    assert.equal(
      lines[at - 1].trim(),
      'suiteSetup(function () {',
      'the skip is decided in suiteSetup',
    );
  });

  // Terminating signals are safe only from triggers outside libuv's reap pass;
  // the loop disposing itself is the only one that aborts a probe.
  test('The only abort in production code is the refresh loop disposing itself', () => {
    const repoRoot = findRepoRoot();
    const sites = filesUnder(path.join(repoRoot, 'src')).flatMap((file) => {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      return lines.flatMap((line, index) => {
        if (!/\.abort\(/.test(codeOf(line))) return [];
        return [{ file: repoRelative(repoRoot, file), lines, index }];
      });
    });
    assert.deepEqual(
      sites.map((site) => site.file),
      [ABORT_SOURCE],
      'abort call sites in src',
    );
    const [{ lines, index }] = sites;
    const enclosing = lines
      .slice(0, index)
      .reverse()
      .find((line) => /^\s*[A-Za-z]+\([^)]*\)(: [A-Za-z]+)? \{$/.test(line));
    assert.equal(enclosing?.trim(), 'dispose(): void {', 'the abort is inside dispose()');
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
