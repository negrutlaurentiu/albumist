// The albums stored on the phone, in the desktop project shape (SPEC §3.6), and every change made to them.
//
// A project record (IndexedDB "projects", store/db.js):
//   {id, name, format, pages, unplaced, excluded, photos: {id: Photo}, version, created, updated, lang_names}
// `photos` is the album's photo index (SPEC §3.1 with the phone's additions: src_w/src_h, kind, undecodable, added, and
// ref, where the original is on the phone: store/photos.js), in import order. Image bytes live in store/opfs.js under the
// same ids.
//
// Edits go through core/layout.js's applyOp, exactly like the desktop's api_op, inside one IndexedDB transaction that
// also records the undo snapshot (the desktop's project.mutate). Undo/redo keep at most HISTORY_DEPTH snapshots of
// SNAPSHOT_KEYS each; a restored snapshot is adapted to today's photo index (the desktop's _undo_fixer).

import { STORE, StoreError, keyRange, transact } from './db.js';
import { removeProject as removeProjectImages } from './opfs.js';

export { StoreError };

export const NAME_MAX = 100;
export const HISTORY_DEPTH = 50;
// The parts of an album undo/redo restore (the desktop's SNAPSHOT_KEYS without folders, slideshow and date fixes,
// which the phone does not have). The whole format is kept so a restored side count matches its pages.
export const SNAPSHOT_KEYS = Object.freeze(['pages', 'unplaced', 'excluded', 'format']);
export const PROJECT_ID_RE = /^[0-9a-f]{12}$/;
// Edits the store runs itself; every other op name goes to layout.applyOp (swap, place, place_by_date, unplace,
// exclude, include, compact, set_cell, insert_side, remove_side).
export const LOCAL_OPS = Object.freeze(['arrange']);

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

// ---------------------------------------------------------------- the layout port

let layoutModule = null;

/** Use another layout implementation (tests), or null to load core/layout.js again. */
export function useLayout(mod) {
  layoutModule = mod || null;
}

/**
 * core/layout.js, loaded once, with data/formats.json handed to core/formats.js (layout reads its constants there)
 * when no screen did it yet. Load it BEFORE a transaction starts: awaiting anything else inside one commits it.
 */
export async function getLayout() {
  if (layoutModule) return layoutModule;
  const [formats, layout] = await Promise.all([import('../core/formats.js'), import('../core/layout.js')]);
  let loaded = true;
  try {
    formats.data();
  } catch (err) { // "load(data/formats.json) has not run": this page opened on a screen that never needed formats
    loaded = false;
  }
  if (!loaded) {
    const res = await fetch(new URL('../data/formats.json', import.meta.url));
    if (!res.ok) throw new Error(`data/formats.json: HTTP ${res.status}`);
    formats.load(await res.json());
  }
  layoutModule = layout;
  return layoutModule;
}

/** A port result that Python returns as a tuple: an array, or an object with the tuple's names. */
function pair(out, a, b) {
  if (Array.isArray(out)) return [out[0], out[1]];
  if (out && typeof out === 'object') return [out[a], out[b]];
  throw new TypeError('layout returned neither a pair nor an object');
}

// ---------------------------------------------------------------- helpers (pure)

/** The album name as the desktop stores it: control characters out, whitespace collapsed, 1..NAME_MAX characters. */
export function cleanName(name) {
  if (typeof name !== 'string') throw new StoreError('bad_name', 'The album name must be text.');
  const cleaned = name.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) throw new StoreError('bad_name', 'The album name is empty.');
  return Array.from(cleaned).slice(0, NAME_MAX).join('').trim();
}

/** One empty page side per format side, one null per slot. */
export function emptyPages(fmt) {
  return Array.from({ length: Number(fmt.sides) }, () => ({ slots: fmt.slots.map(() => null) }));
}

/** The album's photo index as the Map the layout port takes (import order). */
export function photosMap(project) {
  const photos = project && project.photos && typeof project.photos === 'object' ? project.photos : {};
  return new Map(Object.entries(photos));
}

/** {pages, unplaced, excluded}: what layout.applyOp and layout.stats read. */
export function stateOf(project) {
  return {
    pages: project.pages || [],
    unplaced: project.unplaced || [],
    excluded: project.excluded || [],
  };
}

/** Every photo id on a page, in album order. */
export function placedIds(pages) {
  const out = [];
  for (const page of pages || []) {
    for (const cell of (page && page.slots) || []) {
      if (cell && Array.isArray(cell.photos)) out.push(...cell.photos);
    }
  }
  return out;
}

