// New album wizard: #/new (name) -> #/new/format (format) -> the album's "Add photos" screen (step 3).
// The format comes from the desktop's own data (data/formats.json through core/formats.js): the ready-made models in
// the desktop's picker groups and order, or a standard size + page template, each with the desktop's capacities.
// The draft lives in this module, so a language switch or the back gesture between the steps keeps what was chosen.
// store/project.js is loaded when the album is made, so the helpers below can be tested without a browser.
import { t, getLang, nf } from '../i18n.js';
import {
  el, add, icon, appBar, bottomBar, button, setBusy, stepper, loadingBlock, stateBlock, errorText, toast, need,
  ensureFormats, formatDrawing, formatName, kindOf, followsPhoto, slotSizesText, dimsText, capacityText,
  sidesFor, capacityOf,
} from '../app.js';

export const NAME_MAX = 100;                     // project.NAME_MAX on the desktop
const DEFAULT_CAPACITIES = [50, 100, 200, 300, 500];
const DEFAULT_MAX_SIDES = 500;
const KINDS = ['pockets', 'photobook', 'screen'];
const KIND_ICON = { pockets: 'pockets', photobook: 'book', screen: 'tablet' };
// The desktop picker's choices for the standard sizes (web/app.js): which size groups a kind offers and in what
// order, the template and capacity it starts with.
const KIND_GROUPS = { pockets: ['print', 'square', 'paper'], photobook: ['square', 'paper', 'print'], screen: ['screen'] };
const KIND_TEMPLATE = { pockets: '1', photobook: '4-grid', screen: '1' };
const KIND_CAPACITY = { pockets: 200, photobook: 100, screen: 100 };

let draft = null;

function newDraft() {
  return {
    name: '',
    mode: 'preset',
    group: null, presetId: null, presetCap: null,
    kind: 'pockets', sizeId: null, orientation: null, template: null, capacity: null,
  };
}

/** The album name as the desktop stores it: control characters out, whitespace collapsed, at most NAME_MAX. */
export function cleanName(value) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim();
}

// ---------------------------------------------------------------- formats data

function pickKey(src, key) {
  if (key in src) return src[key];
  return src[key.toUpperCase()];
}

/**
 * The picker's view of data/formats.json. Keys follow the desktop's GET /api/formats (presets, preset_group_list,
 * preset_groups, capacities, standard_sizes, size_groups, templates), which are formats.py's constant names in lower
 * case; the upper-case names and a nested {formats: {...}} are read too. Groups keep the desktop order; a preset in
 * no known group goes to a last "other" group.
 */
export function catalog(json) {
  let src = json && typeof json === 'object' ? json : {};
  if (!Array.isArray(pickKey(src, 'presets')) && src.formats && typeof src.formats === 'object') src = src.formats;
  const arr = (k) => (Array.isArray(pickKey(src, k)) ? pickKey(src, k) : []);
  const presets = arr('presets').filter((p) => p && typeof p.id === 'string' && p.page && Array.isArray(p.slots) && p.slots.length);
  const groupOf = pickKey(src, 'preset_groups') && typeof pickKey(src, 'preset_groups') === 'object' ? pickKey(src, 'preset_groups') : {};
  const groups = [];
  for (const g of arr('preset_group_list')) {
    if (!g || typeof g.id !== 'string') continue;
    const items = presets.filter((p) => groupOf[p.id] === g.id);
    if (items.length) groups.push({ id: g.id, kind: g.kind || kindOf(items[0]), name: g.name || null, items });
  }
  const placed = new Set(groups.flatMap((g) => g.items.map((p) => p.id)));
  const rest = presets.filter((p) => !placed.has(p.id));
  if (rest.length) groups.push({ id: 'other', kind: '', name: null, items: rest });
  const caps = arr('capacities').filter((c) => Number.isInteger(c) && c > 0);
  const maxSides = Number(pickKey(src, 'max_sides') || (pickKey(src, 'limits') || {}).max_sides) || DEFAULT_MAX_SIDES;
  const templates = Array.isArray(pickKey(src, 'templates')) ? pickKey(src, 'templates')
    : Object.entries(pickKey(src, 'templates') || {}).map(([id, v]) => ({ id, ...v }));
  return {
    presets, groups,
    capacities: caps.length ? caps : DEFAULT_CAPACITIES.slice(),
    maxSides,
    sizes: arr('standard_sizes').filter((s) => s && typeof s.id === 'string'),
    sizeGroups: arr('size_groups'),
    templates: templates.filter((x) => x && typeof x.id === 'string'),
  };
}

