import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextCleanupAt, startDailyCleanup } from '../src/maintenance.ts';

test('清理固定在北京时间次日零点，不受服务器时区影响', () => {
  assert.equal(nextCleanupAt(Date.parse('2026-12-07T15:59:59.999Z')), Date.parse('2026-12-07T16:00:00.000Z'));
  assert.equal(nextCleanupAt(Date.parse('2026-12-07T16:00:00.000Z')), Date.parse('2026-12-08T16:00:00.000Z'));
  assert.equal(nextCleanupAt(Date.parse('2026-12-31T17:00:00.000Z')), Date.parse('2027-01-01T16:00:00.000Z'));
});

test('午夜自动触发且不重叠；失败后次日重试，停止后不再运行', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-07T15:59:59.000Z') });
  let calls = 0; let errors = 0; let release!: () => void;
  const stop = startDailyCleanup(async () => {
    calls++;
    if (calls === 1) await new Promise<void>(resolve => { release = resolve; });
    if (calls === 2) throw new Error('test failure');
  }, () => { errors++; });
  t.after(stop);
  t.mock.timers.tick(999); assert.equal(calls, 0);
  t.mock.timers.tick(1); assert.equal(calls, 1);
  t.mock.timers.tick(86_400_000); assert.equal(calls, 1);
  release(); await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(86_400_000); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2); assert.equal(errors, 1);
  t.mock.timers.tick(86_400_000); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 3);
  stop(); t.mock.timers.tick(86_400_000); assert.equal(calls, 3);
});
