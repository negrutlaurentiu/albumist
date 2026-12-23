// The slideshow film: core/slideshow-core.js beyond the parity goldens (tests/parity/run.mjs replays video.py's own
// results), export/video.js with fake WebCodecs, a fake muxer and recording canvases (Node has none of them), and the
// pure helpers of ui/video.js. That a real MP4 comes out, and that its frames match video.Renderer's, needs a browser:
// it is checked in headless Chrome, with the file read back by PyAV and its frames compared with the desktop's.
//
//   node --test mobile/tests/slideshow.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as formats from '../app/core/formats.js';
import * as core from '../app/core/slideshow-core.js';
import * as video from '../app/export/video.js';
import * as ui from '../app/ui/video.js';
import { safeName } from '../app/core/geometry.js';
import { setLang } from '../app/i18n.js';

formats.load(JSON.parse(readFileSync(new URL('../app/data/formats.json', import.meta.url), 'utf8')));
setLang('ro');

// ---------------------------------------------------------------- synthetic albums

const pid = (i) => 'p' + (0xa0000000000 + i * 7919).toString(16).slice(-11);

/** n synthetic photos (sizes and orientations vary), on pages of three cells, cell k turned by rots[k]. */
function album(n, rots = [0, 90, 0, 270, 180, 0]) {
  const sizes = [[4032, 3024], [3024, 4032], [3000, 3000], [1200, 1600], [2048, 1365]];
  const photos = new Map();
  const ids = [];
  for (let i = 0; i < n; i++) {
    const [w, h] = sizes[i % sizes.length];
    ids.push(pid(i));
    photos.set(pid(i), { name: `IMG_${i}.jpg`, folder: i % 2 ? 'Mare' : '', w, h, taken: `2024-07-${String(i + 1).padStart(2, '0')}T10:00:00`, date_source: 'exif' });
  }
  const pages = [];
  for (let i = 0; i < n; i += 3) {
    pages.push({ slots: ids.slice(i, i + 3).map((id, k) => ({ photos: [id], pos: 'center', rot: rots[(i + k) % rots.length] })) });
  }
  return { project: { name: 'Vară la mare', pages, lang_names: 'ro' }, photos, ids };
}

// ---------------------------------------------------------------- core

test('timeline takes the phone record\'s plain-object photo index exactly like a Map', () => {
  const { project, photos } = album(7);
  for (const settings of [null, { order: 'date', transition: 'slide', captions: 'date_folder' }]) {
    assert.deepEqual(core.timeline(project, Object.fromEntries(photos), settings, 'ro'), core.timeline(project, photos, settings, 'ro'));
  }
});

test('normRot: whatever a cell holds becomes 0/90/180/270, ties to even like Python', () => {
  const cases = [[0, 0], [90, 90], [-90, 270], [45, 0], [135, 180], [450, 90], [-450, 270], ['90', 90], [' 270 ', 270],
    ['1e2', 90], ['x', 0], ['', 0], [true, 0], [null, 0], [undefined, 0], [NaN, 0], [Infinity, 0], [[90], 0]];
  for (const [rot, want] of cases) assert.equal(core.normRot(rot), want, `normRot(${JSON.stringify(rot)})`);
});

test('rotations: the first placement wins, and a list turns each photo of a two-photo cell', () => {
  const [a, b, c] = [pid(1), pid(2), pid(3)];
  const project = { pages: [
    { slots: [{ photos: [a, b], rot: [180, 90] }, null, { photos: [c], rot: [270] }] },
    { slots: [{ photos: [a], rot: 90 }, { photos: [b, c], rot: 0 }] },
  ] };
  assert.deepEqual([...core.rotations(project)], [[a, 180], [b, 90], [c, 270]]);
  assert.deepEqual([...core.rotations({ pages: [{ slots: [{ photos: [a, b], rot: [90] }] }] })], [[a, 90], [b, 0]]);
});