/** The capacity chip a preset's own number of sides matches, or null. */
export function defaultCapacity(fmt, capacities) {
  for (const c of capacities) if (sidesFor(c, fmt.slots.length) === fmt.sides) return c;
  return null;
}

/** The capacities a format can take (the album may have at most maxSides sides). */
export function capacityChoices(nSlots, capacities, maxSides = DEFAULT_MAX_SIDES) {
  return capacities.filter((c) => sidesFor(c, nSlots) <= maxSides);
}

function localName(obj) {
  const n = obj && obj.name;
  if (!n) return (obj && obj.id) || '';
  return typeof n === 'string' ? n : n[getLang()] || n.en || n.ro || obj.id;
}

function groupTitle(g) {
  const key = 'presetgrp.' + g.id;
  const s = t(key);
  return s !== key ? s : localName(g);
}

function sizeDims(sz) { return [Number(sz.w) || 0, Number(sz.h) || 0]; }
function sizeUnit(sz) { return sz.unit === 'px' || sz.group === 'screen' ? 'px' : 'mm'; }
function isSquare(sz) { const [w, h] = sizeDims(sz); return !!w && Math.abs(w - h) < 0.5; }

/** Sizes a kind offers: the size's own "kinds", in the kind's group order. */
export function sizesForKind(sizes, kind) {
  const order = KIND_GROUPS[kind] || [];
  return sizes
    .filter((s) => (Array.isArray(s.kinds) ? s.kinds.includes(kind) : true) && order.includes(s.group))
    .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
}

function naturalOrientation(sz) {
  if (sz.orientation === 'portrait' || sz.orientation === 'landscape') return sz.orientation;
  const [w, h] = sizeDims(sz);
  return h > w ? 'portrait' : 'landscape';
}

/** Where the desktop picker starts: a slip-in print lies landscape (most photos are), everything else as stored. */
function defaultOrientation(sz, kind) {
  if (!sz) return null;
  if (isSquare(sz)) return null;
  if (kind === 'pockets' && sz.group === 'print') return 'landscape';
  return naturalOrientation(sz);
}

function preferredSize(sizes, kind) {
  const list = sizesForKind(sizes, kind);
  const pick = kind === 'pockets' ? list.find((s) => s.id === 'print-10x15')
    : kind === 'photobook' ? list.find((s) => s.id === 'paper-21x28') || list.find((s) => /a4/i.test(s.id))
      : list.find((s) => /ipad|tablet/i.test(s.id));
  return pick || list[0] || null;
}

function orientedDims(sz, orientation) {
  const [w, h] = sizeDims(sz);
  if (isSquare(sz)) return [w, h];
  const big = Math.max(w, h), small = Math.min(w, h);
  return orientation === 'portrait' ? [small, big] : [big, small];
}

