// Pure checks behind the lifecycle suite's root-level guard. A lifecycle test
// that is skipped, removed, left without a body or returns before starting
// anything must fail the run instead of passing quietly. Each function returns
// the problems it found; an empty array means clean.

import * as path from 'node:path';

export interface SuiteExpectation {
  // Basename of the compiled suite file, matched against each suite's `file`.
  readonly file: string;
  readonly titles: readonly string[];
}

export interface StartExpectation {
  readonly titles: readonly string[];
  readonly zeroStartTitles: readonly string[];
}

function suitesFromFile(node: Mocha.Suite, file: string): Mocha.Suite[] {
  const found: Mocha.Suite[] = [];
  for (const child of node.suites) {
    if (child.file !== undefined && path.basename(child.file) === file) {
      found.push(child);
    } else {
      found.push(...suitesFromFile(child, file));
    }
  }
  return found;
}

export function findSuiteViolations(root: Mocha.Suite, expected: SuiteExpectation): string[] {
  const problems: string[] = [];
  const suites = suitesFromFile(root, expected.file);
  if (suites.length === 0) {
    problems.push(`${expected.file}: no suite from this file was loaded`);
  }
  const tests: Mocha.Test[] = [];
  for (const suite of suites) {
    suite.eachTest((test) => {
      tests.push(test);
    });
  }
  for (const title of expected.titles) {
    const matches = tests.filter((test) => test.title === title);
    if (matches.length !== 1) {
      problems.push(`${title}: defined ${matches.length} times`);
      continue;
    }
    const [test] = matches;
    // Mocha deletes test.fn when a suite ends; body is the source text it keeps.
    if (test.body === '') {
      problems.push(`${title}: has no body`);
    }
    if (test.isPending()) {
      problems.push(`${title}: skipped`);
    } else if (test.state !== 'passed' && test.state !== 'failed') {
      problems.push(`${title}: never ran`);
    }
  }
  for (const test of tests) {
    if (!expected.titles.includes(test.title)) {
      problems.push(`${test.title}: not listed`);
    }
  }
  return problems;
}

const SOURCE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '.skip(', pattern: /\.skip\(/ },
  { label: '.only(', pattern: /\.only\(/ },
  { label: 'process.platform', pattern: /process\.platform/ },
];

export function findSourceViolations(sourceText: string): string[] {
  const problems: string[] = [];
  const lines = sourceText.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    for (const { label, pattern } of SOURCE_PATTERNS) {
      if (pattern.test(line)) {
        problems.push(`line ${index + 1}: ${label}`);
      }
    }
  }
  return problems;
}

export function findStartViolations(
  counts: ReadonlyMap<string, number>,
  expected: StartExpectation,
): string[] {
  const problems: string[] = [];
  for (const title of expected.titles) {
    if (expected.zeroStartTitles.includes(title)) continue;
    if ((counts.get(title) ?? 0) === 0) {
      problems.push(`${title}: recorded no guarded process start`);
    }
  }
  return problems;
}