test('frameState: an empty timeline shows black; a transition without "in" is found by its start', () => {
  assert.deepEqual(core.frameState({ duration: 0, clips: [], transitions: [], title: null }, 1).layers, []);
  const clip = (photo, start, end) => ({ photo, start, end, from: [0, 0, 100, 100], to: [0, 0, 100, 100], w: 100, h: 100, rot: 0 });
  const tl = { duration: 7, fps: 30, clips: [clip('a', 0, 4), clip('b', 3, 7)], transitions: [{ at: 3, seconds: 1, type: 'crossfade' }], title: null };
  const st = core.frameState(tl, 3.25);
  assert.deepEqual(st.layers.map((l) => [l.item.clip.photo, l.alpha]), [['a', 1], ['b', 0.25]]);
  assert.equal(st.transition, 'crossfade');
  assert.deepEqual(core.frameState(tl, 99).layers.map((l) => [l.item.clip.photo, l.alpha]), [['b', 1]]); // holds the end
});

test('drawing geometry follows video.Renderer._build_clip / _draw_clip', () => {
  // where the photo goes: the whole frame (fill), or contained and centred with Python's round and //
  assert.deepEqual(core.photoBox('fill', 1920, 1080, 4032, 3024), [0, 0, 1920, 1080]);
  assert.deepEqual(core.photoBox('fit_black', 1920, 1080, 3024, 4032), [555, 0, 810, 1080]);
  assert.deepEqual(core.photoBox('fit_blur', 1080, 1920, 4032, 3024), [0, 555, 1080, 810]);
  assert.deepEqual(core.photoBox('fit_black', 101, 100, 1, 1), [0, 0, 100, 100]); // round(100.0) and (101-100)//2

  // a Ken Burns clip: the union of from/to, prescaled to the most zoomed moment
  const clip = { w: 4032, h: 3024, from: [0, 378, 4032, 2268], to: [432, 621, 3600, 2025] };
  const plan = core.sourcePlan(clip, [0, 0, 1920, 1080]);
  assert.deepEqual(plan.union, [0, 378, 4032, 2646]);
  assert.equal(plan.need, Math.max(1920 / 3600, 1080 / 2025));
  assert.equal(plan.maxSide, Math.ceil(4032 * plan.need) + 2);
  const cut = core.sourceCut(plan, 4032, 3024, 3000, 2250); // the master is 3000 px wide
  assert.equal(cut.resample, true);
  assert.deepEqual([cut.width, cut.height], [Math.ceil(4032 * plan.need), Math.ceil(2268 * plan.need)]);
  // the photo's start rectangle maps onto the source's left edge
  const [x0, , x1] = core.sourceRect(clip.from, cut.map, cut.width, cut.height);
  assert.ok(Math.abs(x0) < 1e-9 && Math.abs(x1 - cut.width) < 1e-6, `${x0}..${x1}`);
  // a source that needs no shrinking is cut at whole pixels
  const still = core.sourceCut(core.sourcePlan({ w: 640, h: 480, from: [0.5, 0, 639, 480], to: [0.5, 0, 639, 480] }, [0, 0, 1920, 1080]), 640, 480, 640, 480);
  assert.equal(still.resample, false);
  assert.deepEqual(still.crop, [0, 0, 640, 480]);
  // a rectangle outside the source is clamped to it, at least one pixel wide
  assert.deepEqual(core.sourceRect([-50, -50, 10, 10], [0, 0, 1, 1, 1, 1], 100, 80), [0, 0, 1, 1]);
  assert.deepEqual(core.sourceRect([95, 70, 50, 50], [0, 0, 1, 1, 1, 1], 100, 80), [95, 70, 100, 80]);

  assert.deepEqual(core.coverBox(400, 300, 16 / 9, 1.1), [(400 - 400 / 1.1) / 2, (300 - 225 / 1.1) / 2, 400 / 1.1, 225 / 1.1]);
  for (const [W, dx, want] of [[1280, -0.5, 640], [3, -0.5, 2], [5, -0.5, 2], [1920, 0, 0], [1920, -1, 1920]]) {
    assert.equal(core.slidePixels(W, dx), want, `slidePixels(${W}, ${dx})`);
  }
});

