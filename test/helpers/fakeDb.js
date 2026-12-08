/**
 * A very small in-memory stand-in for the Mongoose models the money services
 * use, so those services can be tested without a database.
 *
 * It keeps the two properties the services rely on:
 *   - a conditional update (`findOneAndUpdate`, `updateOne`) checks and writes
 *     in one step, so only one of two racing callers can win;
 *   - unique indexes reject duplicates with error code 11000.
 * Every call yields once before running, so concurrent flows really interleave.
 */
import mongoose from 'mongoose';

const tick = () => new Promise((resolve) => setImmediate(resolve));

const isOid = (v) => v && typeof v === 'object' && v._bsontype === 'ObjectId';
const norm = (v) => {
  if (v instanceof Date) return v.getTime();
  if (isOid(v)) return String(v);
  return v;
};
const same = (a, b) => norm(a) === norm(b) || (a != null && b != null && String(norm(a)) === String(norm(b)));

const getPath = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
const setPath = (doc, path, value) => {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys.at(-1)] = value;
};
const unsetPath = (doc, path) => {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null) return;
    o = o[k];
  }
  delete o[keys.at(-1)];
};

const isOps = (c) =>
  c && typeof c === 'object' && !(c instanceof Date) && !isOid(c) && !Array.isArray(c) &&
  Object.keys(c).length > 0 && Object.keys(c).every((k) => k.startsWith('$'));

// As in MongoDB, null in a filter also matches a missing field.
const equal = (value, cond) => (cond === null ? value == null : same(value, cond));

const matchField = (value, cond) => {
  if (!isOps(cond)) return equal(value, cond);
  return Object.entries(cond).every(([op, arg]) => {
    switch (op) {
      case '$in': return arg.some((x) => equal(value, x));
      case '$nin': return !arg.some((x) => same(value, x));
      case '$ne': return !equal(value, arg);
      case '$exists': return (value !== undefined && value !== null) === arg;
      case '$lt': return value != null && norm(value) < norm(arg);
      case '$lte': return value != null && norm(value) <= norm(arg);
      case '$gt': return value != null && norm(value) > norm(arg);
      case '$gte': return value != null && norm(value) >= norm(arg);
      default: throw new Error(`fakeDb: unsupported operator ${op}`);
    }
  });
};

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([key, cond]) => matchField(getPath(doc, key), cond));