/** Ids on a page, unplaced or excluded. */
export function assignedIds(project) {
  return new Set([...placedIds(project.pages), ...(project.unplaced || []), ...(project.excluded || [])]);
}

/** Photos that belong in the album, date-sorted: not duplicates, not excluded (the desktop's eligible_ids). */
export function eligibleIds(layout, project, photos = photosMap(project)) {
  const excluded = new Set(project.excluded || []);
  const ids = [];
  for (const [id, p] of photos) if (!(p && p.dup_of) && !excluded.has(id)) ids.push(id);
  return layout.sortIds(photos, ids);
}

export function snapshot(project) {
  const out = {};
  for (const k of SNAPSHOT_KEYS) out[k] = project[k] === undefined ? null : structuredClone(project[k]);
  return out;
}

function sameSnapshot(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * A restored snapshot adapted to today's photo index (the desktop's _undo_fixer): ids the index no longer has are
 * dropped, and photos imported after the snapshot was taken go to unplaced, so none is left where no edit reaches it.
 */
export function fixSnapshot(layout, snap, photos) {
  const out = structuredClone(snap);
  const pages = [];
  for (const page of out.pages || []) {
    const slots = (page.slots || []).map((cell) => {
      if (!cell) return cell;
      const kept = (cell.photos || []).filter((i) => photos.has(i));
      return kept.length ? { ...cell, photos: kept } : null;
    });
    pages.push({ ...page, slots });
  }
  out.pages = pages;
  for (const key of ['unplaced', 'excluded']) out[key] = (out[key] || []).filter((i) => photos.has(i));
  const assigned = new Set([...placedIds(out.pages), ...out.unplaced, ...out.excluded]);
  const orphans = [];
  for (const [id, p] of photos) if (!(p && p.dup_of) && !assigned.has(id)) orphans.push(id);
  if (orphans.length) out.unplaced = layout.sortIds(photos, [...out.unplaced, ...orphans]);
  return out;
}

function newProjectId() {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function idOf(target) {
  const id = target && typeof target === 'object' ? target.id : target;
  if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) throw new StoreError('project_not_found', 'No such album.');
  return id;
}

function checkFormat(fmt) {
  const sides = fmt && fmt.sides;
  if (!fmt || typeof fmt !== 'object' || !Array.isArray(fmt.slots) || !fmt.slots.length
      || !Number.isInteger(sides) || sides < 1) {
    throw new StoreError('bad_format', 'The album format has no slots or no sides.');
  }
}

const now = () => new Date().toISOString();

function bump(project) {
  project.version = (Number(project.version) || 0) + 1;
  project.updated = now();
}

// ---------------------------------------------------------------- history records

const histRange = (pid, kind) => keyRange([pid, kind, 0], [pid, kind, Infinity]);

async function pushHistory(t, pid, kind, snap) {
  const keys = await t.getAllKeys(STORE.history, histRange(pid, kind));
  const seq = keys.length ? Number(keys[keys.length - 1][2]) + 1 : 1;
  await t.put(STORE.history, snap, [pid, kind, seq]);
  const excess = keys.length + 1 - HISTORY_DEPTH;
  for (let i = 0; i < excess; i++) await t.del(STORE.history, keys[i]);
}

function clearHistory(t, pid, kind) {
  return t.del(STORE.history, histRange(pid, kind));
}

// ---------------------------------------------------------------- imports in progress (this page)

const importing = new Set();

/** ingest marks the album it is filling, so loadProject does not place half-imported photos under its feet. */
export function setImporting(pid, on) {
  if (on) importing.add(pid);
  else importing.delete(pid);
}

export function isImporting(pid) {
  return importing.has(pid);
}

// ---------------------------------------------------------------- albums

/** A new, empty album. `format` comes from core/formats.js (already validated there). */
export async function createProject({ name, format, lang = 'ro' } = {}) {
  const clean = cleanName(name);
  checkFormat(format);
  const stamp = now();
  return transact([STORE.projects], 'readwrite', async (t) => {
    let id = null;
    for (let i = 0; i < 10 && !id; i++) {
      const candidate = newProjectId();
      if ((await t.get(STORE.projects, candidate)) === undefined) id = candidate;
    }
    if (!id) throw new StoreError('no_id', 'Could not allocate an album id.');
    const project = {
      id,
      name: clean,
      format: structuredClone(format),
      pages: emptyPages(format),
      unplaced: [],
      excluded: [],
      photos: {},
      version: 1,
      created: stamp,
      updated: stamp,
      lang_names: lang === 'en' ? 'en' : 'ro',
    };
    await t.put(STORE.projects, project);
    return project;
  });
}