// ---------------------------------------------------------------- codecs and support

test('codec ladder: High, Main, Baseline at the lowest H.264 level the size and fps allow', () => {
  const cases = [
    [1280, 720, 30, '1f'], [1024, 600, 30, '1f'], [1080, 1080, 30, '20'], [1280, 800, 30, '20'],
    [1920, 1080, 30, '28'], [1080, 1920, 30, '28'], [1080, 1350, 30, '28'], [1920, 1080, 60, '2a'],
    [1920, 1200, 30, '32'], [2048, 1536, 30, '32'], [3840, 2160, 30, '33'], [3840, 2160, 60, '34'], [7680, 4320, 30, '3c'],
  ];
  for (const [w, h, fps, ll] of cases) {
    assert.deepEqual(video.codecLadder(w, h, fps), [`avc1.6400${ll}`, `avc1.4d00${ll}`, `avc1.4200${ll}`], `${w}x${h}@${fps}`);
  }
  assert.deepEqual(video.codecLadder(20000, 20000, 30), []);
});

test('bit rate: 0.2 bits per pixel per frame, between 1 and 5 Mbps; size estimate and file name', () => {
  for (const [w, h, fps, want] of [[1920, 1080, 30, 5_000_000], [3840, 2160, 60, 5_000_000], [320, 240, 24, 1_000_000],
    [1024, 600, 24, 2_949_120]]) {
    assert.equal(video.bitrateFor(w, h, fps), want, `${w}x${h}@${fps}`);
    assert.equal(video.encoderConfig('avc1.640028', w, h, fps).bitrate, want);
  }
  const cfg = video.encoderConfig('avc1.640028', 1920, 1080, 30);
  assert.equal(cfg.hardwareAcceleration, 'no-preference');
  assert.deepEqual(cfg.avc, { format: 'avc' });
  assert.equal(video.estimateBytes(1920, 1080, 30, 60), 37_500_000);
  assert.equal(video.videoFileName('Vară la mare'), `${safeName('Vară la mare')}.mp4`);
  assert.equal(video.videoFileName('  '), 'Albumist.mp4');
});

/** A fake WebCodecs: `supported(config)` answers isConfigSupported; `breaks(codec)` makes that encoder fail on its
 * first frame; failAt makes the encoder fail on that frame number. */
function fakeWebCodecs({ supported = () => true, breaks = () => false, failAt = null, throwsFor = () => false } = {}) {
  const st = { encoders: [], framesOpen: 0, framesMade: 0 };
  class VideoFrame {
    constructor(canvas, init) {
      assert.ok(canvas && canvas.width > 0, 'a VideoFrame needs a drawn canvas');
      this.timestamp = init.timestamp;
      this.duration = init.duration;
      st.framesOpen += 1;
      st.framesMade += 1;
    }
    close() {
      if (!this.closed) st.framesOpen -= 1;
      this.closed = true;
    }
  }
  class VideoEncoder {
    static async isConfigSupported(cfg) {
      if (throwsFor(cfg)) throw new TypeError('bad codec string');
      return { supported: supported(cfg), config: cfg };
    }
    constructor({ output, error }) {
      Object.assign(this, { output, error, state: 'unconfigured', encodeQueueSize: 0, encoded: [] });
      st.encoders.push(this);
    }
    configure(cfg) {
      this.cfg = cfg;
      this.state = 'configured';
    }
    encode(frame, opts) {
      if (this.state !== 'configured') throw new DOMException('encoder closed', 'InvalidStateError');
      const n = this.encoded.length;
      this.encoded.push({ ts: frame.timestamp, dur: frame.duration, key: !!(opts && opts.keyFrame) });
      if (breaks(this.cfg.codec) || n === failAt) {
        queueMicrotask(() => {
          this.state = 'closed';
          this.error(new DOMException('encoder failed', 'EncodingError'));
        });
        return;
      }
      queueMicrotask(() => this.output({ timestamp: frame.timestamp, duration: frame.duration, type: opts && opts.keyFrame ? 'key' : 'delta', byteLength: 64 },
        n === 0 ? { decoderConfig: { codec: this.cfg.codec } } : undefined));
    }
    async flush() {
      await new Promise((r) => setTimeout(r, 0));
      if (this.state !== 'configured') throw new DOMException('encoder closed', 'InvalidStateError');
    }
    close() { this.state = 'closed'; }
  }
  return { api: { VideoEncoder, VideoFrame }, st };
}

