// Notification rules: the grammar a stored rule must follow, and when a rule fires, clears or stays
// quiet. See frugal-iot-server/docs/NOTIFICATIONS_PLAN.md for the N-n numbers.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Rules, validateRule } from '../rules.js';
import { makeOrg, makeTempDir, resetModuleState } from './support.js';

const T = 'dev/lotus/a/sht/temperature';
const L = 'dev/lotus/b/tank/level';
const MIN = 60 * 1000;
const below = (topic, value, extra = {}) => ({ op: '<', args: [{ topic }, value], ...extra });
const above = (topic, value, extra = {}) => ({ op: '>', args: [{ topic }, value], ...extra });

// A Rules on a clock the test moves, recording every event in order
function harness() {
  let clock = 1_000_000;
  const rules = new Rules({ now: () => clock });
  const events = [];
  for (const e of ['fired', 'cleared', 'suppressed']) rules.on(e, (ev) => events.push([e, ev.id, ev.values]));
  return {
    rules, events,
    advance: (ms) => { clock += ms; },
    read: (topic, value, retained = false) => rules.reading(topic, value, new Date(clock), retained),
    names: () => events.map(([e]) => e),
  };
}

describe('validateRule', () => {
  test('the example in N-2, with the topics it reads', () => {
    const r = validateRule({ op: 'and', args: [above(T, 20, { hysteresis: 1 }), below(L, 10)] });
    assert.deepEqual(r, { topics: [T, L], timed: false });
  });

  test('arithmetic is a value, and can be compared', () => {
    const r = validateRule({ op: '>', args: [{ topic: T }, { op: '+', args: [{ topic: 'dev/lotus/b/sht/temperature' }, 3] }] });
    assert.equal(r.topics.length, 2);
  });

  test('stale and for are timed', () => {
    assert.equal(validateRule({ op: 'stale', topic: T, seconds: 3600 }).timed, true);
    assert.equal(validateRule({ op: 'for', args: [above(T, 30)], seconds: 600 }).timed, true);
  });

  const refused = {
    'a value where a condition belongs': { topic: T },
    'a condition where a value belongs': { op: '>', args: [above(T, 1), 2] },
    'an unknown op': { op: 'eval', args: ['1'] },
    'a string': { op: '>', args: [{ topic: T }, '20'] },
    'a set path': below('dev/lotus/a/set/relay/on', 1),
    'a parameter': below('dev/lotus/a/sht/temperature/max', 1),
    'a wildcard': below('dev/lotus/+/sht/temperature', 1),
    'an extra key': { ...below(T, 1), code: 'x' },
    'hysteresis on ==': { op: '==', args: [{ topic: T }, 1], hysteresis: 1 },
    'negative hysteresis': below(T, 1, { hysteresis: -1 }),
    'no seconds': { op: 'stale', topic: T },
    'an empty and': { op: 'and', args: [] },
    'infinity': below(T, Infinity),
    'too deep': [...Array(10)].reduce((c) => ({ op: 'not', args: [c] }), below(T, 1)),
  };
  for (const [what, def] of Object.entries(refused)) {
    test(`refuses ${what}`, () => assert.throws(() => validateRule(def)));
  }
});