/** Copy a stored document deeply enough that callers can't change the store. */
const copy = (v) => {
  if (v instanceof Date) return new Date(v.getTime());
  if (isOid(v) || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(copy);
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = copy(x);
  return out;
};

const sortDocs = (docs, spec) => {
  if (!spec) return docs;
  const keys = Object.entries(spec);
  return [...docs].sort((a, b) => {
    for (const [k, dir] of keys) {
      const x = norm(getPath(a, k));
      const y = norm(getPath(b, k));
      if (x === y) continue;
      if (x == null) return 1;
      if (y == null) return -1;
      return (x < y ? -1 : 1) * (dir < 0 ? -1 : 1);
    }
    return 0;
  });
};

class FakeCollection {
  constructor({ unique = [], defaults = {} } = {}) {
    this.docs = [];
    this.unique = unique; // array of key lists, e.g. [['listingId', 'night']]
    this.defaults = defaults;
  }

  reset() { this.docs = []; }

  _checkUnique(candidate, ignore) {
    for (const spec of this.unique) {
      // A spec is a list of keys, or { keys, where } for a partial index.
      const keys = Array.isArray(spec) ? spec : spec.keys;
      const where = Array.isArray(spec) ? null : spec.where;
      if (keys.some((k) => candidate[k] == null)) continue; // sparse
      if (where && !matches(candidate, where)) continue;
      const clash = this.docs.find((d) => d !== ignore && (!where || matches(d, where))
        && keys.every((k) => same(d[k], candidate[k])));
      if (clash) {
        const err = new Error(`E11000 duplicate key: ${keys.join(',')}`);
        err.code = 11000;
        throw err;
      }
    }
  }

  /** A loaded document: a copy that writes back only the fields you changed. */
  _hydrate(stored) {
    if (!stored) return null;
    const snapshot = copy(stored);
    const doc = copy(stored);
    const self = this;
    Object.defineProperty(doc, 'save', {
      enumerable: false,
      value: async function save() {
        await tick();
        const live = self.docs.find((d) => same(d._id, doc._id));
        if (!live) throw new Error('fakeDb: document no longer exists');
        // Like Mongoose, write back only the fields changed since loading, so a
        // stale copy can't undo another request's update to a different field.
        const changed = {};
        for (const k of new Set([...Object.keys(doc), ...Object.keys(snapshot)])) {
          if (JSON.stringify(doc[k]) !== JSON.stringify(snapshot[k])) changed[k] = doc[k];
        }
        self._checkUnique({ ...live, ...changed }, live);
        for (const [k, v] of Object.entries(changed)) {
          if (v === undefined) delete live[k]; else live[k] = copy(v);
          snapshot[k] = copy(v);
        }
        return doc;
      },
    });
    Object.defineProperty(doc, 'toObject', { enumerable: false, value: () => copy(doc) });
    return doc;
  }

  /** A result that can be awaited directly or after .sort()/.limit()/.select()/.lean(). */
  _query(filter, { one }) {
    let sortSpec = null;
    let max = null;
    const q = {
      select: () => q,
      lean: () => q,
      populate: () => q,
      sort: (spec) => { sortSpec = spec; return q; },
      limit: (n) => { max = n; return q; },
      then: (resolve, reject) => tick().then(() => {
        let found = sortDocs(this.docs.filter((d) => matches(d, filter)), sortSpec);
        if (max != null) found = found.slice(0, max);
        return one ? this._hydrate(found[0]) : found.map((d) => this._hydrate(d));
      }).then(resolve, reject),
    };
    return q;
  }

  _insert(data) {
    const stored = { _id: new mongoose.Types.ObjectId(), ...copy(this.defaults), ...copy(data) };
    this._checkUnique(stored);
    this.docs.push(stored);
    return stored;
  }

  async create(data) { await tick(); return this._hydrate(this._insert(data)); }

  async insertMany(list) {
    await tick();
    const out = [];
    for (const data of list) out.push(this._insert(data)); // stops at the first duplicate
    return out;
  }

  findById(id) { return this._query({ _id: id }, { one: true }); }
  findOne(filter) { return this._query(filter, { one: true }); }
  find(filter) { return this._query(filter, { one: false }); }

  async countDocuments(filter) { await tick(); return this.docs.filter((d) => matches(d, filter)).length; }

  _apply(stored, update) {
    const next = copy(stored);
    for (const [k, v] of Object.entries(update.$set || {})) setPath(next, k, copy(v));
    for (const k of Object.keys(update.$unset || {})) unsetPath(next, k);
    for (const [k, v] of Object.entries(update.$inc || {})) setPath(next, k, (getPath(next, k) || 0) + v);
    this._checkUnique(next, stored);
    for (const k of Object.keys(stored)) delete stored[k];
    Object.assign(stored, next);
  }

  /** Check-and-write in one synchronous step: this is the atomic part. */
  async findOneAndUpdate(filter, update, opts = {}) {
    await tick();
    let stored = this.docs.find((d) => matches(d, filter));
    if (!stored) {
      if (!opts.upsert) return null;
      const base = {};
      for (const [k, v] of Object.entries(filter)) if (!isOps(v)) base[k] = v;
      stored = this._insert({ ...base, ...(update.$setOnInsert || {}) });
    }
    this._apply(stored, update);
    return this._hydrate(stored);
  }

  async updateOne(filter, update) {
    await tick();
    const stored = this.docs.find((d) => matches(d, filter));
    if (!stored) return { matchedCount: 0, modifiedCount: 0 };
    this._apply(stored, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async updateMany(filter, update) {
    await tick();
    const found = this.docs.filter((d) => matches(d, filter));
    for (const stored of found) this._apply(stored, update);
    return { matchedCount: found.length, modifiedCount: found.length };
  }

  async deleteMany(filter) {
    await tick();
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => !matches(d, filter));
    return { deletedCount: before - this.docs.length };
  }

  async deleteOne(filter) {
    await tick();
    const i = this.docs.findIndex((d) => matches(d, filter));
    if (i >= 0) this.docs.splice(i, 1);
    return { deletedCount: i >= 0 ? 1 : 0 };
  }
}

export { FakeCollection, tick };