test('videoSupport: shown when 1080p or 720p encodes; every resolution goes through the ladder', async (t) => {
  const keys = (r) => r.options.map((o) => `${o.key}:${o.codec}`);
  await t.test('no WebCodecs', async () => {
    assert.deepEqual(await video.videoSupport({ api: {} }), { ok: false, reason: 'no_webcodecs', options: [] });
  });
  await t.test('everything at High', async () => {
    const r = await video.videoSupport({ api: fakeWebCodecs().api });
    assert.equal(r.ok, true);
    assert.equal(r.options.length, core.resolutions().length);
    assert.equal(keys(r)[0], '1080p:avc1.640028');
  });
  await t.test('Baseline up to 720p only (a low-end encoder)', async () => {
    const { api } = fakeWebCodecs({ supported: (c) => c.codec.startsWith('avc1.4200') && c.width * c.height <= 1280 * 800 });
    const r = await video.videoSupport({ api });
    assert.equal(r.ok, true);
    assert.deepEqual(keys(r), ['frame-1280x800:avc1.420020', 'frame-1024x600:avc1.42001f', '720p:avc1.42001f']);
  });
  await t.test('a codec string the browser cannot parse counts as unsupported', async () => {
    const { api } = fakeWebCodecs({ throwsFor: (c) => c.codec.startsWith('avc1.64') });
    const r = await video.videoSupport({ api });
    assert.equal(keys(r)[0], '1080p:avc1.4d0028');
  });
  await t.test('nothing encodes: hidden, "make it on the computer"', async () => {
    const { api } = fakeWebCodecs({ supported: (c) => c.width === 3840 });
    const r = await video.videoSupport({ api });
    assert.deepEqual([r.ok, r.reason, keys(r)], [false, 'no_h264', ['4k:avc1.640033']]);
  });
});

// ---------------------------------------------------------------- the MP4 sink

test('BlobSink: appends, overwrites earlier bytes in place (fast start), fills gaps with zeros', async () => {
  const sink = new video.BlobSink();
  const model = [];
  const put = (pos, bytes) => {
    sink.write(pos, new Uint8Array(bytes));
    while (model.length < pos) model.push(0);
    bytes.forEach((b, i) => { model[pos + i] = b; });
  };
  put(0, [1, 2, 3, 4]);
  put(4, [5, 6, 7, 8, 9]);
  put(2, [30, 40, 50, 60]);   // spans the first two parts
  put(12, [12, 13]);          // after a gap
  put(8, [80]);               // inside one part, at its end
  put(0, [100]);              // the very first byte (the moov written into its reserved room)
  put(13, [130, 140, 150]);   // overlaps the end and grows the file
  const w = sink.writable.getWriter(); // what Mediabunny's StreamTarget sends
  await w.write({ type: 'write', position: 16, data: new Uint8Array([160]) });
  model[16] = 160;
  w.releaseLock();
  const got = new Uint8Array(await sink.toBlob().arrayBuffer());
  assert.deepEqual([...got], model);
  assert.equal(sink.size, model.length);
  assert.equal(sink.toBlob().type, 'video/mp4');
  assert.throws(() => sink.write(-1, new Uint8Array([1])), RangeError);
});

// ---------------------------------------------------------------- drawing frames

