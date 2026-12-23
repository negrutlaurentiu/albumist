// Parity runner: replays tests/golden/<suite>.json, written by tools/gen_parity_cases.py from the desktop's own Python
// code, against the JS port each file names, and deep-compares every result. A suite whose module does not exist yet
// is skipped (not failed), so the ports can land one at a time.
//
//   node --test mobile/tests/parity/run.mjs
//   PARITY_ONLY=layout,dates PARITY_MAX=20 node --test mobile/tests/parity/run.mjs
//
// Conventions (tools/gen_parity_cases.py's docstring has the full list): the port's export `fn` is called with the
// case's args; {"$map": [...]} arrives as a Map, {"$ref": name} as a fresh copy of the file's refs[name],
// {"$float": v} as pyrt.pyFloat(v). Python tuples are arrays; a group with "tuple": ["a", "b"] also accepts an
// object {a, b} from the port. ValueError / OpError cases must throw with Python's exact message (and an OpError's
// .key); KeyError / TypeError cases must throw.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

process.env.TZ = 'UTC'; // the goldens' epoch-seconds names and lastModified dates are UTC

const MOBILE = new URL('../../', import.meta.url);
const GOLDEN = new URL('../golden/', import.meta.url);
const ONLY = (process.env.PARITY_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_REPORTED = Number(process.env.PARITY_MAX) || 6;

const pyrt = await import(new URL('app/core/pyrt.js', MOBILE).href);

// formats.js holds the presets and sizes once load(data/formats.json) has run; the other ports use it through
// their imports, so it is loaded once, before any suite.
let formatsLoadError = null;
const formatsUrl = new URL('app/core/formats.js', MOBILE);
if (existsSync(formatsUrl)) {
  try {
    const formats = await import(formatsUrl.href);
    if (typeof formats.load !== 'function') throw new Error('app/core/formats.js does not export load(json)');
    formats.load(JSON.parse(readFileSync(new URL('app/data/formats.json', MOBILE), 'utf8')));
  } catch (err) {
    formatsLoadError = err;
  }
}

// ---------------------------------------------------------------- values

function revive(v, refs) {
  if (Array.isArray(v)) return v.map((x) => revive(x, refs));
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1) {
      if (keys[0] === '$map') return new Map(v.$map.map(([k, x]) => [k, revive(x, refs)]));
      if (keys[0] === '$ref') {
        if (!(v.$ref in refs)) throw new Error(`golden: unknown $ref ${v.$ref}`);
        return revive(refs[v.$ref], refs); // a fresh copy for every use: a port that mutates cannot leak
      }
      if (keys[0] === '$float') return pyrt.pyFloat(v.$float);
    }
    const out = {};
    for (const k of keys) out[k] = revive(v[k], refs);
    return out;
  }
  return v;
}

/** A port's result as plain JSON-like data: undefined -> null, BigInt -> number, Map -> object. */
function plain(v) {
  if (v === undefined) return null;
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof pyrt.PyFloat) return v.value;
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [String(k), plain(x)]));
  if (ArrayBuffer.isView(v)) return Array.from(v);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = plain(x);
    return out;
  }
  return v;
}

function norm(v, tuple) {
  if (tuple && v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Map) && tuple.every((k) => k in v)) {
    v = tuple.map((k) => v[k]);
  }
  return plain(v);
}