describe('firing', () => {
  let h;
  beforeEach(() => { h = harness(); });

  test('fires on the change to true, not on every reading that is true (N-4)', () => {
    h.rules.add({ id: 1, definition: below(L, 10) });
    h.read(L, 20);
    h.read(L, 9);
    h.read(L, 8);
    h.read(L, 7);
    assert.deepEqual(h.names(), ['fired']);
    assert.deepEqual(h.events[0][2], { [L]: 9 });
  });

  test('clears when it goes false', () => {
    h.rules.add({ id: 1, definition: below(L, 10) });
    h.read(L, 20); h.read(L, 9); h.read(L, 20);
    assert.deepEqual(h.names(), ['fired', 'cleared']);
  });

  test('hysteresis: below 10 fires, clears only above 11', () => {
    h.rules.add({ id: 1, definition: below(L, 10, { hysteresis: 1 }) });
    h.read(L, 20); h.read(L, 9.5); h.read(L, 10.5); h.read(L, 9.5); h.read(L, 10.9);
    assert.deepEqual(h.names(), ['fired']);
    h.read(L, 11.1);
    assert.deepEqual(h.names(), ['fired', 'cleared']);
  });

  test('firing again within the cooldown is suppressed, after it is sent', () => {
    h.rules.add({ id: 1, definition: below(L, 10), cooldownSeconds: 3600 });
    h.read(L, 20); h.read(L, 9); h.read(L, 20);
    h.advance(30 * MIN);
    h.read(L, 9);
    h.read(L, 20);
    h.advance(31 * MIN);
    h.read(L, 9);
    assert.deepEqual(h.names(), ['fired', 'cleared', 'suppressed', 'cleared', 'fired']);
  });

  test('the cooldown defaults to an hour', () => {
    h.rules.add({ id: 1, definition: below(L, 10) });
    h.read(L, 9); h.read(L, 20);
    h.advance(59 * MIN); h.read(L, 9); h.read(L, 20);
    h.advance(2 * MIN); h.read(L, 9);
    assert.deepEqual(h.names(), ['fired', 'cleared', 'suppressed', 'cleared', 'fired']);
  });

  test('and of two devices', () => {
    h.rules.add({ id: 1, definition: { op: 'and', args: [above(T, 20), below(L, 10)] } });
    h.read(T, 25);
    assert.deepEqual(h.names(), [], 'the level is unknown, so the rule is');
    h.read(L, 5);
    assert.deepEqual(h.names(), ['fired']);
    assert.deepEqual(h.events[0][2], { [T]: 25, [L]: 5 });
  });

  test('unknown neither fires nor clears; or is true if either side is', () => {
    h.rules.add({ id: 1, definition: { op: 'or', args: [above(T, 20), below(L, 10)] } });
    h.read(T, 25);
    assert.deepEqual(h.names(), ['fired']);
    h.read(T, null); // "nan" from a sensor
    h.read(T, 15);
    assert.deepEqual(h.names(), ['fired'], 'false or unknown is unknown');
    h.read(L, 20);
    assert.deepEqual(h.names(), ['fired', 'cleared']);
  });

  test('comparing two readings with arithmetic', () => {
    const outside = 'dev/lotus/b/sht/temperature';
    h.rules.add({ id: 1, definition: { op: '>', args: [{ topic: T }, { op: '+', args: [{ topic: outside }, 3] }] } });
    h.read(outside, 20); h.read(T, 22);
    assert.deepEqual(h.names(), []);
    h.read(T, 23.5);
    assert.deepEqual(h.names(), ['fired']);
  });

  test('division by zero is unknown, not Infinity', () => {
    h.rules.add({ id: 1, definition: { op: '>', args: [{ op: '/', args: [{ topic: T }, { topic: L }] }, 1] } });
    h.read(T, 5); h.read(L, 0);
    assert.deepEqual(h.names(), []);
  });

  test('a reading of a topic no rule mentions changes nothing', () => {
    h.rules.add({ id: 1, definition: below(L, 10) });
    h.read('dev/lotus/b/tank/other', 1);
    assert.deepEqual(h.names(), []);
  });

  test('removing a rule stops it', () => {
    h.rules.add({ id: 1, definition: below(L, 10) });
    h.rules.remove(1);
    h.read(L, 5);
    assert.deepEqual(h.names(), []);
    assert.equal(h.rules.byTopic.size, 0);
  });
});