/** Canvases that record what is drawn on them; every canvas made is kept for the release check. */
function recordingCanvases() {
  const made = [];
  let seq = 0;
  const make = (w, h) => {
    const canvas = { id: `c${++seq}`, width: w, height: h, log: [] };
    const ctx = {
      canvas, filter: 'none', globalAlpha: 1, fillStyle: '#000', font: '', textAlign: 'left', textBaseline: 'alphabetic',
      shadowColor: '', shadowBlur: 0, shadowOffsetY: 0, imageSmoothingEnabled: true, imageSmoothingQuality: 'low',
      clipRect: null,
      fillRect: (...a) => canvas.log.push(['fillRect', ...a]),
      drawImage: (img, ...a) => canvas.log.push(['drawImage', img.id || img, ctx.globalAlpha, ctx.clipRect, ...a]),
      fillText: (s, x, y) => canvas.log.push(['fillText', s, x, y]),
      measureText: (s) => ({ width: String(s).length * 9, fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 }),
      save() {}, restore() { ctx.clipRect = null; }, beginPath() {}, clip() {}, translate() {}, rotate() {}, setTransform() {},
      rect: (...a) => { ctx.clipRect = a; },
    };
    canvas.getContext = () => ctx;
    made.push(canvas);
    return canvas;
  };
  return { make, made };
}

/** Masters as fake objects; decode() hands out fake bitmaps and counts the ones still open. */
function fakePhotos(photos, { missing = [] } = {}) {
  const st = { open: 0, peak: 0, decoded: [], closed: 0 };
  const getSource = async (id) => (missing.includes(id) ? null : { id, ...photos.get(id) });
  const decode = async (src) => {
    st.open += 1;
    st.peak = Math.max(st.peak, st.open);
    st.decoded.push(src.id);
    const w = Math.min(3000, src.w);
    const h = Math.round((src.h * w) / src.w);
    return { image: { id: `img:${src.id}`, width: w, height: h }, width: w, height: h, close: () => { st.open -= 1; st.closed += 1; } };
  };
  return { getSource, decode, st };
}

test('FramePainter: one decode at a time, each photo decoded once per showing, at most 3 kept, all released', async () => {
  const { project, photos } = album(6);
  const tl = core.timeline(project, photos, { resolution: '720p', seconds: 2, transition_seconds: 0.5, fps: 24, fit: 'fit_blur', captions: 'date' }, 'ro');
  const canvases = recordingCanvases();
  const ph = fakePhotos(photos);
  const painter = new video.FramePainter(tl, { getSource: ph.getSource, decode: ph.decode, makeCanvas: canvases.make, width: 640 });
  assert.deepEqual([painter.W, painter.H], [640, 360]);
  const main = canvases.make(640, 360);
  const g = main.getContext('2d');
  let most = 0;
  for (let n = 0; n < core.frameCount(tl); n++) {
    await painter.prepare(n / tl.fps);
    painter.paint(g, n / tl.fps);
    painter.retain(n / tl.fps);
    most = Math.max(most, painter.layers.size);
  }
  await painter.decoding;
  assert.ok(most <= video.MAX_LAYERS, `kept ${most} prepared photos`);
  assert.equal(ph.st.peak, 1, 'two photos were decoded at once');
  assert.equal(ph.st.open, 0, 'a decoded photo was not closed');
  assert.deepEqual(ph.st.decoded, [tl.title.photo, ...tl.clips.map((c) => c.photo)]);
  painter.close();
  const leaked = canvases.made.filter((c) => c !== main && c.width > 0);
  assert.deepEqual(leaked.map((c) => `${c.id} ${c.width}x${c.height}`), []);
});

