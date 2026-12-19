// Notification rules: which readings make a rule true, and when it changes. No database and no
// network - frugal-iot-server stores the rules, decides who hears them, and delivers.
// See frugal-iot-server/docs/NOTIFICATIONS_PLAN.md, whose N-n numbers the comments below cite.

import { EventEmitter } from 'node:events';

const COMPARE = {
  '>': (a, b) => a > b,
  '<': (a, b) => a < b,
  '>=': (a, b) => a >= b,
  '<=': (a, b) => a <= b,
  '==': (a, b) => a === b,
  '!=': (a, b) => a !== b,
};
// While a comparison holds, hysteresis moves its limit against the reading, so it releases only
// once the reading is clear of the limit by that much (N-4).
const RELEASE = { '>': -1, '>=': -1, '<': 1, '<=': 1 };
const ARITH = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => (b === 0 ? undefined : a / b),
};
// Bounds on what a stored rule may ask for, so evaluating one per reading stays cheap
const LIMITS = { depth: 8, nodes: 50, topics: 10, args: 10, seconds: 31 * 24 * 3600 };
// org/project/node/module/leaf - a reading, never a set/ path or a parameter
const TOPIC = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+){4}$/;
const DEFAULT_COOLDOWN_SECONDS = 3600;
const TICK_MS = 60 * 1000;

function isTopic(t) {
  return typeof t === 'string' && TOPIC.test(t) && t.split('/')[3] !== 'set';
}

function onlyKeys(node, allowed, where) {
  for (const k of Object.keys(node)) {
    if (!allowed.includes(k)) throw new Error(`${where}: unexpected "${k}"`);
  }
}

function checkSeconds(s, where) {
  if (typeof s !== 'number' || !Number.isFinite(s) || s <= 0 || s > LIMITS.seconds) {
    throw new Error(`${where}: seconds must be a number from 1 to ${LIMITS.seconds}`);
  }
}

// Throws, saying what is wrong, unless `definition` is a condition in the grammar of N-2.
// Returns what the server needs to store beside it: the topics it reads, and whether time alone
// can change it (so it is re-evaluated on a timer as well as on readings).
export function validateRule(definition) {
  const topics = new Set();
  let nodes = 0;
  let timed = false;
  const walk = (node, kind, depth) => {
    const where = `${kind} at depth ${depth}`;
    if (++nodes > LIMITS.nodes) throw new Error(`more than ${LIMITS.nodes} parts`);
    if (depth > LIMITS.depth) throw new Error(`nested more than ${LIMITS.depth} deep`);
    if (kind === 'value' && typeof node === 'number') {
      if (!Number.isFinite(node)) throw new Error(`${where}: not a finite number`);
      return;
    }
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`${where}: expected an object`);
    if (kind === 'value' && node.topic !== undefined && node.op === undefined) {
      onlyKeys(node, ['topic'], where);
      if (!isTopic(node.topic)) throw new Error(`${where}: "${node.topic}" is not org/project/node/module/leaf`);
      topics.add(node.topic);
      return;
    }
    const { op, args } = node;
    const argsOf = (n, argKind, more = []) => {
      if (!Array.isArray(args)) throw new Error(`${where}: "${op}" needs args`);
      if (n !== undefined && args.length !== n) throw new Error(`${where}: "${op}" takes ${n} args`);
      if (args.length < 1 || args.length > LIMITS.args) throw new Error(`${where}: "${op}" takes 1 to ${LIMITS.args} args`);
      onlyKeys(node, ['op', 'args', ...more], where);
      args.forEach((a) => walk(a, argKind, depth + 1));
    };
    if (kind === 'value') {
      if (!ARITH[op]) throw new Error(`${where}: "${op}" is not a value`);
      return argsOf(2, 'value');
    }
    if (COMPARE[op]) {
      argsOf(2, 'value', ['hysteresis']);
      if (node.hysteresis !== undefined) {
        if (!RELEASE[op]) throw new Error(`${where}: "${op}" cannot have hysteresis`);
        if (typeof node.hysteresis !== 'number' || !Number.isFinite(node.hysteresis) || node.hysteresis < 0) {
          throw new Error(`${where}: hysteresis must be a number, 0 or more`);
        }
      }
      return;
    }
    if (op === 'and' || op === 'or') return argsOf(undefined, 'condition');
    if (op === 'not') return argsOf(1, 'condition');
    if (op === 'for') {
      timed = true;
      checkSeconds(node.seconds, where);
      return argsOf(1, 'condition', ['seconds']);
    }
    if (op === 'stale') {
      timed = true;
      onlyKeys(node, ['op', 'topic', 'seconds'], where);
      if (!isTopic(node.topic)) throw new Error(`${where}: "${node.topic}" is not org/project/node/module/leaf`);
      checkSeconds(node.seconds, where);
      topics.add(node.topic);
      return;
    }
    throw new Error(`${where}: "${op}" is not a condition`);
  };
  walk(definition, 'condition', 0);
  if (topics.size > LIMITS.topics) throw new Error(`more than ${LIMITS.topics} topics`);
  return { topics: [...topics], timed };
}

// Undefined means unknown - a missing reading, or a sum with one in it - and spreads upward, so a
// rule with nothing to go on neither fires nor clears (N-2).
function and(results) {
  if (results.includes(false)) return false;
  return results.includes(undefined) ? undefined : true;
}
function or(results) {
  if (results.includes(true)) return true;
  return results.includes(undefined) ? undefined : false;
}

