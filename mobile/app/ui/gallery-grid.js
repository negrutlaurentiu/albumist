// The photo grid of the Gallery screen: days with their photos, for lists of up to 50,000 photos. Every block (a day
// header or one row of tiles) has a computed place, so only the blocks near the screen are in the page and the grid
// costs the same with 100 photos as with 50,000. The maths (layoutBlocks, visibleRange) is pure; mountGrid draws it.
//
// Tap = choose one photo, long press = choose everything from the last tapped photo to this one, the small corner
// button = look at it. The grid never changes the selection itself: it reports, and the owner calls refresh().
import { t } from '../i18n.js';
import { el, add, icon, svgEl } from '../app.js';

export const GAP = 3;                  // between tiles, both ways
export const HEAD_H = 56;              // a day header: a 48 px check button and some air
export const SECTION_GAP = 14;         // extra space above every day but the first
const OVERSCAN = 600;                  // px drawn above and below the screen
const WIDE = 480;                      // from this width on, four columns
const IDLE_MS = 100;                   // scrolling has stopped
const SLOW = 1.2;                      // px per ms under which thumbnails load while the list still moves
const HOLD_MS = 420;                   // a long press
const HOLD_SLOP = 10;                  // px a finger may drift during it
const RETRY_MS = 300;                  // a thumbnail that failed (the phone was busy) is asked for once more

// ---------------------------------------------------------------- pure

export function columnsFor(width) { return width >= WIDE ? 4 : 3; }

/**
 * The place of every block: {kind: 'head' | 'row', s (section index), y, h, first, count}. `first`/`count` say which
 * of the section's photos a row holds. Blocks are in order of y and never overlap. A section without a title gets
 * no header; an empty section gets nothing.
 */
export function layoutBlocks(sections, width, { columns = columnsFor(width), gap = GAP, head = HEAD_H, sectionGap = SECTION_GAP } = {}) {
  const tile = Math.max(1, (width - gap * (columns - 1)) / columns);
  const blocks = [];
  let y = 0;
  sections.forEach((section, s) => {
    const n = section.ids.length;
    if (!n) return;
    if (blocks.length) y += sectionGap;
    if (section.title) {
      blocks.push({ kind: 'head', s, y, h: head, first: 0, count: 0 });
      y += head;
    }
    for (let first = 0; first < n; first += columns) {
      blocks.push({ kind: 'row', s, y, h: tile, first, count: Math.min(columns, n - first) });
      y += tile + gap;
    }
    y -= gap;
  });
  return { blocks, height: Math.max(0, y), columns, tile };
}

/** The blocks that touch the stretch [top, bottom): [first, last) indexes, found by halving. */
export function visibleRange(blocks, top, bottom) {
  const firstWhere = (test) => {
    let lo = 0, hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (test(blocks[mid])) hi = mid; else lo = mid + 1;
    }
    return lo;
  };
  const first = firstWhere((b) => b.y + b.h > top);
  return [first, Math.max(first, firstWhere((b) => b.y >= bottom))];
}

/** Every id from `a` to `b` in the order shown, both included, whichever comes first. */
export function idsBetween(order, a, b) {
  const i = order.indexOf(a), j = order.indexOf(b);
  if (i < 0 || j < 0) return [];
  return order.slice(Math.min(i, j), Math.max(i, j) + 1);
}

// ---------------------------------------------------------------- the round check, shared with the group list