function show(v, max = 400) {
  let s;
  try {
    s = JSON.stringify(plain(v), (k, x) => (typeof x === 'bigint' ? Number(x) : x));
  } catch {
    s = String(v);
  }
  if (s === undefined) s = String(v);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** The first difference between a port's value and Python's, as "path: got ..., want ...", or null. */
function diff(got, want, tol = 0, path = '$') {
  if (typeof want === 'number') {
    if (typeof got === 'number' && (got === want || (tol > 0 && Math.abs(got - want) <= tol * Math.max(1, Math.abs(want))))) {
      return null;
    }
    return `${path}: got ${show(got, 120)}, want ${show(want, 120)}`;
  }
  if (want === null || typeof want !== 'object') {
    return got === want ? null : `${path}: got ${show(got, 120)}, want ${show(want, 120)}`;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got)) return `${path}: got ${show(got, 120)}, want an array of ${want.length}`;
    for (let i = 0; i < Math.min(got.length, want.length); i++) {
      const d = diff(got[i], want[i], tol, `${path}[${i}]`);
      if (d) return d;
    }
    return got.length === want.length ? null : `${path}: got ${got.length} items, want ${want.length}`;
  }
  if (!got || typeof got !== 'object' || Array.isArray(got)) return `${path}: got ${show(got, 120)}, want an object`;
  for (const k of Object.keys(want)) {
    if (!(k in got)) return `${path}.${k}: missing (want ${show(want[k], 120)})`;
    const d = diff(got[k], want[k], tol, `${path}.${k}`);
    if (d) return d;
  }
  const extra = Object.keys(got).filter((k) => !(k in want));
  return extra.length ? `${path}: unexpected key(s) ${extra.join(', ')}` : null;
}

function errorProblem(err, want) {
  if (want.type === 'ValueError' || want.type === 'OpError') {
    const msg = err && err.message;
    if (msg !== want.message) return `threw ${show(msg, 200)}, want ${want.type} ${show(want.message, 200)}`;
    if (want.type === 'OpError' && (err && err.key) !== want.key) {
      return `threw key ${show(err && err.key)}, want OpError key ${show(want.key)}`;
    }
  }
  return null;
}

function report(args, problem) {
  return `args: ${show(args, 300)}\n  ${problem}`;
}

// ---------------------------------------------------------------- calls

function runCase(fn, c, refs, group) {
  const args = revive(c.args, refs);
  let out;
  try {
    out = fn(...args);
  } catch (err) {
    if (c.error) {
      const p = errorProblem(err, c.error);
      return p && report(c.args, p);
    }
    return report(c.args, `threw ${err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : err}`);
  }
  if (c.error) return report(c.args, `returned ${show(out, 200)}, want ${c.error.type}: ${c.error.message}`);
  const d = diff(norm(out, group.tuple), c.expect, group.tol || 0);
  return d && report(c.args, d);
}

const SPECIAL = {
  /** sorted(names, key=natKey) with pyrt's pySorted, the port's natKey. */
  natSort(mod, c) {
    const got = pyrt.pySorted(c.args[0], mod.natKey);
    const d = diff(got, c.expect);
    return d && report(c.args, d);
  },

  /** The engine's String.prototype.toLowerCase against Python's str.lower(), one code point at a time. */
  lowerTable(mod, c) {
    const chars = Array.from(c.args[0]);
    const bad = [];
    chars.forEach((ch, i) => {
      if (ch.toLowerCase() !== c.expect[i]) {
        bad.push(`U+${ch.codePointAt(0).toString(16).toUpperCase()} -> ${show(ch.toLowerCase())}, Python ${show(c.expect[i])}`);
      }
    });
    return bad.length ? `${bad.length} code points lower-case differently from Python ${'\n  '}${bad.slice(0, 10).join('\n  ')}` : null;
  },

  /** apply_op over a sequence; each step starts from Python's previous result, and inputs must not be mutated. */
  opSequence(mod, c, refs, group) {
    if (typeof mod.applyOp !== 'function') return 'the module does not export applyOp(op, state, fmt, photos, args)';
    let state = revive(c.start.state, refs);
    let fmt = revive(c.start.fmt, refs);
    const photos = revive(c.start.photos, refs);
    const problems = [];
    c.steps.forEach((step, i) => {
      const args = revive(step.args, refs);
      const before = show(state, Infinity) + show(fmt, Infinity);
      let out;
      let err = null;
      try {
        out = mod.applyOp(step.op, state, fmt, photos, args);
      } catch (e) {
        err = e;
      }
      const where = `step ${i}: ${show(step.op)} ${show(step.args, 200)}`;
      if (show(state, Infinity) + show(fmt, Infinity) !== before) problems.push(`${where}\n  mutated its input state or format`);
      if (step.error) {
        if (!err) problems.push(`${where}\n  returned, want ${step.error.type} ${step.error.key}: ${step.error.message}`);
        else {
          const p = errorProblem(err, step.error);
          if (p) problems.push(`${where}\n  ${p}`);
        }
      } else if (err) {
        problems.push(`${where}\n  threw ${err && err.message}`);
      } else {
        const d = diff(norm(out, group.tuple), step.expect);
        if (d) problems.push(`${where}\n  ${d}`);
      }
      if (step.expect) {
        state = revive(step.expect[0], refs);
        fmt = revive(step.expect[1], refs);
      }
    });
    return problems.length ? problems.slice(0, 3).join('\n') : null;
  },

  /** frameState(tl, t) + clipRectAt(clip, t) against what video.Renderer.frame(t) draws. */
  frames(mod, c, refs, group) {
    if (typeof mod.frameState !== 'function' || typeof mod.clipRectAt !== 'function') {
      return 'the module does not export frameState(tl, t) and clipRectAt(clip, t)';
    }
    const tl = revive(c.args[0], refs);
    const problems = [];
    c.times.forEach((t, i) => {
      let layers;
      try {
        const fs = mod.frameState(tl, t);
        layers = ((fs && fs.layers) || []).map((l) => {
          const clip = l.item && l.item.kind === 'clip' ? l.item.clip : null;
          return {
            kind: l.item && l.item.kind, photo: clip ? clip.photo : null, rect: clip ? mod.clipRectAt(clip, t) : null,
            alpha: l.alpha, dx: l.dx ?? 0, scale: l.scale ?? 1,
          };
        });
      } catch (e) {
        problems.push(`t=${t}: threw ${e && e.message}`);
        return;
      }
      const d = diff(plain(layers), c.expect[i], group.tol || 0);
      if (d) problems.push(`t=${t}: ${d}`);
    });
    return problems.length ? `timeline of ${tl.clips.length} clips\n  ${problems.slice(0, 4).join('\n  ')}` : null;
  },
};