test('FramePainter.paint composes transitions as video.Renderer.frame does', async () => {
  const { project, photos } = album(3, [0]);
  const W = 320;
  const make = async (transition) => {
    const tl = core.timeline(project, photos, { resolution: '720p', seconds: 2, transition, transition_seconds: 1, fps: 24, title: { show: false }, motion: 'none' }, 'ro');
    const canvases = recordingCanvases();
    const ph = fakePhotos(photos);
    const painter = new video.FramePainter(tl, { getSource: ph.getSource, decode: ph.decode, makeCanvas: canvases.make, width: W });
    const main = canvases.make(W, 180);
    const t = tl.transitions[0].at + 0.25; // a quarter into the first transition
    await painter.prepare(t);
    main.log.length = 0;
    painter.paint(main.getContext('2d'), t);
    painter.close();
    return main.log.filter((e) => e[0] === 'drawImage').map((e) => [e[2], e[3]]); // [alpha, clip rect]
  };
  assert.deepEqual(await make('crossfade'), [[1, null], [0.25, null]]);
  assert.deepEqual(await make('fade_black'), [[0.5, null]]);
  const e = core.ease(0.25);
  const dx = core.slidePixels(W, -e);
  assert.deepEqual(await make('slide'), [[1, [0, 0, W - dx, 180]], [1, [W - dx, 0, dx, 180]]]);
  const zoom = await make('zoom');
  assert.deepEqual(zoom.map((x) => x[0]), [1, 0.25]);
});

test('FramePainter: a photo that cannot be read is a placeholder and is listed as missing', async () => {
  const { project, photos, ids } = album(3, [0]);
  const tl = core.timeline(project, photos, { resolution: '720p', seconds: 1, fps: 24, captions: 'date' }, 'ro');
  const canvases = recordingCanvases();
  const ph = fakePhotos(photos, { missing: [ids[1]] });
  const painter = new video.FramePainter(tl, { getSource: ph.getSource, decode: ph.decode, makeCanvas: canvases.make });
  const g = canvases.make(1280, 720).getContext('2d');
  for (let n = 0; n < core.frameCount(tl); n++) {
    await painter.prepare(n / 24);
    painter.paint(g, n / 24);
    painter.retain(n / 24);
  }
  assert.deepEqual([...painter.missing], [ids[1]]);
  painter.close();
});

// ---------------------------------------------------------------- the export loop

function fakeMediabunny() {
  const st = { outputs: [] };
  class StreamTarget { constructor(writable, opts) { Object.assign(this, { writable, opts }); } }
  class Mp4OutputFormat { constructor(opts) { this.opts = opts; } }
  class EncodedVideoPacketSource {
    constructor(codec) { Object.assign(this, { codec, packets: [], metas: [] }); }
    add(packet, meta) {
      this.packets.push(packet);
      if (meta) this.metas.push(meta);
      return new Promise((r) => setTimeout(r, 0));
    }
    close() { this.closed = true; }
  }
  const EncodedPacket = { fromEncodedChunk: (c) => ({ timestamp: c.timestamp / 1e6, key: c.type === 'key', size: c.byteLength }) };
  class Output {
    constructor({ format, target }) {
      Object.assign(this, { format, target, state: 'pending', bytesPerPacket: 64 });
      st.outputs.push(this);
    }
    addVideoTrack(source, meta) { Object.assign(this, { source, meta }); }
    async start() { this.state = 'started'; }
    async finalize() {
      const w = this.target.writable.getWriter();
      await w.write({ type: 'write', position: 0, data: new Uint8Array(32) });
      await w.write({ type: 'write', position: 32, data: new Uint8Array(this.bytesPerPacket * this.source.packets.length) });
      await w.write({ type: 'write', position: 8, data: new Uint8Array([1, 2, 3]) });
      w.releaseLock();
      this.state = 'finalized';
    }
    async cancel() { this.state = 'canceled'; }
  }
  return { mb: { Output, Mp4OutputFormat, StreamTarget, EncodedVideoPacketSource, EncodedPacket }, st };
}