/** A template's relative slots laid into a pw x ph page (for its small drawing only; the format is fromStandard's). */
function templateSlots(tpl, pw, ph, margin, gap) {
  const iw = Math.max(1, pw - 2 * margin), ih = Math.max(1, ph - 2 * margin);
  const src = tpl.slots;
  const rel = Array.isArray(src) ? src : (src && (pw >= ph ? src.landscape : src.portrait)) || [];
  const half = gap / 2;
  return rel.map((s) => {
    const x0 = s.x * iw, y0 = s.y * ih, x1 = (s.x + s.w) * iw, y1 = (s.y + s.h) * ih;
    const l = s.x > 0.001 ? half : 0, tp = s.y > 0.001 ? half : 0;
    const r = s.x + s.w < 0.999 ? half : 0, b = s.y + s.h < 0.999 ? half : 0;
    return { x: margin + x0 + l, y: margin + y0 + tp, w: Math.max(1, x1 - x0 - l - r), h: Math.max(1, y1 - y0 - tp - b) };
  });
}

function seedDraft(d, cat) {
  if (!d.group || !cat.groups.some((g) => g.id === d.group)) d.group = cat.groups.length ? cat.groups[0].id : null;
  if (!d.presetId || !cat.presets.some((p) => p.id === d.presetId)) {
    const g = cat.groups.find((x) => x.id === d.group);
    const first = g && g.items[0];
    d.presetId = first ? first.id : null;
    d.presetCap = first ? defaultCapacity(first, cat.capacities) : null;
  }
  if (!d.sizeId || !cat.sizes.some((s) => s.id === d.sizeId)) setKind(d, cat, d.kind);
}

function setKind(d, cat, kind) {
  d.kind = kind;
  const sz = preferredSize(cat.sizes, kind);
  d.sizeId = sz ? sz.id : null;
  d.orientation = defaultOrientation(sz, kind);
  d.template = cat.templates.some((x) => x.id === KIND_TEMPLATE[kind]) ? KIND_TEMPLATE[kind] : (cat.templates[0] || {}).id || null;
  d.capacity = KIND_CAPACITY[kind];
}

// ---------------------------------------------------------------- screen

export async function mount(root, ctx) {
  if (!draft) draft = newDraft();
  if (ctx.params.step === 'format') {
    if (!cleanName(draft.name)) { ctx.go('#/new', { replace: true }); return undefined; }
    return mountFormat(root, ctx);
  }
  return mountName(root, ctx);
}

function mountName(root, ctx) {
  const main = el('main', 'content wizard');
  const input = el('input', 'input');
  input.type = 'text';
  input.id = 'album-name';
  input.maxLength = NAME_MAX;
  input.autocomplete = 'off';
  input.enterKeyHint = 'next';
  input.setAttribute('autocapitalize', 'sentences');
  input.placeholder = t('wiz.name_ph');
  input.value = draft.name;
  const err = el('p', 'field-error');
  err.id = 'album-name-error';
  err.setAttribute('aria-live', 'polite');
  const label = el('label', 'field-label', t('wiz.name'));
  label.htmlFor = input.id;
  const field = add(el('div', 'field'), label, input, err);

  const next = () => {
    const name = cleanName(input.value);
    if (!name) {
      err.textContent = t('wiz.name_required');
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', err.id);
      input.focus();
      return;
    }
    draft.name = name;
    ctx.go('#/new/format');
  };
  input.addEventListener('input', () => {
    draft.name = input.value;
    if (err.textContent) { err.textContent = ''; input.removeAttribute('aria-invalid'); }
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); next(); } });

  add(main, stepper(1), el('h1', 'screen-title', t('wiz.s1_title')), el('p', 'screen-lead', t('wiz.s1_lead')), field);
  add(root,
    appBar({ title: t('wiz.title'), back: () => { draft = null; ctx.goBack('#/'); } }),
    main,
    bottomBar(button(t('common.continue'), { kind: 'primary', cls: 'wide', onClick: next })));
  if (!input.value) input.focus({ preventScroll: true });
  return undefined;
}

