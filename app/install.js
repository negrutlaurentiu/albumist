// Albumist Mobile: putting the app on the phone's home screen, and picking up a new version.
//
// It fills home's #install-slot (ui/home.js) each time the home screen is drawn (app.js fires 'albumist:screen'):
// - Android browsers that offer installing (beforeinstallprompt): an "Install" card that opens the browser's prompt.
// - iPhone / iPad (no install prompt on iOS): a card that opens the Add to Home Screen guide. On iOS this matters
//   more than anywhere: Safari may clear a site's storage after a week without a visit, a Home Screen app keeps it.
// - Nothing when the app already runs installed, inside the Android app, or on a computer.
// - After a new version was downloaded in the background (sw.js): an "Update" card. Updating reloads the page.
// "Not now" hides the install card for DISMISS_DAYS on this device (localStorage; a per-device convenience only).
import { el, add, button, icon, svgEl, openSheet, toast } from './app.js';
import { t, registerStrings } from './i18n.js';

const DISMISS_KEY = 'albumist.install.dismissed';
const DISMISS_DAYS = 14;
const DAY_MS = 86400000;
const UPDATE_CHECK_MS = 3600000;   // look for a new version at most hourly when the app comes back to the screen

registerStrings({
  ro: {
    'install.title': 'Instalează Albumist',
    'install.text': 'Pornește de pe ecran ca orice aplicație, merge și fără internet și îi poți trimite poze din Galerie.',
    'install.button': 'Instalează',
    'install.later': 'Nu acum',
    'install.done': 'Albumist e instalat. Îl găsești pe ecranul de pornire.',
    'install.ios_title': 'Pune Albumist pe ecranul principal',
    'install.ios_text': 'Așa pornește ca o aplicație, merge fără internet, iar albumele rămân păstrate pe {device}.',
    'install.ios_button': 'Arată-mi cum',
    'install.guide_title': 'Adaugă Albumist pe ecranul principal',
    'install.guide_lead': 'În Safari, iOS poate șterge albumele după o săptămână în care nu deschizi Albumist. De pe ecranul principal, ele rămân păstrate.',
    'install.guide_step1': 'Apasă {label} (pătratul cu săgeata în sus): pe iPhone e în bara de jos, pe iPad sus, în dreapta. Pe iOS 26, dacă nu îl vezi, apasă întâi butonul cu trei puncte.',
    'install.guide_step1_label': 'Partajează',
    'install.guide_step2': 'Derulează lista și alege {label}. Dacă vezi „Deschide ca aplicație web”, las-o pornită.',
    'install.guide_step2_label': 'Adaugă pe ecranul principal',
    'install.guide_step3': 'Apasă {label}, sus în dreapta, apoi deschide Albumist de pe ecranul principal (prima dată cu internetul pornit, ca să se poată salva pentru folosirea fără internet).',
    'install.guide_step3_label': 'Adaugă',
    'install.guide_tip': 'Dacă ai deschis linkul din altă aplicație (Instagram, Facebook), deschide-l întâi în Safari.',
    'install.guide_ok': 'Am înțeles',
    'install.update_title': 'O versiune nouă e gata',
    'install.update_text': 'Actualizează acum sau las-o pentru data viitoare când pornești Albumist.',
    'install.update_button': 'Actualizează',
  },
  en: {
    'install.title': 'Install Albumist',
    'install.text': 'It starts from your Home screen like any app, works offline, and you can send it photos from your Gallery.',
    'install.button': 'Install',
    'install.later': 'Not now',
    'install.done': 'Albumist is installed. You will find it on your Home screen.',
    'install.ios_title': 'Put Albumist on your Home Screen',
    'install.ios_text': 'It then starts like an app, works offline, and your albums stay on your {device}.',
    'install.ios_button': 'Show me how',
    'install.guide_title': 'Add Albumist to your Home Screen',
    'install.guide_lead': 'In Safari, iOS may clear your albums after a week in which you do not open Albumist. From the Home Screen, they stay.',
    'install.guide_step1': 'Tap {label} (the square with an arrow pointing up): on iPhone it is in the bottom bar, on iPad at the top right. On iOS 26, if you do not see it, tap the three-dot button first.',
    'install.guide_step1_label': 'Share',
    'install.guide_step2': 'Scroll the list and choose {label}. If you see “Open as Web App”, leave it on.',
    'install.guide_step2_label': 'Add to Home Screen',
    'install.guide_step3': 'Tap {label} at the top right, then open Albumist from your Home Screen (the first time while online, so it can save itself for offline use).',
    'install.guide_step3_label': 'Add',
    'install.guide_tip': 'If you opened the link from another app (Instagram, Facebook), open it in Safari first.',
    'install.guide_ok': 'Got it',
    'install.update_title': 'A new version is ready',
    'install.update_text': 'Update now, or leave it for the next time you start Albumist.',
    'install.update_button': 'Update',
  },
});

// ---------------------------------------------------------------- pure decisions (unit-tested)