describe('time', () => {
  let h;
  beforeEach(() => { h = harness(); });

  test('for: fires only once the condition has held that long', () => {
    h.rules.add({ id: 1, definition: { op: 'for', args: [above(T, 30)], seconds: 600 } });
    h.read(T, 35);
    h.advance(5 * MIN); h.rules.tick();
    h.read(T, 25); // a dip restarts the wait
    h.read(T, 35);
    h.advance(9 * MIN); h.rules.tick();
    assert.deepEqual(h.names(), []);
    h.advance(2 * MIN); h.rules.tick();
    assert.deepEqual(h.names(), ['fired']);
  });

  test('stale: fires when a device goes quiet, clears when it reports', () => {
    h.rules.add({ id: 1, definition: { op: 'stale', topic: T, seconds: 3600 } });
    h.read(T, 20);
    h.advance(59 * MIN); h.rules.tick();
    assert.deepEqual(h.names(), []);
    h.advance(2 * MIN); h.rules.tick();
    assert.deepEqual(h.names(), ['fired']);
    h.read(T, 20);
    assert.deepEqual(h.names(), ['fired', 'cleared']);
  });

  test('stale: right after a restart, only once the server has been up that long (N-5)', () => {
    h.rules.add({ id: 1, definition: { op: 'stale', topic: T, seconds: 3600 } });
    h.read(T, 20, true); // the broker's replay - says nothing about when it was measured
    h.advance(30 * MIN); h.rules.tick();
    assert.deepEqual(h.names(), []);
    h.advance(31 * MIN); h.rules.tick();
    assert.deepEqual(h.names(), ['fired']);
  });
});

describe('a restart is not an event (N-5)', () => {
  let h;
  beforeEach(() => { h = harness(); });

  test('a retained replay never fires a rule', () => {
    h.rules.add({ id: 1, definition: below(L, 10), active: false });
    h.read(L, 5, true);
    assert.deepEqual(h.names(), []);
  });

  test('a rule true before the restart and still true does not fire again', () => {
    h.rules.add({ id: 1, definition: below(L, 10), active: true, lastFiredAt: 0 });
    h.read(L, 5, true);
    h.read(L, 4);
    assert.deepEqual(h.names(), []);
  });

  test('a rule that went true while the server was down fires on the first live reading', () => {
    h.rules.add({ id: 1, definition: below(L, 10), active: false });
    h.read(L, 5, true);
    h.read(L, 5);
    assert.deepEqual(h.names(), ['fired']);
  });

  test('the cooldown carries over from before the restart', () => {
    h.rules.add({ id: 1, definition: below(L, 10), active: false, lastFiredAt: 1_000_000 - 10 * MIN });
    h.read(L, 5);
    assert.deepEqual(h.names(), ['suppressed']);
  });

  test('hysteresis remembers a rule that was true', () => {
    h.rules.add({ id: 1, definition: below(L, 10, { hysteresis: 1 }), active: true });
    h.read(L, 10.5); // inside the band: still true
    assert.deepEqual(h.names(), []);
  });

  test('a new rule takes its state from what is known, and fires nothing', () => {
    h.read(L, 5);
    assert.equal(h.rules.add({ id: 1, definition: below(L, 10) }), true, 'true now - the server says so in its confirmation');
    assert.deepEqual(h.rules.state(1), { active: true, lastFiredAt: undefined });
    assert.deepEqual(h.rules.readings(1), { [L]: 5 });
    assert.deepEqual(h.rules.readings(99), {});
    h.read(L, 4);
    assert.deepEqual(h.names(), []);
  });

  test('a new rule on a device not yet heard from is unknown', () => {
    assert.equal(h.rules.add({ id: 1, definition: below(L, 10) }), undefined);
  });
});

describe('from the logger', () => {
  test('messageReceived passes readings on, typed, with retained flagged', (t) => {
    const { dir, cleanup } = makeTempDir();
    t.after(cleanup);
    resetModuleState(dir);
    const org = makeOrg();
    org.rules = new Rules();
    const fired = [];
    org.rules.on('fired', (e) => fired.push(e.values));
    org.rules.add({ id: 1, definition: below('dev/lotus/n1/sht/temperature', 10), active: false });
    org.messageReceived(new Date(), 'dev/lotus/n1/sht/temperature', '5', true);
    assert.deepEqual(fired, []);
    org.messageReceived(new Date(), 'dev/lotus/n1/sht/temperature', '5.5', false);
    assert.deepEqual(fired, [{ 'dev/lotus/n1/sht/temperature': 5.5 }]);
  });
});
