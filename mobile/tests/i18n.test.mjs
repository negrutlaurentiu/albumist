// Unit tests for mobile/app/i18n.js and for the strings the shell's screens use. Run: node --test mobile/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { STRINGS, LANGS, t, setLang, getLang, pluralForm, nf, relTime, registerStrings, hasKey } from '../app/i18n.js';
import '../app/ui/gallery-strings.js';       // registers gal.*, which the Add photos screen uses too

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');

function placeholders(v) {
  const forms = typeof v === 'string' ? [v] : Object.values(v);
  return [...new Set(forms.flatMap((s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();
}

function quiet(fn) {
  const warn = console.warn;
  const seen = [];
  console.warn = (...a) => seen.push(a.join(' '));
  try { return { value: fn(), seen }; } finally { console.warn = warn; }
}

test('Romanian and English define the same keys, forms and placeholders', () => {
  const ro = Object.keys(STRINGS.ro).sort();
  const en = Object.keys(STRINGS.en).sort();
  assert.deepEqual(en, ro);
  for (const k of ro) {
    const a = STRINGS.ro[k], b = STRINGS.en[k];
    assert.equal(typeof a, typeof b, k);
    if (typeof a === 'object') {
      assert.ok(a.one && a.other, `${k}: ro needs one/other`);
      assert.ok(b.one && b.other, `${k}: en needs one/other`);
      assert.equal(!!a.zero, !!b.zero, `${k}: zero form in one language only`);
    }
    assert.deepEqual(placeholders(b), placeholders(a), `${k}: placeholders differ`);
  }
});

test('plural forms follow the desktop rules', () => {
  const cases = [
    ['ro', 0, 'few'], ['ro', 1, 'one'], ['ro', 2, 'few'], ['ro', 19, 'few'], ['ro', 20, 'other'],
    ['ro', 100, 'other'], ['ro', 101, 'few'], ['ro', 119, 'few'], ['ro', 120, 'other'], ['ro', 1000, 'other'],
    ['en', 0, 'other'], ['en', 1, 'one'], ['en', 2, 'other'], ['en', 101, 'other'],
  ];
  for (const [l, n, want] of cases) assert.equal(pluralForm(n, l), want, `${l} ${n}`);
});

test('t() picks the plural form, fills placeholders and formats numbers per language', () => {
  const cases = [
    ['ro', 'fmt.photos', { n: 1 }, 'o poză'],
    ['ro', 'fmt.photos', { n: 3 }, '3 poze'],
    ['ro', 'fmt.photos', { n: 20 }, '20 de poze'],
    ['ro', 'fmt.photos', { n: 104 }, '104 poze'],
    ['ro', 'fmt.photos', { n: 12500 }, '12.500 de poze'],
    ['en', 'fmt.photos', { n: 1 }, '1 photo'],
    ['en', 'fmt.photos', { n: 12500 }, '12,500 photos'],
    ['ro', 'add.done_title', { n: 0 }, 'Nicio poză nouă'],
    ['en', 'add.done_title', { n: 0 }, 'No new photos'],
    ['ro', 'add.progress', { done: 7, total: 120 }, '7 din 120'],
    ['ro', 'home.deleted', { name: 'Vara' }, 'Am șters albumul „Vara”.'],
    ['en', 'home.updated', {}, 'edited {when}'],
  ];
  try {
    for (const [l, key, params, want] of cases) {
      setLang(l);
      assert.equal(t(key, params), want, `${l} ${key}`);
    }
  } finally { setLang('ro'); }
});

test('t() falls back to Romanian, then to the key; setLang refuses unknown languages', () => {
  setLang('de');
  assert.equal(getLang(), 'ro');
  const { value, seen } = quiet(() => t('no.such.key'));
  assert.equal(value, 'no.such.key');
  assert.equal(seen.length, 1);
  assert.equal(hasKey('add.title'), true);
  assert.equal(hasKey('no.such.key'), false);
});

test('registerStrings adds new keys only, and refuses anything that is not text', () => {
  const { seen } = quiet(() => registerStrings({
    ro: { 'test.new': 'nou', 'add.title': 'altceva', 'test.bad': 42, 'test.plural': { one: 'o', other: '{n}' } },
    en: { 'test.new': 'new' },
    fr: { 'test.fr': 'nouveau' },
  }));
  assert.equal(STRINGS.ro['test.new'], 'nou');
  assert.equal(STRINGS.en['test.new'], 'new');
  assert.equal(STRINGS.ro['add.title'], 'Adaugă poze');
  assert.equal('test.bad' in STRINGS.ro, false);
  assert.deepEqual(STRINGS.ro['test.plural'], { one: 'o', other: '{n}' });
  assert.equal('fr' in STRINGS, false);
  assert.equal(seen.length, 1);
  for (const l of LANGS) for (const k of ['test.new', 'test.plural']) delete STRINGS[l][k];
});

test('nf and relTime use the language', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  try {
    setLang('ro');
    assert.equal(nf(1250), '1.250');
    assert.match(relTime(now - 3 * 86400e3, now), /3 zile/);
    assert.equal(relTime('not a date', now), '');
    setLang('en');
    assert.equal(nf(1250), '1,250');
    assert.equal(relTime(new Date(now - 3 * 86400e3).toISOString(), now), '3 days ago');
  } finally { setLang('ro'); }
});

// Every literal t('...') key in the shell's sources exists, and so do the keys built from a known set of values.
test('every string key the shell uses is defined', () => {
  const files = ['app.js', 'ui/home.js', 'ui/new-album.js', 'ui/add-photos.js'];
  const used = new Set();
  for (const f of files) {
    const src = readFileSync(join(APP, f), 'utf8');
    // a key followed by "+" is the start of a built key; those are listed below
    for (const m of src.matchAll(/\bt\(\s*'([a-z_]+\.[a-z0-9_.-]+)'(?!\s*\+)/g)) used.add(m[1]);
  }
  const kinds = ['pockets', 'photobook', 'screen'];
  for (const k of kinds) for (const p of ['fmt.kind_', 'fmt.kind_sub_', 'fmt.size_hint_']) used.add(p + k);
  for (const o of ['portrait', 'landscape']) used.add('fmt.or_' + o);
  for (const i of [1, 2, 3]) used.add('wiz.step' + i);
  for (const g of ['slip-in', 'glue-in', 'prints', 'photobook', 'screen']) { used.add('presetgrp.' + g); used.add('presetgrp_hint.' + g); }
  assert.ok(used.size > 60, 'the scan found the keys');
  const missing = [...used].filter((k) => !(k in STRINGS.ro) || !(k in STRINGS.en));
  assert.deepEqual(missing, []);
});
