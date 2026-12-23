// An in-memory IndexedDB for node tests of store/db.js and what is built on it: the subset the app uses (open with
// upgrade, object stores with keyPath or out-of-line keys, transactions with get/put/delete/getAll/getAllKeys over
// keys and key ranges, abort and auto-commit). Number, string and array keys, ordered as IndexedDB orders them.
// A transaction commits once a macrotask passes with no request pending; a request made after that throws
// TransactionInactiveError, as in a browser (awaiting non-IndexedDB work inside a transaction is a bug).

const later = (fn) => setTimeout(fn, 0);

function domError(name, message = name) {
  return new DOMException(message, name);
}

function typeRank(k) {
  if (typeof k === 'number') return 1;
  if (typeof k === 'string') return 3;
  if (Array.isArray(k)) return 5;
  throw domError('DataError', `not a valid key: ${String(k)}`);
}

export function cmp(a, b) {
  const ra = typeRank(a), rb = typeRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 5) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = cmp(a[i], b[i]);
      if (c) return c;
    }
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }
  if (Number.isNaN(a) || Number.isNaN(b)) throw domError('DataError', 'NaN is not a key');
  return a === b ? 0 : a < b ? -1 : 1;
}

export class FakeKeyRange {
  constructor(lower, upper, lowerOpen = false, upperOpen = false) {
    Object.assign(this, { lower, upper, lowerOpen, upperOpen });
  }

  static bound(lower, upper, lowerOpen = false, upperOpen = false) {
    if (cmp(lower, upper) > 0) throw domError('DataError', 'lower bound above upper bound');
    return new FakeKeyRange(lower, upper, lowerOpen, upperOpen);
  }

  static only(k) {
    return new FakeKeyRange(k, k);
  }

  includes(k) {
    const lo = cmp(k, this.lower), hi = cmp(k, this.upper);
    return (this.lowerOpen ? lo > 0 : lo >= 0) && (this.upperOpen ? hi < 0 : hi <= 0);
  }
}

const matches = (q, k) => (q instanceof FakeKeyRange ? q.includes(k) : cmp(q, k) === 0);
const clone = (v) => structuredClone(v);

class Request {
  constructor(tx) {
    this.transaction = tx;
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
  }
}

class Store {
  constructor(tx, name) {
    this.tx = tx;
    this.name = name;
    this.def = tx.db.data.stores.get(name);
    this.keyPath = this.def.keyPath;
  }

  queue(fn) {
    return this.tx.queue(fn);
  }

  rows() {
    return [...this.def.rows.entries()].sort((a, b) => cmp(a[1].key, b[1].key)).map(([, r]) => r);
  }

  get(query) {
    return this.queue(() => {
      const row = this.rows().find((r) => matches(query, r.key));
      return row ? clone(row.value) : undefined;
    });
  }

  getAll(query) {
    return this.queue(() => this.rows().filter((r) => query === undefined || matches(query, r.key)).map((r) => clone(r.value)));
  }

  getAllKeys(query) {
    return this.queue(() => this.rows().filter((r) => query === undefined || matches(query, r.key)).map((r) => clone(r.key)));
  }

  count(query) {
    return this.queue(() => this.rows().filter((r) => query === undefined || matches(query, r.key)).length);
  }

  put(value, key) {
    if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError');
    const k = this.keyPath ? value && value[this.keyPath] : key;
    if (k === undefined) throw domError('DataError', 'no key');
    typeRank(k);
    const copy = clone(value);
    return this.queue(() => {
      this.tx.touch(this.name);
      const fake = this.tx.db.factory;
      if (fake.failPut && fake.failPut(this.name, k, copy)) throw domError('QuotaExceededError', 'fake quota');
      this.def.rows.set(JSON.stringify(k), { key: clone(k), value: copy });
      return clone(k);
    });
  }

  delete(query) {
    if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError');
    return this.queue(() => {
      this.tx.touch(this.name);
      for (const [id, r] of [...this.def.rows.entries()]) if (matches(query, r.key)) this.def.rows.delete(id);
      return undefined;
    });
  }
}

class Transaction {
  constructor(db, names, mode) {
    this.db = db;
    this.names = names;
    this.mode = mode;
    this.active = true;
    this.finished = false;
    this.pending = [];
    this.backup = new Map();
    this.error = null;
    this.oncomplete = null;
    this.onabort = null;
    this.onerror = null;
    this.scheduled = false;
    this.schedule();
  }