async function mountFormat(root, ctx) {
  const main = el('main', 'content wizard');
  const summary = el('p', 'bottombar-summary');
  summary.setAttribute('aria-live', 'polite');
  const create = button(t('wiz.create'), { kind: 'primary', iconName: 'check', cls: 'wide' });
  create.disabled = true;
  add(root, appBar({ title: t('wiz.title'), sub: draft.name, back: () => ctx.goBack('#/new') }), main, bottomBar(summary, create));
  add(main, stepper(2), el('h1', 'screen-title', t('wiz.s2_title')), el('p', 'screen-lead', t('wiz.s2_lead')));
  const picker = el('div', 'picker');
  main.append(picker);
  picker.append(loadingBlock());

  let F;
  try {
    F = await ensureFormats();
  } catch (err) {
    console.error('[albumist] formats not loaded', err);
    if (!ctx.alive()) return undefined;
    picker.textContent = '';
    picker.append(stateBlock({
      iconName: 'alert', tone: 'error', title: t('wiz.formats_error'), text: errorText(err),
      actions: [{ label: t('common.retry'), kind: 'primary', iconName: 'refresh', fn: ctx.retry }],
    }));
    return undefined;
  }
  if (!ctx.alive()) return undefined;
  const cat = catalog(F.data);
  const api = F.api;
  const d = draft;
  seedDraft(d, cat);

  const st = { fmt: null, error: '', seq: 0, creating: false };

  /** The format the current choice makes, through core/formats.js (never built here). */
  async function resolve() {
    const seq = ++st.seq;
    let fmt = null, error = '';
    try {
      if (d.mode === 'preset') {
        if (!d.presetId) throw new Error('no preset');
        const base = await need(api, 'preset', 'core/formats.js')(d.presetId);
        fmt = d.presetCap ? await need(api, 'withCapacity', 'core/formats.js')(base, d.presetCap) : base;
      } else {
        const sz = cat.sizes.find((s) => s.id === d.sizeId);
        if (!sz || !d.template) throw new Error('incomplete standard choice');
        fmt = await need(api, 'fromStandard', 'core/formats.js')({
          kind: d.kind, sizeId: d.sizeId, orientation: isSquare(sz) ? null : d.orientation, template: d.template,
          margin: null, gap: null, capacity: d.capacity || KIND_CAPACITY[d.kind], allowTwo: false, dpi: 300, bleed: 0,
        });
      }
    } catch (err) {
      // formats.py names the refused field first ("margin: ...", "gap: ...")
      const field = String((err && err.message) || '').split(':')[0].trim();
      error = field === 'margin' || field === 'gap' ? t('fmt.err_spacing') : t('fmt.err_format');
      console.warn('[albumist] format not made', err);
      fmt = null;
    }
    if (seq !== st.seq || !ctx.alive()) return;
    st.fmt = fmt;
    st.error = error;
    syncBottom();
    if (d.mode === 'standard') drawStandardPreview();
  }

  function syncBottom() {
    create.disabled = !st.fmt || st.creating;
    // the chosen model by name too: it may sit in a group that is not shown right now
    summary.textContent = '';
    if (st.fmt) {
      add(summary, el('span', 'bottombar-name', formatName(st.fmt)), el('span', '', capacityText(capacityOf(st.fmt), st.fmt.sides)));
    } else {
      summary.textContent = st.error || t('wiz.pick_format');
    }
    summary.classList.toggle('error', !st.fmt && !!st.error);
  }

  // Rebuilding a part of the picker keeps the focus on the same control (by its data-key).
  function rebuild(box, build) {
    const key = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    box.textContent = '';
    build(box);
    if (key) {
      const again = [...box.querySelectorAll('[data-key]')].find((x) => x.dataset.key === key);
      if (again) again.focus({ preventScroll: true });
    }
  }

  // ---- mode tabs
  const tabs = el('div', 'seg');
  tabs.setAttribute('role', 'group');
  const body = el('div', 'picker-body');
  function drawTabs() {
    rebuild(tabs, (box) => {
      for (const m of ['preset', 'standard']) {
        const b = button(t(m === 'preset' ? 'wiz.tab_preset' : 'wiz.tab_standard'), { kind: 'seg-btn' + (d.mode === m ? ' on' : '') });
        b.dataset.key = 'mode-' + m;
        b.setAttribute('aria-pressed', d.mode === m ? 'true' : 'false');
        b.addEventListener('click', () => { if (d.mode !== m) { d.mode = m; drawAll(); resolve(); } });
        box.append(b);
      }
    });
  }

  // ---- ready-made models
  function drawPresets(box) {
    const groupRow = el('div', 'chip-row');
    groupRow.setAttribute('role', 'group');
    groupRow.setAttribute('aria-label', t('wiz.groups'));
    for (const g of cat.groups) {
      const b = button(groupTitle(g), { kind: 'chip' + (d.group === g.id ? ' on' : '') });
      b.dataset.key = 'group-' + g.id;
      b.setAttribute('aria-pressed', d.group === g.id ? 'true' : 'false');
      b.addEventListener('click', () => {
        if (d.group === g.id) return;
        d.group = g.id;
        drawBody();
        centerGroupChip();
      });
      groupRow.append(b);
    }
    box.append(groupRow);
    const g = cat.groups.find((x) => x.id === d.group);
    if (!g) return;
    const hintKey = 'presetgrp_hint.' + g.id;
    const hint = t(hintKey);
    if (hint !== hintKey) box.append(el('p', 'group-hint', hint));
    const list = el('ul', 'fcards');
    for (const p of g.items) list.append(presetCard(p));
    box.append(list);
  }

  function presetCard(p) {
    const on = d.presetId === p.id;
    const li = el('li', 'fcard' + (on ? ' on' : ''));
    const pick = el('button', 'fcard-main');
    pick.type = 'button';
    pick.dataset.key = 'preset-' + p.id;
    pick.setAttribute('aria-pressed', on ? 'true' : 'false');
    const draw = el('span', 'fcard-draw');
    draw.append(formatDrawing(p, 92, 80));
    const text = el('span', 'fcard-text');
    add(text,
      el('span', 'fcard-name', formatName(p)),
      el('span', 'fcard-meta', followsPhoto(p) ? t('fmt.follow_photo') : t('fmt.per_page', { n: p.slots.length })),
      el('span', 'fcard-sizes', slotSizesText(p)));
    const check = el('span', 'fcard-check');
    check.append(icon('check', 16));
    add(pick, draw, text, check);
    pick.addEventListener('click', () => {
      if (d.presetId === p.id) return;
      d.presetId = p.id;
      d.presetCap = defaultCapacity(p, cat.capacities);
      drawBody();
      resolve();
    });
    li.append(pick);
    if (on) li.append(capacityRow(p.slots.length, d.presetCap, (c) => { d.presetCap = c; drawBody(); resolve(); }, 'pcap'));
    return li;
  }

  function capacityRow(nSlots, chosen, onPick, keyPrefix) {
    const box = el('div', 'capacity');
    const lbl = el('p', 'capacity-label', t('fmt.capacity'));
    lbl.id = keyPrefix + '-label';
    const chips = el('div', 'chips');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-labelledby', lbl.id);
    for (const c of capacityChoices(nSlots, cat.capacities, cat.maxSides)) {
      const b = button(nf(c), { kind: 'chip' + (chosen === c ? ' on' : '') });
      b.dataset.key = keyPrefix + '-' + c;
      b.setAttribute('aria-pressed', chosen === c ? 'true' : 'false');
      b.setAttribute('aria-label', capacityText(c, sidesFor(c, nSlots)));
      b.addEventListener('click', () => { if (chosen !== c) onPick(c); });
      chips.append(b);
    }
    return add(box, lbl, chips);
  }

  // ---- standard sizes
  const preview = el('div', 'std-preview');
  preview.setAttribute('aria-live', 'polite');

  function section(box, title, hint = '') {
    const s = el('section', 'pick-sec');
    add(s, el('h2', 'pick-sec-title', title), hint ? el('p', 'pick-sec-hint', hint) : null);
    box.append(s);
    return s;
  }

  function drawStandard(box) {
    const kinds = section(box, t('fmt.kind'));
    const kindList = el('div', 'kind-list');
    kindList.setAttribute('role', 'group');
    for (const k of KINDS) {
      const on = d.kind === k;
      const b = el('button', 'kind-btn' + (on ? ' on' : ''));
      b.type = 'button';
      b.dataset.key = 'kind-' + k;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      const txt = el('span', 'kind-text');
      add(txt, el('span', 'kind-name', t('fmt.kind_' + k)), el('span', 'kind-sub', t('fmt.kind_sub_' + k)));
      add(b, icon(KIND_ICON[k], 24), txt);
      b.addEventListener('click', () => { if (d.kind !== k) { setKind(d, cat, k); drawBody(); resolve(); } });
      kindList.append(b);
    }
    kinds.append(kindList);

    const sizes = sizesForKind(cat.sizes, d.kind);
    if (!sizes.length) { box.append(el('p', 'pick-sec-hint', t('fmt.no_sizes'))); return; }
    const sz = sizes.find((s) => s.id === d.sizeId) || sizes[0];
    const sizeSec = section(box, t('fmt.size'), t('fmt.size_hint_' + d.kind));
    const select = el('select', 'input select');
    select.id = 'std-size';
    select.dataset.key = 'size';
    select.setAttribute('aria-label', t('fmt.size'));
    for (const gid of KIND_GROUPS[d.kind]) {
      const list = sizes.filter((s) => s.group === gid);
      if (!list.length) continue;
      const og = el('optgroup');
      og.label = localName(cat.sizeGroups.find((x) => x.id === gid) || { id: gid });
      for (const s of list) {
        const o = el('option', '', sizeLabel(s));
        o.value = s.id;
        o.selected = s.id === sz.id;
        og.append(o);
      }
      select.append(og);
    }
    select.addEventListener('change', () => {
      const next = cat.sizes.find((s) => s.id === select.value);
      if (!next) return;
      d.sizeId = next.id;
      d.orientation = defaultOrientation(next, d.kind);
      drawBody();
      resolve();
    });
    sizeSec.append(add(el('div', 'select-wrap'), select));
    const note = sz.note && typeof sz.note === 'object' ? sz.note[getLang()] || sz.note.en || '' : '';
    if (note) sizeSec.append(el('p', 'pick-sec-hint', note));

    if (!isSquare(sz)) {
      const os = section(box, t('fmt.orientation'));
      const seg = el('div', 'seg');
      seg.setAttribute('role', 'group');
      for (const o of ['portrait', 'landscape']) {
        const b = button(t('fmt.or_' + o), { kind: 'seg-btn' + (d.orientation === o ? ' on' : '') });
        b.dataset.key = 'or-' + o;
        b.setAttribute('aria-pressed', d.orientation === o ? 'true' : 'false');
        b.prepend(el('span', 'orient-ico ' + o));
        b.addEventListener('click', () => { if (d.orientation !== o) { d.orientation = o; drawBody(); resolve(); } });
        seg.append(b);
      }
      os.append(seg);
    }

    const ts = section(box, d.kind === 'pockets' ? t('fmt.template_pockets') : t('fmt.template'));
    const grid = el('div', 'tpl-grid');
    grid.setAttribute('role', 'group');
    const [pw, ph] = orientedDims(sz, d.orientation);
    for (const tpl of cat.templates) {
      const on = d.template === tpl.id;
      const b = el('button', 'tpl-btn' + (on ? ' on' : ''));
      b.type = 'button';
      b.dataset.key = 'tpl-' + tpl.id;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.setAttribute('aria-label', localName(tpl));
      // the drawings need visible gutters even when the real format has none
      const base = Math.min(pw, ph);
      const f = { kind: d.kind, unit: sizeUnit(sz), page: { w: pw, h: ph }, slots: templateSlots(tpl, pw, ph, base * 0.04, base * 0.03) };
      b.append(formatDrawing(f, 54, 46, { mini: true }));
      b.addEventListener('click', () => { if (d.template !== tpl.id) { d.template = tpl.id; drawBody(); resolve(); } });
      grid.append(b);
    }
    ts.append(grid);
    const chosenTpl = cat.templates.find((x) => x.id === d.template);
    if (chosenTpl) ts.append(el('p', 'pick-sec-hint', localName(chosenTpl)));

    const nSlots = (chosenTpl && Number(chosenTpl.count)) || (st.fmt && st.fmt.slots.length) || 1;
    box.append(capacityRow(nSlots, d.capacity, (c) => { d.capacity = c; drawBody(); resolve(); }, 'scap'));
    box.append(preview);
    drawStandardPreview();
  }

  function sizeLabel(s) {
    const name = localName(s);
    const [w, h] = sizeDims(s);
    // a print size's name already says its size ("10×15 cm"); papers and screens get the numbers spelled out
    return /\d\s*[×x]\s*\d/.test(name) ? name : name + ' (' + dimsText(w, h, sizeUnit(s)) + ')';
  }

  function drawStandardPreview() {
    preview.textContent = '';
    if (d.mode !== 'standard') return;
    if (!st.fmt) {
      if (st.error) preview.append(el('p', 'field-error', st.error));
      return;
    }
    const draw = el('div', 'std-draw');
    draw.append(formatDrawing(st.fmt, 220, 170));
    const text = el('div', 'std-text');
    add(text, el('p', 'std-name', formatName(st.fmt)), el('p', 'std-sizes', slotSizesText(st.fmt)));
    add(preview, draw, text);
  }

  function drawBody() {
    // the group row is rebuilt too: keep where it was scrolled to
    const row = body.querySelector('.chip-row');
    const left = row ? row.scrollLeft : 0;
    rebuild(body, (box) => (d.mode === 'preset' ? drawPresets(box) : drawStandard(box)));
    const again = body.querySelector('.chip-row');
    if (again) again.scrollLeft = left;
  }

  /** Scroll the group row (only the row, never the page) so the chosen group sits in the middle. */
  function centerGroupChip() {
    const row = body.querySelector('.chip-row');
    const chosen = row && row.querySelector('.chip.on');
    if (!chosen) return;
    const offset = chosen.getBoundingClientRect().left - row.getBoundingClientRect().left;
    row.scrollLeft += offset - (row.clientWidth - chosen.offsetWidth) / 2;
  }
  function drawAll() { drawTabs(); drawBody(); }

  picker.textContent = '';
  add(picker, tabs, body);
  drawAll();
  centerGroupChip();
  syncBottom();
  resolve();

  create.addEventListener('click', async () => {
    if (!st.fmt || st.creating) return;
    st.creating = true;
    setBusy(create, true, t('wiz.creating'));
    syncBottom();
    try {
      const store = await import('../store/project.js');
      const made = await need(store, 'createProject', 'store/project.js')({ name: cleanName(d.name), format: st.fmt });
      const id = typeof made === 'string' ? made : made && made.id;
      if (!id) throw new Error('createProject() returned no id');
      draft = null;
      if (ctx.alive()) ctx.go('#/album/' + encodeURIComponent(id) + '/add', { replace: true });
    } catch (err) {
      console.error('[albumist] album not created', err);
      st.creating = false;
      if (!ctx.alive()) return;
      setBusy(create, false, t('wiz.create'));
      syncBottom();
      toast(t('wiz.create_error') + '. ' + errorText(err), 'error');
    }
  });
  return () => { st.seq += 1; };
}
