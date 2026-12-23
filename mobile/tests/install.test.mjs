// Unit tests for the pure decisions of mobile/app/install.js (which device gets which install card) and its
// strings. The cards themselves are covered by the browser walk. Synthetic data only.
// Run: node --test "mobile/tests/**/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STRINGS } from '../app/i18n.js';
import { platformOf, iosDevice, installOffer, dismissUntil, labelParts } from '../app/install.js';

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  ipadOld: 'Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
  android: 'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  androidTablet: 'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

test('platformOf tells iPhone and iPad (also iPadOS posing as a Mac), Android and computers apart', () => {
  const cases = [
    [{ ua: UA.iphone, platform: 'iPhone', maxTouchPoints: 5 }, 'ios', 'iPhone'],
    [{ ua: UA.iphoneChrome, platform: 'iPhone', maxTouchPoints: 5 }, 'ios', 'iPhone'],
    [{ ua: UA.ipadOld, platform: 'iPad', maxTouchPoints: 5 }, 'ios', 'iPad'],
    [{ ua: UA.macSafari, platform: 'MacIntel', maxTouchPoints: 5 }, 'ios', 'iPad'],
    [{ ua: UA.macSafari, platform: 'MacIntel', maxTouchPoints: 0 }, 'other', 'iPhone'],
    [{ ua: UA.android, platform: 'Linux armv8l', maxTouchPoints: 5 }, 'android', 'iPhone'],
    [{ ua: UA.androidTablet, platform: 'Linux aarch64', maxTouchPoints: 10 }, 'android', 'iPhone'],
    [{ ua: UA.windows, platform: 'Win32', maxTouchPoints: 0 }, 'other', 'iPhone'],
    [{}, 'other', 'iPhone'],
  ];
  for (const [dev, platform, device] of cases) {
    assert.equal(platformOf(dev), platform, dev.ua);
    if (platform === 'ios') assert.equal(iosDevice(dev), device, dev.ua);
  }
});

test('installOffer: Android gets the prompt only when the browser offers one, iOS the guide, computers nothing', () => {
  const now = 1_800_000_000_000;
  const base = { standalone: false, androidApp: false, canPrompt: false, dismissedUntil: 0, now };
  const cases = [
    [{ platform: 'android', canPrompt: true }, 'prompt'],
    [{ platform: 'android', canPrompt: false }, null],
    [{ platform: 'ios' }, 'guide'],
    [{ platform: 'other', canPrompt: true }, null],        // a computer: the desktop app is the one to install
    [{ platform: 'other' }, null],
    [{ platform: 'ios', standalone: true }, null],          // already on the Home Screen
    [{ platform: 'android', canPrompt: true, standalone: true }, null],
    [{ platform: 'android', canPrompt: true, androidApp: true }, null],
    [{ platform: 'ios', dismissedUntil: now + 1 }, null],   // "Not now" still holds
    [{ platform: 'ios', dismissedUntil: now }, 'guide'],    // and then it ends
    [{ platform: 'android', canPrompt: true, dismissedUntil: now - 1 }, 'prompt'],
  ];
  for (const [over, want] of cases) assert.equal(installOffer({ ...base, ...over }), want, JSON.stringify(over));
});

test('"Not now" hides the card for 14 days', () => {
  assert.equal(dismissUntil(1000), 1000 + 14 * 86400000);
});

test('labelParts splits a sentence around its {label}', () => {
  const cases = [
    ['Apasă {label} (pătratul)', [{ text: 'Apasă ' }, { label: true }, { text: ' (pătratul)' }]],
    ['{label} first', [{ label: true }, { text: ' first' }]],
    ['ends with {label}', [{ text: 'ends with ' }, { label: true }]],
    ['no label', [{ text: 'no label' }]],
  ];
  for (const [text, want] of cases) assert.deepEqual(labelParts(text), want, text);
});

test('install strings exist in Romanian and English with the same placeholders, and every step has its label', () => {
  const keys = (l) => Object.keys(STRINGS[l]).filter((k) => k.startsWith('install.')).sort();
  assert.ok(keys('ro').length >= 20);
  assert.deepEqual(keys('en'), keys('ro'));
  const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const k of keys('ro')) {
    assert.deepEqual(ph(STRINGS.en[k]), ph(STRINGS.ro[k]), k);
    if (/^install\.guide_step\d$/.test(k)) {
      assert.deepEqual(ph(STRINGS.ro[k]), ['label'], k);
      assert.ok(STRINGS.ro[k + '_label'] && STRINGS.en[k + '_label'], k + '_label');
    }
  }
});