/**
 * The album, or null when there is none with this id. Photos left unplaced by an import that was cut short (the
 * page was closed mid-import) are placed now, as the import would have done.
 */
export async function loadProject(id) {
  if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) return null;
  const project = await transact([STORE.projects], 'readonly', (t) => t.get(STORE.projects, id));
  if (!project) return null;
  if (!importing.has(id) && hasOrphans(project)) {
    try {
      return (await settleImport(id)).project;
    } catch (err) {
      console.error('[albumist] photos of an interrupted import could not be placed', id, err);
    }
  }
  return project;
}

function hasOrphans(project) {
  const assigned = assignedIds(project);
  for (const [id, p] of Object.entries(project.photos || {})) if (!(p && p.dup_of) && !assigned.has(id)) return true;
  return false;
}

/** Every album, the most recently changed first. */
export async function listProjects() {
  const all = await transact([STORE.projects], 'readonly', (t) => t.getAll(STORE.projects));
  return all.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
}

/** Delete an album: its record, its undo history and its stored images. The phone's gallery is never touched. */
export async function deleteProject(target) {
  const id = idOf(target);
  await transact([STORE.projects, STORE.history], 'readwrite', async (t) => {
    if ((await t.get(STORE.projects, id)) === undefined) throw new StoreError('project_not_found', 'No such album.');
    await t.del(STORE.projects, id);
    await t.del(STORE.history, keyRange([id], [id, []]));
  });
  try {
    await removeProjectImages(id);
  } catch (err) {
    // the album is gone for the user; its leftover images only take room until the browser or a reinstall clears it
    console.error('[albumist] images of a deleted album could not be removed', id, err);
  }
}

/**
 * Load, check, change and save one album in one transaction, recording an undo step when `history` and the album's
 * SNAPSHOT_KEYS changed. `change(work)` runs synchronously on a copy; if it throws nothing is written.
 */
async function writeStep(pid, change, { history = true, expectVersion = null } = {}) {
  return transact([STORE.projects, STORE.history], 'readwrite', async (t) => {
    const current = await t.get(STORE.projects, pid);
    if (!current) throw new StoreError('project_not_found', 'No such album.');
    if (expectVersion !== null && expectVersion !== undefined && current.version !== expectVersion) {
      throw new StoreError('stale_version', 'The album changed since it was loaded.');
    }
    const before = snapshot(current);
    const work = structuredClone(current);
    const result = change(work);
    if (result === false) return current; // nothing to change
    if (history && !sameSnapshot(snapshot(work), before)) {
      await pushHistory(t, pid, 'u', before);
      await clearHistory(t, pid, 'r');
    }
    bump(work);
    await t.put(STORE.projects, work);
    return work;
  });
}

/**
 * One edit, undoable: `mutate(project or id, "swap", {a, b})` or `mutate(project or id, {op: "swap", args: {a, b}})`.
 * Op names and arguments are the desktop's (SPEC §3.5, the /op API), plus "arrange" (re-run auto-arrange on every
 * photo that belongs in the album). Resolves with the saved album; an invalid edit rejects with layout's OpError
 * (its `key` says why) and changes nothing. `opts.expectVersion` refuses the edit if the album changed meanwhile.
 */
export async function mutate(target, op, args, opts = {}) {
  let name = op;
  let a = args;
  if (op && typeof op === 'object') {
    name = op.op;
    a = op.args !== undefined ? op.args : Object.fromEntries(Object.entries(op).filter(([k]) => k !== 'op'));
    opts = args && typeof args === 'object' ? args : opts;
  }
  const pid = idOf(target);
  const layout = await getLayout();
  return writeStep(pid, (p) => applyEdit(layout, p, name, a === undefined || a === null ? {} : a), {
    history: true, expectVersion: opts.expectVersion,
  });
}

function applyEdit(layout, p, name, args) {
  const photos = photosMap(p);
  if (name === 'arrange') {
    [p.pages, p.unplaced] = pair(layout.autoArrange(photos, p.format, eligibleIds(layout, p, photos)), 'pages', 'unplaced');
    return true;
  }
  const [state, fmt] = pair(layout.applyOp(name, stateOf(p), p.format, photos, args), 'state', 'fmt');
  p.pages = state.pages;
  p.unplaced = state.unplaced;
  p.excluded = state.excluded !== undefined ? state.excluded : p.excluded;
  p.format = fmt;
  return true;
}

