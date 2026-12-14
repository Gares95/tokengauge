// Writer timestamp parsing and freshness classification tests.
//
// Every instant here is an explicit `Z` string or a number, never a zone-less
// string or a local-time constructor, so the results cannot depend on the
// time zone of the machine running the suite.

import * as assert from 'node:assert/strict';
import { FRESHNESS_LIMIT_MS } from '../../../../src/core/cockpit/SourcePriorityResolver';
import {
  classifyWriterFreshness,
  parseWriterTimestamp,
  WRITER_CLOCK_SKEW_TOLERANCE_MS,
  type WriterFreshness,
  writerSampleAnchorMs,
} from '../../../../src/core/cockpit/writerTimestampFreshness';

const NOW = Date.parse('2026-06-11T12:00:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

suite('writerTimestampFreshness: strict RFC 3339 parsing', () => {
  const accepted: ReadonlyArray<readonly [string, number]> = [
    ['2026-06-11T12:00:00.000Z', NOW],
    ['2026-06-11T12:00:00Z', NOW],
    ['2026-06-11t12:00:00z', NOW],
    ['2026-06-11T12:00:00+00:00', NOW],
    ['2026-06-11T12:00:00-00:00', NOW],
    ['2026-06-11T14:00:00+02:00', NOW],
    ['2026-06-11T07:30:00-04:30', NOW],
    ['2026-06-11T12:00:00.5Z', NOW + 500],
    ['2026-06-11T12:00:00.123456789Z', NOW + 123],
    ['2024-02-29T00:00:00Z', Date.parse('2024-02-29T00:00:00.000Z')],
    ['2000-02-29T00:00:00Z', Date.parse('2000-02-29T00:00:00.000Z')],
  ];

  for (const [input, expected] of accepted) {
    test(`accepts ${JSON.stringify(input)}`, () => {
      assert.equal(parseWriterTimestamp(input), expected);
    });
  }

  test('the writer timestamp is the epoch Date.parse gives for the same Z instant', () => {
    assert.equal(NOW, Date.UTC(2026, 5, 11, 12, 0, 0, 0));
    assert.equal(parseWriterTimestamp('2026-06-11T12:00:00.000Z'), NOW);
  });

  const rejected: ReadonlyArray<string | undefined> = [
    undefined,
    '',
    'not-a-date',
    '2026-06-11T12:00:00',
    '2026-06-11',
    '2026-06-11 12:00:00Z',
    '2026-06-11T12:00Z',
    '2026-02-30T00:00:00Z',
    '2026-06-31T00:00:00Z',
    '2025-02-29T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-06-00T00:00:00Z',
    '2026-06-11T24:00:00Z',
    '2026-06-11T23:60:00Z',
    '2026-06-11T23:59:60Z',
    '2026-06-11T12:00:00+0000',
    '2026-06-11T12:00:00+24:00',
    '2026-06-11T12:00:00+05:60',
    '2026-06-11T12:00:00+5:00',
    '+002026-06-11T12:00:00.000Z',
    '2026-06-11T12:00:00.Z',
    ' 2026-06-11T12:00:00Z',
    '2026-06-11T12:00:00Z\n',
    '6/11/2026',
    'Thu, 11 Jun 2026 12:00:00 GMT',
    '1781179200000',
    '2026',
  ];

  for (const input of rejected) {
    test(`rejects ${input === undefined ? 'undefined' : JSON.stringify(input)}`, () => {
      assert.equal(parseWriterTimestamp(input), undefined);
    });
  }
});

suite('writerTimestampFreshness: canonical writer output round-trips', () => {
  const instants: readonly number[] = [
    0,
    Date.parse('2026-06-11T12:00:00.005Z'),
    Date.parse('2024-02-29T23:59:59.999Z'),
    Date.parse('9999-12-31T23:59:59.999Z'),
    Date.now(),
  ];

  for (const ms of instants) {
    test(`toISOString of ${ms} parses back to the same instant`, () => {
      assert.equal(parseWriterTimestamp(new Date(ms).toISOString()), ms);
    });
  }

  test('the fixture form without a fraction parses to its whole second', () => {
    assert.equal(
      parseWriterTimestamp('2026-06-11T15:19:59Z'),
      Date.UTC(2026, 5, 11, 15, 19, 59, 0),
    );
  });
});

suite('writerTimestampFreshness: classifier boundaries', () => {
  test('an absent or non-finite timestamp is unknown', () => {
    assert.equal(classifyWriterFreshness(undefined, NOW), 'unknown');
    assert.equal(classifyWriterFreshness(Number.NaN, NOW), 'unknown');
    assert.equal(classifyWriterFreshness(Number.POSITIVE_INFINITY, NOW), 'unknown');
    assert.equal(writerSampleAnchorMs(undefined, NOW), undefined);
    assert.equal(writerSampleAnchorMs(Number.NaN, NOW), undefined);
    assert.equal(writerSampleAnchorMs(Number.POSITIVE_INFINITY, NOW), undefined);
  });

  test('a timestamp equal to now is fresh and anchors to itself', () => {
    assert.equal(classifyWriterFreshness(NOW, NOW), 'fresh');
    assert.equal(writerSampleAnchorMs(NOW, NOW), NOW);
  });

  test('the tolerance is five seconds', () => {
    assert.equal(WRITER_CLOCK_SKEW_TOLERANCE_MS, 5000);
  });

  test('a timestamp exactly at the tolerance ahead is fresh and anchors to the timestamp', () => {
    assert.equal(classifyWriterFreshness(NOW + 5000, NOW), 'fresh');
    assert.equal(writerSampleAnchorMs(NOW + 5000, NOW), NOW + 5000);
  });

  test('a timestamp one millisecond past the tolerance is unknown with no anchor', () => {
    assert.equal(classifyWriterFreshness(NOW + 5001, NOW), 'unknown');
    assert.equal(writerSampleAnchorMs(NOW + 5001, NOW), undefined);
  });

  test('a far-future timestamp is unknown', () => {
    const farFuture = parseWriterTimestamp('2099-01-01T00:00:00.000Z');
    assert.equal(farFuture, Date.UTC(2099, 0, 1, 0, 0, 0, 0));
    assert.equal(classifyWriterFreshness(farFuture, NOW), 'unknown');
    assert.equal(writerSampleAnchorMs(farFuture, NOW), undefined);
  });

  test('the freshness limit is inclusive and one millisecond older is stale', () => {
    assert.equal(classifyWriterFreshness(NOW - FRESHNESS_LIMIT_MS, NOW), 'fresh');
    assert.equal(classifyWriterFreshness(NOW - FRESHNESS_LIMIT_MS - 1, NOW), 'stale');
    assert.equal(
      writerSampleAnchorMs(NOW - FRESHNESS_LIMIT_MS - 1, NOW),
      NOW - FRESHNESS_LIMIT_MS - 1,
    );
  });
});

suite('writerTimestampFreshness: unchanged sample under a skewed or jumping clock', () => {
  const skewedTs = NOW + 10 * MINUTE;

  test('a sample written ahead of this clock crosses unknown, fresh, then stale', () => {
    assert.equal(classifyWriterFreshness(skewedTs, skewedTs - 5001), 'unknown');
    assert.equal(classifyWriterFreshness(skewedTs, skewedTs - 5000), 'fresh');
    assert.equal(classifyWriterFreshness(skewedTs, skewedTs), 'fresh');
    assert.equal(classifyWriterFreshness(skewedTs, skewedTs + FRESHNESS_LIMIT_MS), 'fresh');
    assert.equal(classifyWriterFreshness(skewedTs, skewedTs + FRESHNESS_LIMIT_MS + 1), 'stale');
  });

  test('a one-second sweep never reads fresh outside the window and never returns to fresh', () => {
    let sawStale = false;
    for (let now = skewedTs - 20 * MINUTE; now <= skewedTs + 20 * MINUTE; now += SECOND) {
      const freshness = classifyWriterFreshness(skewedTs, now);
      if (freshness === 'fresh') {
        assert.ok(
          now >= skewedTs - WRITER_CLOCK_SKEW_TOLERANCE_MS && now <= skewedTs + FRESHNESS_LIMIT_MS,
          `fresh outside the window at offset ${now - skewedTs} ms`,
        );
        assert.equal(sawStale, false, `fresh again after stale at offset ${now - skewedTs} ms`);
      }
      if (freshness === 'stale') sawStale = true;
    }
    assert.equal(sawStale, true);
  });

  test('reader clock jumps classify by the timestamp and the new reading only', () => {
    assert.equal(classifyWriterFreshness(NOW, NOW - 6 * SECOND), 'unknown');
    assert.equal(classifyWriterFreshness(NOW, NOW - 5 * SECOND), 'fresh');
    assert.equal(classifyWriterFreshness(NOW, NOW + HOUR), 'stale');
    for (const now of [NOW - 6 * SECOND, NOW - 5 * SECOND, NOW, NOW + HOUR]) {
      const first = classifyWriterFreshness(NOW, now);
      classifyWriterFreshness(NOW, NOW + 2 * HOUR);
      classifyWriterFreshness(NOW, NOW - HOUR);
      assert.equal(classifyWriterFreshness(NOW, now), first);
    }
  });

  test('Reader clock corrections never extend freshness past the writer timestamp plus the limit', () => {
    assert.equal(classifyWriterFreshness(skewedTs, NOW), 'unknown');
    assert.equal(classifyWriterFreshness(skewedTs, skewedTs), 'fresh');
    assert.equal(writerSampleAnchorMs(skewedTs, skewedTs), skewedTs);
    assert.equal(classifyWriterFreshness(skewedTs, NOW), 'unknown');
    for (const corrected of [
      skewedTs + FRESHNESS_LIMIT_MS + 1,
      skewedTs + FRESHNESS_LIMIT_MS + MINUTE,
      skewedTs + HOUR,
      skewedTs + 24 * HOUR,
    ]) {
      assert.equal(classifyWriterFreshness(skewedTs, corrected), 'stale');
    }
  });

  test('Repeated reads of the same sample classify identically', () => {
    const pairs: ReadonlyArray<readonly [number, number]> = [
      [NOW, NOW],
      [NOW + 5001, NOW],
      [NOW - FRESHNESS_LIMIT_MS - 1, NOW],
      [skewedTs, skewedTs - 5000],
    ];
    for (const [ts, now] of pairs) {
      const classes = new Set<WriterFreshness>();
      const anchors = new Set<number | undefined>();
      for (let i = 0; i < 1000; i += 1) {
        classes.add(classifyWriterFreshness(ts, now));
        anchors.add(writerSampleAnchorMs(ts, now));
      }
      assert.equal(classes.size, 1);
      assert.equal(anchors.size, 1);
    }
  });
});