function exportSetup({ n = 4, settings = {}, codecs = {}, missing = [] } = {}) {
  const { project, photos, ids } = album(n);
  const tl = core.timeline(project, photos, { resolution: '720p', seconds: 1, transition_seconds: 0.5, fps: 24, ...settings }, 'ro');
  const wc = fakeWebCodecs(codecs);
  const mb = fakeMediabunny();
  const canvases = recordingCanvases();
  const ph = fakePhotos(photos, { missing });
  const opts = { getSource: ph.getSource, decode: ph.decode, makeCanvas: canvases.make, api: wc.api, mediabunny: mb.mb };
  return { tl, ids, wc, mb, canvases, ph, opts };
}

test('exportVideo: every frame once, in order, key frames every 2 s, the file finalized, everything closed', async () => {
  const s = exportSetup();
  const progress = [];
  const res = await video.exportVideo(s.tl, { ...s.opts, onProgress: (d, t) => progress.push([d, t]) });
  const total = core.frameCount(s.tl);
  const enc = s.wc.st.encoders.at(-1);
  assert.equal(res.frames, total);
  assert.equal(res.codec, 'avc1.64001f');
  assert.equal(res.bitrate, video.bitrateFor(1280, 720, 24));
  assert.deepEqual(enc.encoded.map((f) => f.ts), Array.from({ length: total }, (_, i) => Math.round((i * 1e6) / 24)));
  assert.deepEqual(enc.encoded.flatMap((f, i) => (f.key ? [i] : [])), Array.from({ length: Math.ceil(total / 48) }, (_, i) => i * 48));
  assert.equal(enc.state, 'closed');
  assert.equal(s.wc.st.framesOpen, 0, 'a VideoFrame was not closed');
  const out = s.mb.st.outputs[0];
  assert.deepEqual(out.format.opts, { fastStart: 'reserve' });
  assert.deepEqual(out.meta, { frameRate: 24, maximumPacketCount: total });
  assert.equal(out.state, 'finalized');
  assert.equal(out.source.packets.length, total);
  assert.equal(out.source.metas[0].decoderConfig.codec, 'avc1.64001f');
  assert.equal(out.source.closed, true);
  assert.equal(res.size, 32 + 64 * total);
  assert.equal(res.blob.type, 'video/mp4');
  assert.deepEqual(progress.at(-1), [total, total]);
  assert.deepEqual(res.missing, []);
  assert.equal(s.ph.st.open, 0);
  assert.deepEqual(s.canvases.made.filter((c) => c.width > 0).map((c) => c.id), [], 'a canvas was not released');
});

test('exportVideo: a codec that is listed but cannot encode falls to the next rung', async () => {
  const s = exportSetup({ codecs: { breaks: (codec) => codec.startsWith('avc1.64') } });
  const res = await video.exportVideo(s.tl, s.opts);
  assert.equal(res.codec, 'avc1.4d001f');
  assert.equal(s.wc.st.encoders.length, 3); // High's probe, Main's probe, the real run
});

test('exportVideo: refusals and failures carry a code, and nothing is left open', async (t) => {
  const cases = [ // [name, exportSetup options, timeline change, options change, code]
    ['no WebCodecs', {}, null, { api: {} }, 'no_webcodecs'],
    ['no photos', {}, { clips: [] }, null, 'no_photos'],
    ['no encoder at this size', { codecs: { supported: () => false } }, null, null, 'no_encoder'],
    ['the encoder fails mid-film', { codecs: { failAt: 7 } }, null, null, 'encode_failed'],
  ];
  for (const [name, setup, tlPatch, optsPatch, code] of cases) {
    await t.test(name, async () => {
      const s = exportSetup(setup);
      await assert.rejects(video.exportVideo({ ...s.tl, ...tlPatch }, { ...s.opts, ...optsPatch }), (err) => err.code === code);
      for (const o of s.mb.st.outputs) assert.equal(o.state, 'canceled');
      for (const e of s.wc.st.encoders) assert.equal(e.state, 'closed');
      assert.equal(s.wc.st.framesOpen, 0);
      assert.equal(s.ph.st.open, 0);
    });
  }
  await t.test('an empty file is a failure, not a film', async () => {
    const s = exportSetup();
    const real = s.mb.mb.Output;
    s.mb.mb.Output = class extends real {
      constructor(o) { super(o); this.bytesPerPacket = 0; }
    };
    await assert.rejects(video.exportVideo(s.tl, s.opts), (err) => err.code === 'encode_failed' && /32 bytes/.test(err.message));
  });
});