async function step(target, take, give, what) {
  const pid = idOf(target);
  const layout = await getLayout();
  return transact([STORE.projects, STORE.history], 'readwrite', async (t) => {
    const current = await t.get(STORE.projects, pid);
    if (!current) throw new StoreError('project_not_found', 'No such album.');
    const keys = await t.getAllKeys(STORE.history, histRange(pid, take));
    if (!keys.length) throw new StoreError(`nothing_to_${what}`, `Nothing to ${what}.`);
    const last = keys[keys.length - 1];
    const snap = fixSnapshot(layout, await t.get(STORE.history, last), photosMap(current));
    await pushHistory(t, pid, give, snapshot(current));
    for (const k of SNAPSHOT_KEYS) if (snap[k] !== null && snap[k] !== undefined) current[k] = snap[k];
    bump(current);
    await t.put(STORE.projects, current);
    await t.del(STORE.history, last);
    return current;
  });
}

/** Undo the last edit; rejects with StoreError("nothing_to_undo") when there is none. */
export function undo(target) {
  return step(target, 'u', 'r', 'undo');
}

/** Redo the last undone edit; rejects with StoreError("nothing_to_redo") when there is none. */
export function redo(target) {
  return step(target, 'r', 'u', 'redo');
}

/** How many undo and redo steps an album has: {undo, redo}. */
export async function historyCounts(target) {
  const pid = idOf(target);
  return transact([STORE.history], 'readonly', async (t) => ({
    undo: (await t.getAllKeys(STORE.history, histRange(pid, 'u'))).length,
    redo: (await t.getAllKeys(STORE.history, histRange(pid, 'r'))).length,
  }));
}

// ---------------------------------------------------------------- imports (import/ingest.js)

/**
 * Add (or replace) photo index entries, not yet placed, then let `prepare(photos, assigned)` run on the whole index
 * in the same transaction (ingest marks duplicates there). No undo step: the photos are placed by `settleImport`.
 */
export async function addPhotos(target, entries, prepare = null) {
  const pid = idOf(target);
  return writeStep(pid, (p) => {
    if (!p.photos || typeof p.photos !== 'object') p.photos = {};
    for (const e of entries) p.photos[e.id] = e;
    if (prepare) prepare(p.photos, assignedIds(p));
    return true;
  }, { history: false });
}

/**
 * Where the originals of some photos are now, {photo id: ref} (store/photos.js). Not an edit: no undo step, and the
 * version stays, so an editor that has the album open goes on.
 */
export async function saveRefs(target, refs) {
  const pid = idOf(target);
  await transact([STORE.projects], 'readwrite', async (t) => {
    const project = await t.get(STORE.projects, pid);
    if (!project) return;
    for (const [id, ref] of Object.entries(refs)) if (project.photos[id]) project.photos[id].ref = ref;
    await t.put(STORE.projects, project);
  });
}

/**
 * Place the album's photos that are in no list yet, like the desktop's _merge_scan: a fresh album is auto-arranged
 * (no undo step, as on the desktop), otherwise the new photos join unplaced and are placed by date (one undo step).
 * Resolves with {project, placed: number of photos placed or listed, arranged}.
 */
export async function settleImport(target) {
  const pid = idOf(target);
  const layout = await getLayout();
  let info = { placed: 0, arranged: false };
  const run = async (history, fn) => writeStep(pid, fn, { history });
  // which branch applies is decided inside the transaction; the undo step only for the second
  let project = await run(false, (p) => {
    if (assignedIds(p).size) return false;
    const photos = photosMap(p);
    const ids = eligibleIds(layout, p, photos);
    if (!ids.length) return false;
    [p.pages, p.unplaced] = pair(layout.autoArrange(photos, p.format, ids), 'pages', 'unplaced');
    info = { placed: ids.length, arranged: true };
    return true;
  });
  if (!info.arranged) {
    project = await run(true, (p) => {
      const assigned = assignedIds(p);
      if (!assigned.size) return false; // nothing eligible at all
      const photos = photosMap(p);
      const fresh = eligibleIds(layout, p, photos).filter((i) => !assigned.has(i));
      if (!fresh.length) return false;
      const state = stateOf(p);
      state.unplaced = layout.sortIds(photos, [...state.unplaced, ...fresh]);
      const [st, fmt] = pair(layout.applyOp('place_by_date', state, p.format, photos, { photos: fresh }), 'state', 'fmt');
      p.pages = st.pages;
      p.unplaced = st.unplaced;
      p.excluded = st.excluded !== undefined ? st.excluded : p.excluded;
      p.format = fmt;
      info = { placed: fresh.length, arranged: false };
      return true;
    });
  }
  return { project, ...info };
}