/** A 48 px round button that is a checkbox with three states: none, some, all (see paintCheck). */
export function checkButton(onClick) {
  const b = el('button', 'gal-check');
  b.type = 'button';
  b.setAttribute('role', 'checkbox');
  const ring = el('span', 'gal-ring');
  const dash = svgEl('svg', { viewBox: '0 0 24 24', width: 18, height: 18, class: 'ico gal-dash', 'aria-hidden': 'true' });
  dash.append(svgEl('path', { d: 'M6.5 12h11' }));
  add(ring, icon('check', 18), dash);
  b.append(ring);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

const ARIA = { none: 'false', some: 'mixed', all: 'true' };

export function paintCheck(b, state, label, disabled = false) {
  b.setAttribute('aria-checked', ARIA[state] || 'false');
  if (label) b.setAttribute('aria-label', label);
  // aria-disabled, not disabled: a screen reader still reaches it and hears why
  if (disabled) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
}

// ---------------------------------------------------------------- the grid

/**
 * Draws `sections` [{key, title, ids}] into `host`, which must be the scroll container. The owner gives:
 *   photo(id), thumbUrl(photo), isSelected(id), isInAlbum(id),
 *   sectionState(section) -> {state: 'none'|'some'|'all', disabled, label}   the check of a day
 *   tileLabel(photo, position, total) -> text for screen readers
 *   onToggle(id), onToggleSection(section), onRange(ids), onPreview(id)
 *   footer (optional): an element shown under the photos
 *   at (optional): what place() gave for an earlier grid of these photos, to start where that one stood
 */
export function mountGrid(host, opts) {
  const { photo, thumbUrl, isSelected, isInAlbum, sectionState, tileLabel, onToggle, onToggleSection, onRange, onPreview, footer = null, at = null } = opts;
  let sections = opts.sections;
  let order = [];                      // every id, in the order shown
  let starts = [];                     // section index -> its first position in `order`
  let laid = { blocks: [], height: 0, columns: 3, tile: 1 };
  let width = 0;
  let anchor = null;                   // the last tapped photo, where a long press starts from
  let frame = 0, idle = 0, lastTop = 0, lastAt = 0, fast = false, dead = false;

  const canvas = el('div', 'gg');
  host.append(canvas);
  if (footer) host.append(footer);
  const wraps = new Map();             // section index -> {box, head, check, rows: Map<block index, element>}

  function index() {
    order = [];
    starts = sections.map((s) => {
      const at = order.length;
      for (const id of s.ids) order.push(id);
      return at;
    });
  }

  function measure() {
    width = canvas.clientWidth;
    laid = layoutBlocks(sections, width || 360);
    canvas.style.height = laid.height + 'px';
    canvas.style.setProperty('--gg-cols', String(laid.columns));
  }

  // where each section starts and ends, from its first and last block
  function extent(s) {
    const [a, b] = [laid.first[s], laid.last[s]];
    return { top: laid.blocks[a].y, bottom: laid.blocks[b].y + laid.blocks[b].h };
  }
  function indexBlocks() {
    laid.first = {};
    laid.last = {};
    laid.blocks.forEach((b, i) => { if (!(b.s in laid.first)) laid.first[b.s] = i; laid.last[b.s] = i; });
  }

  function clear() {
    for (const w of wraps.values()) { dropImages(w.box); w.box.remove(); }
    wraps.clear();
  }
  function dropImages(root) { for (const img of root.querySelectorAll('img[src]')) img.removeAttribute('src'); }

  function wrapFor(s) {
    let w = wraps.get(s);
    if (w) return w;
    const { top, bottom } = extent(s);
    const box = el('section', 'gg-section');
    box.style.top = top + 'px';                       // not a transform: "sticky" does not see those
    box.style.height = (bottom - top) + 'px';
    w = { box, top, check: null, rows: new Map() };
    if (sections[s].title) {
      // the header sticks to the top while its day scrolls by, so the day's check is always at hand
      const head = el('div', 'gg-head');
      w.check = checkButton(() => onToggleSection(sections[s]));
      add(head, el('h2', 'gg-title', sections[s].title), w.check);
      box.append(head);
      paintHead(s, w);
    }
    wraps.set(s, w);
    canvas.append(box);
    return w;
  }

  function paintHead(s, w) {
    if (!w.check) return;
    const st = sectionState(sections[s]);
    paintCheck(w.check, st.state, st.label, st.disabled);
  }

  function paintCell(cell) {
    const id = Number(cell.dataset.id);
    const inAlbum = isInAlbum(id);
    const on = !inAlbum && isSelected(id);
    cell.classList.toggle('on', on);
    cell.classList.toggle('in-album', inAlbum);
    const tile = cell.firstChild;
    tile.setAttribute('aria-checked', on ? 'true' : 'false');
    if (inAlbum) tile.setAttribute('aria-disabled', 'true'); else tile.removeAttribute('aria-disabled');
    // an import can end while the photos are on the screen: the badge comes with it
    const label = cell.dataset.label;
    tile.setAttribute('aria-label', inAlbum ? `${label}, ${t('gal.in_album')}` : label);
    const badge = tile.querySelector('.gg-badge');
    if (inAlbum && !badge) tile.append(el('span', 'gg-badge', t('gal.in_album')));
    else if (!inAlbum && badge) badge.remove();
  }

  function buildRow(b, w) {
    const row = el('div', 'gg-row');
    row.style.transform = `translateY(${b.y - w.top}px)`;
    row.style.height = b.h + 'px';
    const ids = sections[b.s].ids;
    for (let i = b.first; i < b.first + b.count; i += 1) {
      const id = ids[i];
      const p = photo(id);
      const cell = el('div', 'gg-cell');
      cell.dataset.id = String(id);
      const tile = el('button', 'gg-tile');
      tile.type = 'button';
      tile.setAttribute('role', 'checkbox');
      const label = tileLabel(p, starts[b.s] + i + 1, order.length);
      cell.dataset.label = label;
      const img = el('img', 'gg-img');
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.dataset.want = thumbUrl(p);
      const mark = el('span', 'gg-mark');
      mark.append(icon('check', 16));
      add(tile, img, mark);
      const zoom = el('button', 'gg-zoom');
      zoom.type = 'button';
      zoom.setAttribute('aria-label', t('gal.preview_of', { what: label }));
      zoom.append(zoomIcon());
      add(cell, tile, zoom);
      paintCell(cell);
      row.append(cell);
    }
    return row;
  }

  function paint() {
    frame = 0;
    if (dead) return;
    const top = host.scrollTop - canvas.offsetTop;
    const [a, b] = visibleRange(laid.blocks, top - OVERSCAN, top + host.clientHeight + OVERSCAN);
    const active = document.activeElement;
    const keep = new Set();
    for (let i = a; i < b; i += 1) keep.add(laid.blocks[i].s);
    for (const [s, w] of wraps) {
      for (const [i, row] of w.rows) {
        if (i >= a && i < b) continue;
        if (row.contains(active)) { keep.add(s); continue; }     // a screen reader's place must not vanish under it
        dropImages(row);
        row.remove();
        w.rows.delete(i);
      }
      if (!keep.has(s) && !w.box.contains(active)) { w.box.remove(); wraps.delete(s); }
    }
    for (let i = a; i < b; i += 1) {
      const block = laid.blocks[i];
      const w = wrapFor(block.s);
      if (block.kind === 'head' || w.rows.has(i)) continue;
      const row = buildRow(block, w);
      // rows stay in reading order in the page, for screen readers and the keyboard
      let after = null;
      for (const [j, other] of w.rows) if (j > i && (after === null || j < after.j)) after = { j, other };
      w.box.insertBefore(row, after ? after.other : null);
      w.rows.set(i, row);
    }
    if (!fast) loadImages();
  }

  function loadImages() {
    for (const w of wraps.values()) {
      for (const row of w.rows.values()) {
        for (const cell of row.children) {
          const img = cell.firstChild.firstChild;
          if (img.dataset.want) { img.src = img.dataset.want; delete img.dataset.want; }
        }
      }
    }
  }

  function schedule() { if (!frame) frame = requestAnimationFrame(paint); }

  function onScroll() {
    const now = performance.now();
    const top = host.scrollTop;
    if (now > lastAt) fast = Math.abs(top - lastTop) / (now - lastAt) > SLOW;
    lastTop = top;
    lastAt = now;
    clearHold();
    clearTimeout(idle);
    idle = setTimeout(() => { fast = false; schedule(); }, IDLE_MS);
    schedule();
  }

  // the photo at the top of the screen and how far it is from it, to come back to after a new layout
  function place() {
    const top = host.scrollTop - canvas.offsetTop;
    const [i] = visibleRange(laid.blocks, top, top + 1);
    const b = laid.blocks[i];
    if (!b || top <= 0) return null;
    return { id: sections[b.s].ids[b.first], head: b.kind === 'head', dy: top - b.y, top };
  }
  function returnTo(spot) {
    if (!spot) return;
    const i = laid.blocks.findIndex((b) => (spot.head ? b.kind === 'head' : b.kind === 'row')
      && sections[b.s].ids.slice(b.first, b.first + Math.max(1, b.count)).includes(spot.id));
    // a photo that left the list: about as far down as before
    host.scrollTop = canvas.offsetTop + (i >= 0 ? laid.blocks[i].y + spot.dy : spot.top);
  }

  function rebuild(spot) {
    clear();
    measure();
    indexBlocks();
    returnTo(spot);
    paint();
  }

  // ---- fingers
  let hold = null, held = false;
  function clearHold() { if (hold) { clearTimeout(hold.timer); hold = null; } }
  const cellOf = (e) => (e.target.closest ? e.target.closest('.gg-cell') : null);

  function onDown(e) {
    held = false;
    clearHold();
    const cell = cellOf(e);
    if (!cell || !e.target.closest('.gg-tile') || (e.button && e.button !== 0)) return;
    hold = {
      x: e.clientX, y: e.clientY,
      timer: setTimeout(() => {
        hold = null;
        held = true;                   // the click that follows the finger going up is not a tap
        choose(Number(cell.dataset.id), true);
      }, HOLD_MS),
    };
  }
  function onMove(e) {
    if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > HOLD_SLOP) clearHold();
  }
  function onClick(e) {
    const cell = cellOf(e);
    if (!cell) return;
    if (held) { held = false; e.preventDefault(); return; }
    const id = Number(cell.dataset.id);
    if (e.target.closest('.gg-zoom')) onPreview(id);
    else choose(id, e.shiftKey);
  }
  function choose(id, range) {
    const ids = range && anchor !== null && anchor !== id ? idsBetween(order, anchor, id) : [];
    anchor = id;
    if (ids.length) onRange(ids);
    else onToggle(id);
  }
  // a held finger must not open the browser's image menu
  function onMenu(e) { if (cellOf(e)) e.preventDefault(); }

  // "error" does not bubble, so it is caught on the way down
  function onError(e) {
    const img = e.target;
    if (img.tagName !== 'IMG' || !img.hasAttribute('src')) return;
    if (img.dataset.again) { img.removeAttribute('src'); return; }
    img.dataset.again = '1';
    const url = img.getAttribute('src');
    img.removeAttribute('src');
    setTimeout(() => { if (!dead && img.isConnected) img.src = url; }, RETRY_MS);
  }

  host.addEventListener('scroll', onScroll, { passive: true });
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', clearHold);
  canvas.addEventListener('pointercancel', clearHold);
  canvas.addEventListener('click', onClick);
  canvas.addEventListener('contextmenu', onMenu);
  canvas.addEventListener('error', onError, true);
  const watcher = new ResizeObserver(() => {
    if (canvas.clientWidth !== width) rebuild(place());       // rotation, split screen
    else schedule();                                          // the bar came or went: the screen got taller or shorter
  });
  watcher.observe(host);

  index();
  rebuild(at);

  return {
    update(next) {
      const spot = place();
      sections = next;
      index();
      if (anchor !== null && !order.includes(anchor)) anchor = null;
      rebuild(spot);
    },
    place,
    /** Bring the day `key` into the upper part of the screen and put the focus on its check. */
    reveal(key) {
      const s = sections.findIndex((x) => x.key === key);
      if (!(s in laid.first)) return;
      host.scrollTop = canvas.offsetTop + extent(s).top - host.clientHeight / 4;
      paint();
      const w = wraps.get(s);
      if (w && w.check) w.check.focus({ preventScroll: true });
    },
    refresh() {
      for (const [s, w] of wraps) {
        paintHead(s, w);
        for (const row of w.rows.values()) for (const cell of row.children) paintCell(cell);
      }
    },
    get order() { return order; },
    destroy() {
      dead = true;
      watcher.disconnect();
      clearHold();
      clearTimeout(idle);
      cancelAnimationFrame(frame);
      host.removeEventListener('scroll', onScroll);
      clear();
      canvas.remove();
      if (footer) footer.remove();
    },
  };
}

function zoomIcon() {
  const s = svgEl('svg', { viewBox: '0 0 24 24', width: 16, height: 16, class: 'ico', 'aria-hidden': 'true', focusable: 'false' });
  for (const d of ['M14 4h6v6', 'M20 4l-6.5 6.5', 'M10 20H4v-6', 'M4 20l6.5-6.5']) s.append(svgEl('path', { d }));
  return s;
}
