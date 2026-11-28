import test from 'node:test';
import assert from 'node:assert/strict';
import { backtestParcelEta } from '../scripts/parcel-eta-baseline.mjs';

const base = Date.UTC(2026, 0, 1);
const at = hours => base + hours * 3600000;
const shipment = (id, shippedHour, arrivalHour, overrides = {}) => ({
  id, sameCycle: true, platform: 'jd', carrier: 'jd', status: 'arrived',
  shippedAt: at(shippedHour), shippedAtSource: 'platform_event', shippedAtPrecision: 'minute',
  shippingObservedAt: at(shippedHour),
  arrivalAt: at(arrivalHour), arrivalAtSource: 'locker_arrival', arrivalAtPrecision: 'second',
  arrivalObservedAt: at(arrivalHour),
  ...overrides
});

test('rolling ETA history excludes arrival results observed at or after the prediction origin', () => {
  const result = backtestParcelEta([
    shipment('future', 11, 13),
    shipment('late', 1, 8, { arrivalObservedAt: at(12) }),
    shipment('target', 10, 15),
    shipment('known', 2, 6),
    shipment('tied', 1, 4, { arrivalObservedAt: at(10) })
  ], { minHistory: 1 });
  const target = result.predictions.find(row => row.id === 'target');
  assert.deepEqual(target.overall, { historyCount: 1, predictedAt: at(14), lowerAt: at(14), upperAt: at(14) });
  assert.equal(target.originAt, at(10));
  assert.equal(target.grouped.usedGroup, false);
  assert.equal(result.predictions.find(row => row.id === 'future').overall.historyCount, 2);
});

test('ETA compares platform and carrier groups with overall fallback on the same cases', () => {
  const result = backtestParcelEta([
    shipment('jd-short', 0, 2),
    shipment('jd-short-2', 0, 4),
    shipment('long-platform', 0, 12, { platform: 'taobao' }),
    shipment('long-carrier', 0, 14, { carrier: 'sf' }),
    shipment('target', 20, 23),
    shipment('unknown-carrier', 21, 29, { carrier: 'unknown' })
  ], { minHistory: 2, minGroupHistory: 2 });
  assert.equal(result.inputCount, 6);
  assert.equal(result.eligibleCount, 6);
  assert.equal(result.unpredictedCount, 4);
  assert.equal(result.groupPredictionCount, 1);
  assert.equal(result.predictableFraction, 2 / 6);
  const [target, unknown] = result.predictions;
  assert.equal(target.overall.historyCount, 4);
  assert.equal(target.overall.predictedAt, at(28));
  assert.equal(target.grouped.historyCount, 2);
  assert.equal(target.grouped.predictedAt, at(23));
  assert.equal(unknown.grouped.usedGroup, false);
  assert.equal(unknown.grouped.predictedAt, unknown.overall.predictedAt);
  assert.equal(result.overall.maeHours, 2.5);
  assert.equal(result.overall.intervalCoverage, 1);
  assert.equal(result.overall.sampleCount, 2);
  assert.ok(Math.abs(result.overall.intervalWidthHours - 10.8) < 1e-9);
  assert.equal(result.grouped.maeHours, 0);
  assert.ok(Math.abs(result.grouped.intervalWidthHours - 6.2) < 1e-9);
});

test('ETA counts unavailable or conflicting evidence and guards against duplicate cycles', () => {
  const result = backtestParcelEta([
    shipment('dup', 0, 1), shipment('dup', 1, 3),
    shipment('wrong-cycle', 1, 2, { sameCycle: false }),
    shipment('unknown-cycle', 1, 2, { sameCycle: undefined }),
    shipment('wrong-station', 1, 2, { stationConflict: true }),
    shipment('return', 1, 2, { status: 'returning' }),
    shipment('transit', 1, 2, { status: 'transit', arrivalAt: 0 }),
    shipment('unobserved', 1, 2, { arrivalObservedAt: undefined }),
    shipment('locker-inserted', 1, 2, { arrivalAtSource: 'locker_created' }),
    shipment('coarse', 1, 2, { shippedAtPrecision: 'day' }),
    shipment('reverse', 2, 1),
    shipment('wrong-observation', 1, 2, { arrivalObservedAt: at(1.5) }),
    shipment('too-late', 1, 2, { shippingObservedAt: at(3) })
  ]);
  assert.equal(result.eligibleCount, 0);
  assert.deepEqual(result.excluded, {
    duplicate_identity: 2, cycle_conflict: 1, unknown_cycle: 1, station_conflict: 1, returned: 1,
    in_transit: 1, missing_observation: 1, unknown_time_source: 1, unknown_time_precision: 1,
    event_time_conflict: 1, observation_time_conflict: 1, arrival_before_prediction: 1
  });
  assert.deepEqual(result.overall, { sampleCount: 0, maeHours: null, intervalWidthHours: null, intervalCoverage: null });
});

test('ETA honors the minimum history and clamps windows to the observation time', () => {
  const rows = [shipment('seed', 0, 1), shipment('late-origin', 2, 10, { shippingObservedAt: at(4) })];
  assert.equal(backtestParcelEta(rows).unpredictedCount, 2);
  const result = backtestParcelEta(rows, { minHistory: 1 });
  assert.deepEqual(result.predictions[0].overall, { historyCount: 1, predictedAt: at(4), lowerAt: at(4), upperAt: at(4) });
  assert.equal(result.overall.intervalCoverage, 0);
  assert.throws(() => backtestParcelEta(rows, { minHistory: 0 }), RangeError);
});

test('a shipment first seen after delivery can train only later predictions', () => {
  const rows = [shipment('late', 0, 4, { shippingObservedAt: at(5), arrivalObservedAt: at(6) }),
    shipment('earlier-target', 5, 7), shipment('later-target', 10, 15)];
  const result = backtestParcelEta(rows, { minHistory: 1 });
  assert.equal(result.excluded.arrival_before_prediction, 1);
  assert.deepEqual(result.predictions.map(row => row.id), ['later-target']);
  assert.equal(result.predictions[0].overall.historyCount, 2);
});
