// The lifecycle no-skip guard, checked against synthetic Mocha suite trees that
// are built here and never run. Each tree reproduces the state Mocha leaves
// behind for one way of bypassing a test.

import * as assert from 'node:assert/strict';
import { Suite, Test } from 'mocha';
import {
  findSourceViolations,
  findStartViolations,
  findSuiteViolations,
} from '../../../_helpers/lifecycleNoSkipGuard';

const FILE = 'lifecycle.test.js';
const TITLES = ['first lifecycle case', 'second lifecycle case'] as const;
const EXPECTED = { file: FILE, titles: TITLES };

function ranTest(title: string): Test {
  const ran = new Test(title, () => {});
  ran.state = 'passed';
  return ran;
}

function lifecycleTree(tests: readonly Test[]): { root: Suite; lifecycle: Suite } {
  const root = new Suite('');
  root.root = true;
  const lifecycle = new Suite('lifecycle');
  lifecycle.file = `/repo/out/test/unit/${FILE}`;
  root.addSuite(lifecycle);
  for (const entry of tests) {
    lifecycle.addTest(entry);
  }
  return { root, lifecycle };
}

function hasProblem(problems: readonly string[], expected: string): boolean {
  return problems.some((problem) => problem.includes(expected));
}

suite('Lifecycle no-skip guard', () => {
  test('A clean suite in which every listed test ran reports nothing', () => {
    const { root } = lifecycleTree(TITLES.map(ranTest));
    assert.deepEqual(findSuiteViolations(root, EXPECTED), []);
  });

  test('A test declared with test.skip is reported as skipped', () => {
    // test.skip registers the title without its body, so Mocha marks it pending.
    const skipped = new Test(TITLES[0]);
    const { root } = lifecycleTree([skipped, ranTest(TITLES[1])]);
    const problems = findSuiteViolations(root, EXPECTED);
    assert.ok(hasProblem(problems, `${TITLES[0]}: skipped`), problems.join('; '));
  });

  test('A suite declared with suite.skip reports every listed test as skipped', () => {
    const { root, lifecycle } = lifecycleTree(TITLES.map((title) => new Test(title)));
    lifecycle.pending = true;
    const problems = findSuiteViolations(root, EXPECTED);
    for (const title of TITLES) {
      assert.ok(hasProblem(problems, `${title}: skipped`), problems.join('; '));
    }
  });

  test('A test that calls this.skip() is reported as skipped', () => {
    const skipping = new Test(TITLES[0], () => {});
    skipping.pending = true;
    skipping.state = 'pending';
    const { root } = lifecycleTree([skipping, ranTest(TITLES[1])]);
    const problems = findSuiteViolations(root, EXPECTED);
    assert.ok(hasProblem(problems, `${TITLES[0]}: skipped`), problems.join('; '));
  });

  test('A skip in suiteSetup is reported for every test of the suite', () => {
    // A skipped before-all hook leaves every test of its suite pending and unrun.
    const tests = TITLES.map((title) => new Test(title, () => {}));
    const { root } = lifecycleTree(tests);
    for (const entry of tests) {
      entry.pending = true;
    }
    const problems = findSuiteViolations(root, EXPECTED);
    for (const title of TITLES) {
      assert.ok(hasProblem(problems, `${title}: skipped`), problems.join('; '));
    }
  });

  test('A listed title that was never defined is reported as missing', () => {
    const { root } = lifecycleTree([ranTest(TITLES[0])]);
    const problems = findSuiteViolations(root, EXPECTED);
    assert.ok(hasProblem(problems, `${TITLES[1]}: defined 0 times`), problems.join('; '));
  });

  test('A test without a body is reported', () => {
    const bodiless = new Test(TITLES[1]);
    const { root } = lifecycleTree([ranTest(TITLES[0]), bodiless]);
    const problems = findSuiteViolations(root, EXPECTED);
    assert.ok(hasProblem(problems, `${TITLES[1]}: has no body`), problems.join('; '));
  });

  test('Unlisted, duplicated and unrun tests and a missing suite file are reported', () => {
    const unrun = new Test(TITLES[1], () => {});
    const { root } = lifecycleTree([ranTest(TITLES[0]), unrun, ranTest('an extra case')]);
    const problems = findSuiteViolations(root, EXPECTED);
    assert.ok(hasProblem(problems, `${TITLES[1]}: never ran`), problems.join('; '));
    assert.ok(hasProblem(problems, 'an extra case: not listed'), problems.join('; '));

    const twice = lifecycleTree([...TITLES.map(ranTest), ranTest(TITLES[0])]);
    const duplicated = findSuiteViolations(twice.root, EXPECTED);
    assert.ok(hasProblem(duplicated, `${TITLES[0]}: defined 2 times`), duplicated.join('; '));

    const elsewhere = findSuiteViolations(root, { file: 'other.test.js', titles: TITLES });
    assert.ok(hasProblem(elsewhere, 'other.test.js: no suite from this file was loaded'));
  });

  test('The source check reports skip, only and platform branches and passes clean source', () => {
    const source = [
      "test('a', async () => {});",
      "test.skip('b', async () => {});",
      "test.only('c', async () => {});",
      "if (process.platform === 'win32') this.skip();",
    ].join('\n');
    const expected = [
      'line 2: .skip(',
      'line 3: .only(',
      'line 4: .skip(',
      'line 4: process.platform',
    ];
    assert.deepEqual(findSourceViolations(source), expected);
    assert.deepEqual(findSourceViolations("test('a', async () => {});\n"), []);
  });

  test('The start check reports a listed test without a guarded start unless it is exempt', () => {
    const counts = new Map<string, number>([[TITLES[0], 2]]);
    const none = { titles: TITLES, zeroStartTitles: [] };
    const missing = `${TITLES[1]}: recorded no guarded process start`;
    assert.deepEqual(findStartViolations(counts, none), [missing]);
    const exempt = { titles: TITLES, zeroStartTitles: [TITLES[1]] };
    assert.deepEqual(findStartViolations(counts, exempt), []);
  });
});