/** 'ios' (iPhone, iPad, iPadOS that reports a Mac), 'android' or 'other'. */
export function platformOf({ ua = '', platform = '', maxTouchPoints = 0 } = {}) {
  if (/iPhone|iPod|iPad/.test(ua)) return 'ios';
  if (platform === 'MacIntel' && maxTouchPoints > 1) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'other';
}

/** 'iPad' or 'iPhone', for the iOS card's text. */
export function iosDevice({ ua = '', platform = '', maxTouchPoints = 0 } = {}) {
  return /iPad/.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1) ? 'iPad' : 'iPhone';
}

/**
 * Which install card to show: 'prompt' (Android, the browser can install), 'guide' (iOS, Add to Home Screen) or
 * null. Never on a computer (the desktop app is the one to install there), when the app runs installed or inside
 * the Android app, nor while "Not now" holds.
 */
export function installOffer({ platform, standalone, androidApp, canPrompt, dismissedUntil = 0, now = Date.now() }) {
  if (standalone || androidApp || now < dismissedUntil) return null;
  if (platform === 'android') return canPrompt ? 'prompt' : null;
  if (platform === 'ios') return 'guide';
  return null;
}

/** Until when "Not now" hides the card. */
export function dismissUntil(now = Date.now()) {
  return now + DISMISS_DAYS * DAY_MS;
}

/** A translated sentence split around its {label} placeholder: [{text}, {label: true}, {text}, ...]. */
export function labelParts(text) {
  const out = [];
  String(text).split('{label}').forEach((p, i) => {
    if (i > 0) out.push({ label: true });
    if (p) out.push({ text: p });
  });
  return out;
}

/** The sentence as DOM nodes with the label in bold (no HTML parsing). */
function withLabel(text, label) {
  return labelParts(text).map((p) => (p.label ? el('b', '', label) : document.createTextNode(p.text)));
}

// ---------------------------------------------------------------- device state

const state = { prompt: null, waiting: null, refreshing: false, reloaded: false, hiddenThisRun: false };

function deviceInfo() {
  return {
    ua: navigator.userAgent || '',
    platform: navigator.platform || '',
    maxTouchPoints: navigator.maxTouchPoints || 0,
  };
}

function isStandalone() {
  if (navigator.standalone === true) return true;   // iOS Home Screen app
  try {
    return ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']
      .some((m) => window.matchMedia(`(display-mode: ${m})`).matches);
  } catch (err) {
    console.warn('[albumist] display mode unknown', err);
    return false;
  }
}

function inAndroidApp() {
  return !!window.AlbumistAndroid || location.hostname === 'appassets.androidplatform.net';
}

function dismissedUntil() {
  try {
    return Number(localStorage.getItem(DISMISS_KEY)) || 0;
  } catch (err) {
    console.warn('[albumist] install card setting unreadable', err);
    return 0;
  }
}

function dismiss() {
  try {
    localStorage.setItem(DISMISS_KEY, String(dismissUntil()));
  } catch (err) {
    console.warn('[albumist] install card setting not saved; hidden until the next start', err);
    state.hiddenThisRun = true;
  }
  fill();
}

// ---------------------------------------------------------------- the cards

function card({ iconNode, title, text, actions }) {
  const box = el('section', 'banner install-card');
  const ic = el('div', 'banner-icon');
  ic.append(iconNode);
  const body = el('div', 'banner-text');
  add(body, el('p', 'banner-title', title), el('p', 'banner-sub', text));
  const row = el('div', 'install-actions');
  row.style.display = 'flex';
  row.style.flexWrap = 'wrap';
  row.style.columnGap = '8px';
  for (const a of actions) row.append(a);
  body.append(row);
  return add(box, ic, body);
}