// ---------------------------------------------------------------- suites

function runGroup(mod, golden, group) {
  const special = group.call && SPECIAL[group.call];
  const fn = mod[group.fn];
  if (!special && typeof fn !== 'function') {
    return { missing: true };
  }
  const failures = [];
  for (const c of group.cases) {
    const problem = special ? special(mod, c, golden.refs, group) : runCase(fn, c, golden.refs, group);
    if (problem) failures.push(problem);
  }
  return { failures, total: group.cases.length };
}

const files = existsSync(GOLDEN) ? readdirSync(GOLDEN).filter((f) => f.endsWith('.json')).sort() : [];
if (!files.length) {
  test('parity goldens', { skip: 'no tests/golden/*.json: run python tools/gen_parity_cases.py' }, () => {});
}

for (const file of files) {
  const golden = JSON.parse(readFileSync(new URL(file, GOLDEN), 'utf8'));
  if (ONLY.length && !ONLY.includes(golden.suite)) continue;
  const modUrl = new URL(golden.module, MOBILE);
  const title = `parity ${golden.suite} (${golden.module})`;
  if (!existsSync(modUrl)) {
    test(title, { skip: `${golden.module} is not written yet` }, () => {});
    continue;
  }
  test(title, async (t) => {
    if (formatsLoadError && golden.suite === 'formats') throw formatsLoadError;
    const mod = await import(modUrl.href);
    for (const group of golden.groups) {
      const name = `${group.fn}${group.call ? ` (${group.call})` : ''}: ${group.cases.length} cases`;
      const res = runGroup(mod, golden, group);
      if (res.missing) {
        if (group.optional) {
          await t.test(name, { skip: `${golden.module} does not export ${group.fn} (optional)` }, () => {});
        } else {
          await t.test(name, () => assert.fail(`${golden.module} does not export ${group.fn}()`));
        }
        continue;
      }
      await t.test(name, () => {
        if (res.failures.length) {
          assert.fail(`${res.failures.length} of ${res.total} cases differ from Python (${group.note})\n`
            + res.failures.slice(0, MAX_REPORTED).join('\n---\n'));
        }
      });
    }
  });
}
