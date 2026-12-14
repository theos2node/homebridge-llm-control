const assert = require('node:assert/strict');
const test = require('node:test');
const { JobScheduler } = require('../dist/scheduler/job-scheduler');

function fixture(t) {
  let now = 1000;
  const timers = new Map();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(global, 'setTimeout', (fn, delay) => {
    timers.set(fn, now + delay);
    return fn;
  });
  t.mock.method(global, 'clearTimeout', (fn) => timers.delete(fn));
  const warnings = [];
  const scheduler = new JobScheduler({ warn: message => warnings.push(message) });
  const state = {
    jobs: [{ id: 'a', createdAt: new Date(now).toISOString(), runAt: new Date(2000).toISOString(),
      action: { type: 'set_hb_entity', entityId: 'lamp', on: true } }],
    executed: [], warnings,
    persist: async jobs => { state.jobs = jobs; },
    execute: async job => { state.executed.push(job.action.on); },
    sync: () => scheduler.sync(() => state.jobs, state.persist, state.execute),
    advance: async time => {
      now = time;
      for (const [fn, due] of [...timers]) {
        if (due <= time) { timers.delete(fn); fn(); }
      }
      await new Promise(resolve => setImmediate(resolve));
    },
  };
  t.after(() => scheduler.stop());
  return state;
}

test('rescheduling the same ID cancels its previous deadline and uses the new action', async t => {
  const s = fixture(t);
  s.sync();
  s.jobs[0].runAt = new Date(3000).toISOString();
  s.sync();
  await s.advance(2000);
  assert.deepEqual(s.executed, []);
  s.jobs[0].action.on = false;
  s.sync();
  await s.advance(3000);
  assert.deepEqual(s.executed, [false]);
  assert.deepEqual(s.jobs, []);
});

test('a replacement scheduled during execution survives cleanup', async t => {
  const s = fixture(t);
  s.execute = async job => {
    s.jobs = [{ ...job, runAt: new Date(4000).toISOString() }];
    s.sync();
  };
  s.sync();
  await s.advance(2000);
  assert.equal(s.jobs.length, 1);
  assert.equal(Date.parse(s.jobs[0].runAt), 4000);
});

test('a failed cleanup retries fresh state without repeating the action', async t => {
  const s = fixture(t);
  let attempts = 0;
  s.persist = async jobs => {
    if (++attempts === 1) {
      s.jobs.push({ ...s.jobs[0], id: 'b', runAt: new Date(5000).toISOString() });
      throw new Error('busy');
    }
    s.jobs = jobs;
  };
  s.sync();
  await s.advance(2000);
  assert.deepEqual(s.executed, [true]);
  assert.equal(attempts, 2);
  assert.deepEqual(s.jobs.map(job => job.id), ['b']);
  assert.equal(s.warnings.length, 1);
});

test('startup pruning handles persistent write failures without unhandled rejections', async t => {
  const s = fixture(t);
  s.jobs[0].runAt = 'invalid';
  s.persist = async () => { throw new Error('disk full'); };
  s.sync();
  await s.advance(3000);
  assert.equal(s.warnings.length, 2);
  assert.deepEqual(s.executed, []);
});