export class Rules extends EventEmitter {
  constructor({ now = Date.now } = {}) {
    super();
    this.now = now;
    // A device unheard since before a restart is only stale once the server has been up that long
    this.startedAt = now();
    this.rules = new Map(); // id -> rule
    this.byTopic = new Map(); // topic -> Set of ids
    this.values = new Map(); // topic -> { value, at } - at is undefined until a live reading
    this.timer = null;
  }

  start(intervalMs = TICK_MS) {
    this.stop();
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // `active` and `lastFiredAt` are the rule's state from before a restart (N-5); without them the
  // rule is new, takes its state from the readings already here, and fires nothing until it changes.
  // Returns whether it is true now - undefined if that is not known yet.
  add({ id, definition, cooldownSeconds = DEFAULT_COOLDOWN_SECONDS, active, lastFiredAt }) {
    const { topics, timed } = validateRule(definition);
    this.remove(id);
    const rule = {
      id, definition, topics, timed,
      cooldownMs: cooldownSeconds * 1000,
      active: !!active,
      lastFiredAt,
    };
    rule.evaluate = this.compile(definition, rule.active);
    this.rules.set(id, rule);
    for (const t of topics) {
      if (!this.byTopic.has(t)) this.byTopic.set(t, new Set());
      this.byTopic.get(t).add(id);
    }
    const now = rule.evaluate(this.now());
    if (active === undefined && now !== undefined) rule.active = now;
    return now;
  }

  remove(id) {
    const rule = this.rules.get(id);
    if (!rule) return;
    for (const t of rule.topics) {
      const ids = this.byTopic.get(t);
      ids.delete(id);
      if (!ids.size) this.byTopic.delete(t);
    }
    this.rules.delete(id);
  }

  set(rules) {
    for (const id of [...this.rules.keys()]) this.remove(id);
    for (const r of rules) this.add(r);
  }

  state(id) {
    const rule = this.rules.get(id);
    return rule && { active: rule.active, lastFiredAt: rule.lastFiredAt };
  }

  // What the rule reads, as it stands - for a message about a rule that has not fired
  readings(id) {
    const rule = this.rules.get(id);
    return rule ? this.valuesOf(rule) : {};
  }

  // Every message the logger receives. A retained one is the broker replaying its store, not a
  // node reporting: it updates what rules read, but only a live reading may change a rule (N-5).
  reading(topicPath, value, date, retained = false) {
    if (!isTopic(topicPath)) return;
    const at = date ? date.valueOf() : this.now();
    const prev = this.values.get(topicPath);
    const v = (typeof value === 'number' && Number.isFinite(value)) ? value : undefined;
    this.values.set(topicPath, { value: v, at: retained ? prev && prev.at : at });
    if (retained) return;
    const ids = this.byTopic.get(topicPath);
    if (ids) for (const id of ids) this.update(this.rules.get(id), at);
  }

  // Time alone changes "stale" and "for"
  tick(at = this.now()) {
    for (const rule of this.rules.values()) if (rule.timed) this.update(rule, at);
  }

  update(rule, at) {
    const now = rule.evaluate(at);
    if (now === undefined || now === rule.active) return;
    rule.active = now;
    const event = { id: rule.id, at, values: this.valuesOf(rule) };
    if (!now) return this.emit('cleared', event);
    // A rule that clears and fires again within its cooldown is logged, not sent (N-4)
    if (rule.lastFiredAt !== undefined && at - rule.lastFiredAt < rule.cooldownMs) {
      return this.emit('suppressed', event);
    }
    rule.lastFiredAt = at;
    this.emit('fired', event);
  }

  valuesOf(rule) {
    const out = {};
    for (const t of rule.topics) out[t] = this.values.has(t) ? this.values.get(t).value : undefined;
    return out;
  }

  // A function of time for each node. Comparisons and "for" keep memory between evaluations,
  // which starts as the rule's own state - exact for a single comparison or an "and" of them.
  compile(node, active) {
    if (typeof node === 'number') return () => node;
    if (node.op === undefined) return () => this.values.get(node.topic)?.value;
    const args = (node.args || []).map((a) => this.compile(a, active));
    if (ARITH[node.op]) {
      const f = ARITH[node.op];
      return (at) => {
        const [a, b] = args.map((g) => g(at));
        if (a === undefined || b === undefined) return undefined;
        const r = f(a, b);
        return Number.isFinite(r) ? r : undefined;
      };
    }
    if (COMPARE[node.op]) {
      const f = COMPARE[node.op];
      const shift = (node.hysteresis || 0) * (RELEASE[node.op] || 0);
      let holding = active;
      return (at) => {
        const [a, b] = args.map((g) => g(at));
        if (a === undefined || b === undefined) return undefined;
        holding = f(a, holding ? b + shift : b);
        return holding;
      };
    }
    // Every argument is evaluated, not short-circuited, so each one's memory stays current
    if (node.op === 'and') return (at) => and(args.map((g) => g(at)));
    if (node.op === 'or') return (at) => or(args.map((g) => g(at)));
    if (node.op === 'not') return (at) => { const r = args[0](at); return r === undefined ? undefined : !r; };
    if (node.op === 'for') {
      const ms = node.seconds * 1000;
      let since = active ? -Infinity : null;
      return (at) => {
        const r = args[0](at);
        if (r === undefined) return undefined;
        if (!r) { since = null; return false; }
        if (since === null) since = at;
        return at - since >= ms;
      };
    }
    if (node.op === 'stale') {
      const ms = node.seconds * 1000;
      return (at) => at - (this.values.get(node.topic)?.at ?? this.startedAt) > ms;
    }
    throw new Error(`unknown op "${node.op}"`); // validateRule has already refused it
  }
}