/** iOS's Share symbol (a square with an arrow up) and Add to Home Screen symbol (a plus in a square). */
function iosIcon(kind, size = 22) {
  const paths = kind === 'share'
    ? ['M12 3v11', 'M8.5 6.5L12 3l3.5 3.5', 'M8 9.5H6.5A1.5 1.5 0 0 0 5 11v8.5A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V11a1.5 1.5 0 0 0-1.5-1.5H16']
    : ['M6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5v-11A2.5 2.5 0 0 1 6.5 4z', 'M12 8.5v7', 'M8.5 12h7'];
  const s = svgEl('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'ico ico-ios-' + kind, 'aria-hidden': 'true', focusable: 'false' });
  for (const d of paths) s.append(svgEl('path', { d }));
  return s;
}

function openGuide() {
  const s = openSheet({ title: t('install.guide_title'), text: t('install.guide_lead') });
  const list = el('ol', 'install-steps');
  list.style.listStyle = 'none';
  list.style.margin = '4px 0 0';
  list.style.padding = '0';
  list.style.display = 'flex';
  list.style.flexDirection = 'column';
  list.style.gap = '14px';
  const steps = [
    [iosIcon('share'), 'install.guide_step1'],
    [iosIcon('add'), 'install.guide_step2'],
    [icon('check', 22), 'install.guide_step3'],
  ];
  steps.forEach(([ic, key], i) => {
    const li = el('li', 'install-step');
    li.style.display = 'flex';
    li.style.gap = '12px';
    li.style.alignItems = 'flex-start';
    const num = el('span', 'install-step-num', String(i + 1));
    num.setAttribute('aria-hidden', 'true');
    Object.assign(num.style, {
      flex: 'none', width: '28px', height: '28px', borderRadius: '50%', display: 'grid', placeItems: 'center',
      background: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: '600', fontSize: '14px',
    });
    const p = el('p', 'install-step-text');
    p.style.flex = '1';
    p.style.margin = '2px 0 0';
    add(p, ...withLabel(t(key), t(key + '_label')));
    ic.style.color = 'var(--ink-3)';
    ic.style.marginTop = '3px';
    add(li, num, p, ic);
    list.append(li);
  });
  const tip = el('p', 'hint', t('install.guide_tip'));
  tip.style.margin = '6px 0 4px';
  const ok = button(t('install.guide_ok'), { kind: 'primary', onClick: () => s.close() });
  add(s.body, list, tip, ok);
  ok.focus();
}

async function runPrompt(b) {
  const ev = state.prompt;
  if (!ev) return;
  state.prompt = null;       // a prompt event can be used once
  b.disabled = true;
  try {
    await ev.prompt();
    const choice = await ev.userChoice;
    if (choice && choice.outcome === 'dismissed') dismiss();
  } catch (err) {
    console.error('[albumist] install prompt failed', err);
  }
  fill();
}

function update() {
  const w = state.waiting;
  if (!w) return;
  state.refreshing = true;
  w.postMessage({ type: 'skip-waiting' });   // the page reloads on controllerchange
}

/** Draw the cards into home's #install-slot (when the home screen is up). */
function fill() {
  const slot = document.getElementById('install-slot');
  if (!slot) return;
  slot.textContent = '';
  if (state.waiting) {
    slot.append(card({
      iconNode: icon('refresh', 22), title: t('install.update_title'), text: t('install.update_text'),
      actions: [button(t('install.update_button'), { kind: 'primary', onClick: update })],
    }));
  }
  const dev = deviceInfo();
  const offer = state.hiddenThisRun ? null : installOffer({
    platform: platformOf(dev), standalone: isStandalone(), androidApp: inAndroidApp(),
    canPrompt: !!state.prompt, dismissedUntil: dismissedUntil(),
  });
  if (offer === 'prompt') {
    const go = button(t('install.button'), { kind: 'primary', iconName: 'plus', onClick: () => runPrompt(go) });
    slot.append(card({
      iconNode: icon('imagePlus', 22), title: t('install.title'), text: t('install.text'),
      actions: [go, button(t('install.later'), { kind: 'ghost', onClick: dismiss })],
    }));
  } else if (offer === 'guide') {
    slot.append(card({
      iconNode: iosIcon('add'), title: t('install.ios_title'), text: t('install.ios_text', { device: iosDevice(dev) }),
      actions: [
        button(t('install.ios_button'), { kind: 'primary', iconName: 'info', onClick: openGuide }),
        button(t('install.later'), { kind: 'ghost', onClick: dismiss }),
      ],
    }));
  }
}

// ---------------------------------------------------------------- updates (sw.js)

function watchWorker(reg, w) {
  if (!w) return;
  const check = () => {
    if (w.state === 'installed' && navigator.serviceWorker.controller) {
      state.waiting = w;
      fill();
    }
  };
  w.addEventListener('statechange', check);
  check();
}

function watchUpdates() {
  const sw = navigator.serviceWorker;
  // a controller already there means a new one can only come from "Update" (or another window's): reload once to
  // run the new build's files; on the very first visit the worker claims the page and nothing reloads
  const hadController = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    if (!(hadController || state.refreshing) || state.reloaded) return;
    state.reloaded = true;
    location.reload();
  });
  sw.ready.then((reg) => {
    watchWorker(reg, reg.waiting);
    reg.addEventListener('updatefound', () => watchWorker(reg, reg.installing));
    let last = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < UPDATE_CHECK_MS) return;
      last = Date.now();
      reg.update().catch((err) => console.info('[albumist] no update check (offline?)', err && err.message));
    });
  }).catch((err) => console.warn('[albumist] service worker not ready', err));
}

// ---------------------------------------------------------------- boot

function boot() {
  window.addEventListener('beforeinstallprompt', (ev) => {
    if (platformOf(deviceInfo()) !== 'android') return;   // a computer keeps the browser's own install button
    ev.preventDefault();          // our card on the home screen instead of the browser's own banner
    state.prompt = ev;
    fill();
  });
  window.addEventListener('appinstalled', () => {
    state.prompt = null;
    fill();
    toast(t('install.done'));
  });
  document.addEventListener('albumist:screen', (ev) => {
    if (ev.detail && ev.detail.name === 'home') fill();
  });
  if ('serviceWorker' in navigator && window.isSecureContext && !inAndroidApp()) watchUpdates();
  fill();     // the home screen may already be up
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') boot();