test('exportVideo: Stop cancels the file and closes the encoder', async () => {
  const s = exportSetup({ n: 6 });
  const ac = new AbortController();
  await assert.rejects(video.exportVideo(s.tl, { ...s.opts, signal: ac.signal, onProgress: (d) => { if (d === 10) ac.abort(); } }),
    (err) => err.name === 'AbortError');
  assert.equal(s.mb.st.outputs[0].state, 'canceled');
  assert.equal(s.wc.st.encoders.at(-1).state, 'closed');
  assert.equal(s.wc.st.encoders.at(-1).encoded.length, 10);
  assert.equal(s.wc.st.framesOpen, 0);
});

// ---------------------------------------------------------------- the screen's helpers

test('ui/video.js helpers: clock, size, time left, resolution choice, settings changes', () => {
  for (const [s, want] of [[0, '0:00'], [59.4, '0:59'], [59.6, '1:00'], [125, '2:05'], [3600, '60:00'], [-3, '0:00'], ['x', '0:00']]) {
    assert.equal(ui.clockText(s), want, `clockText(${s})`);
  }
  for (const [b, want] of [[0, '1 KB'], [2048, '2 KB'], [5 * 1024 * 1024, '5 MB'], [190.4 * 1024 * 1024, '190 MB']]) {
    assert.equal(ui.sizeText(b), want, `sizeText(${b})`);
  }
  for (const [done, total, ms, want] of [[0, 100, 5000, null], [1, 100, 5000, null], [10, 100, 2000, null], [10, 100, 5000, 45],
    [100, 100, 9000, 0]]) {
    assert.equal(ui.etaSeconds(done, total, ms), want, `etaSeconds(${done}, ${total}, ${ms})`);
  }
  const opts = (...keys) => keys.map((key) => ({ key }));
  for (const [wanted, options, want] of [['vertical', opts('1080p', 'vertical'), 'vertical'], ['4k', opts('1080p', '720p'), '1080p'],
    ['4k', opts('720p', 'square'), '720p'], ['4k', opts('square'), 'square'], ['1080p', [], null]]) {
    assert.equal(ui.pickResolution(wanted, options), want, `pickResolution(${wanted})`);
  }
  const base = core.validateSettings({});
  const slow = core.validateSettings({ transition_seconds: 2 });
  for (const [seconds, want] of [[2, 1], [1, 0.5], [3, 2], [6, 2]]) { // shortened to half the time, not refused
    assert.equal(ui.changed(core, slow, { seconds }).transition_seconds, want, `seconds ${seconds}`);
  }
  assert.equal(ui.changed(core, base, { seconds: 1 }).transition_seconds, 0.8);
  assert.deepEqual(ui.changed(core, base, { title: { text: '  Mare\u0000 2024 ' } }).title, { show: true, text: 'Mare 2024', seconds: 3 });
  assert.throws(() => ui.changed(core, base, { title: { text: 'x'.repeat(121) } }), /title.text: at most 120 characters/);
});

test('ui/video.js settingsFrom: saved settings when valid, the album\'s defaults when not', () => {
  const screen = { format: { unit: 'px', page: { w: 1080, h: 1920 } } };
  assert.equal(ui.settingsFrom(core, null, screen).resolution, 'vertical');
  assert.equal(ui.settingsFrom(core, { fps: 25, transition: 'slide' }, screen).fps, 25);
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    assert.deepEqual(ui.settingsFrom(core, { fps: 29 }, screen), core.defaultSettings(screen));
  } finally {
    console.warn = warn;
  }
  assert.match(warned.join('\n'), /saved slideshow settings ignored.*fps: must be one of 24, 25, 30, 60/);
});