  objectStore(name) {
    if (!this.names.includes(name)) throw domError('NotFoundError', `store ${name} not in this transaction`);
    return new Store(this, name);
  }

  touch(name) {
    if (!this.backup.has(name)) this.backup.set(name, new Map(this.db.data.stores.get(name).rows));
  }

  queue(fn) {
    if (this.finished || !this.active) throw domError('TransactionInactiveError');
    const req = new Request(this);
    this.pending.push({ req, fn });
    this.schedule();
    return req;
  }

  schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    later(() => this.run());
  }

  run() {
    this.scheduled = false;
    if (this.finished) return;
    if (!this.pending.length) {
      this.active = false; // a whole macrotask passed with nothing to do: commit
      this.finished = true;
      this.db.factory.commits += 1;
      if (this.oncomplete) this.oncomplete({ target: this });
      return;
    }
    const { req, fn } = this.pending.shift();
    this.active = true;
    try {
      req.result = fn();
      if (req.onsuccess) req.onsuccess({ target: req });
    } catch (err) {
      req.error = err;
      let prevented = false;
      if (req.onerror) req.onerror({ target: req, preventDefault: () => { prevented = true; } });
      if (!prevented) {
        // as in a browser, the handler's microtasks run first (they may abort it themselves), then it aborts
        later(() => {
          if (this.finished) return;
          this.error = err;
          this.abort();
        });
        this.scheduled = true;
        return;
      }
    }
    // keep the transaction active for the microtasks the handler queued, then look again
    later(() => {
      this.active = false;
      this.run();
    });
    this.scheduled = true;
  }

  abort() {
    if (this.finished) throw domError('InvalidStateError', 'transaction already finished');
    this.finished = true;
    this.active = false;
    for (const [name, rows] of this.backup) this.db.data.stores.get(name).rows = rows;
    for (const { req } of this.pending) req.error = domError('AbortError');
    this.pending = [];
    if (!this.error) this.error = domError('AbortError');
    later(() => {
      if (this.onabort) this.onabort({ target: this });
    });
  }
}

class Connection {
  constructor(factory, data) {
    this.factory = factory;
    this.data = data;
    this.closed = false;
    this.onversionchange = null;
    this.upgrading = false;
  }

  get objectStoreNames() {
    const names = [...this.data.stores.keys()];
    return { contains: (n) => names.includes(n), length: names.length, item: (i) => names[i] };
  }

  createObjectStore(name, opts = {}) {
    if (!this.upgrading) throw domError('InvalidStateError', 'not in an upgrade');
    if (this.data.stores.has(name)) throw domError('ConstraintError', `store ${name} exists`);
    this.data.stores.set(name, { keyPath: opts.keyPath || null, rows: new Map() });
    return {};
  }

  transaction(names, mode = 'readonly') {
    if (this.closed) throw domError('InvalidStateError', 'connection closed');
    const list = Array.isArray(names) ? names : [names];
    for (const n of list) if (!this.data.stores.has(n)) throw domError('NotFoundError', `no store ${n}`);
    return new Transaction(this, list, mode);
  }

  close() {
    this.closed = true;
  }
}

/** A fresh, empty fake: {indexedDB, IDBKeyRange, databases, stats}. `failPut(store, key, value)` can refuse writes. */
export function createFakeIndexedDB() {
  const databases = new Map();
  const factory = {
    commits: 0,
    failPut: null,
    failOpen: false,
    open(name, version = 1) {
      const req = new Request(null);
      req.onupgradeneeded = null;
      req.onblocked = null;
      later(() => {
        if (factory.failOpen) {
          req.error = domError('UnknownError', 'fake open failure');
          if (req.onerror) req.onerror({ target: req });
          return;
        }
        let data = databases.get(name);
        const old = data ? data.version : 0;
        if (!data) {
          data = { version: 0, stores: new Map() };
          databases.set(name, data);
        }
        const conn = new Connection(factory, data);
        req.result = conn;
        if (version > old) {
          conn.upgrading = true;
          data.version = version;
          if (req.onupgradeneeded) req.onupgradeneeded({ target: req, oldVersion: old, newVersion: version });
          conn.upgrading = false;
        }
        if (req.onsuccess) req.onsuccess({ target: req });
      });
      return req;
    },
    deleteDatabase(name) {
      databases.delete(name);
      const req = new Request(null);
      later(() => req.onsuccess && req.onsuccess({ target: req }));
      return req;
    },
  };
  return { indexedDB: factory, IDBKeyRange: FakeKeyRange, databases };
}
