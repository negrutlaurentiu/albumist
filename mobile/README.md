# Albumist on the phone

The phone app is the album editor running entirely on the phone: no server, no account, no upload, nothing fetched
at run time. Photos come from the phone's own picker (which also lists Google Photos and iCloud items) and, in the
Android app, from its Gallery, which groups the phone's photos by event, place and date (`SPEC.md`, section 14). Albums are
kept on the phone (IndexedDB + OPFS), and exports are saved or shared from the phone.

- `app/`: the app itself, vanilla ES modules with no build step. On iPhone it installs as a PWA from GitHub Pages
  (`/albumist/app/`, cached for offline use on first open). On Android the same files are bundled inside the APK
  (`android/`), so the app works offline from the first launch.
- `tests/`: `node:test` suites with no npm packages: unit tests per module, `parity/run.mjs` (the ports against the
  desktop's Python) and `e2e/`.

## Running the tests

```sh
node --test "mobile/tests/**/*.test.mjs" mobile/tests/parity/run.mjs
PARITY_ONLY=layout,dates PARITY_MAX=20 node --test mobile/tests/parity/run.mjs   # some suites, more failures shown
```

Node 22 or newer is needed. Node does not expand a bare directory argument, so pass the glob in quotes. The parity
runner skips each suite whose module does not exist yet.

The end-to-end walk is not part of the release checks (it needs Chrome). It serves the layout
`packaging/publish_site.sh` publishes (site at
`/albumist/`, app at `/albumist/app/`) and drives a private headless Chrome with phone emulation; no window opens.
It makes synthetic photos, goes from the site to a first run, the wizard, the import (EXIF, rotations, PNG,
WhatsApp names, HEIC, a duplicate, a damaged file), editing, the ZIP and MP4 exports (checked with Python against the
desktop's render module and PyAV), the Gallery and Share of the Android app, originals deleted, downloaded again or out
of reach, an offline reload with the server stopped, and evicted photo copies. `tests/fakes/gallery.mjs` plays the Android shell: the bridge and the `/gallery/` addresses.

```sh
node mobile/tests/e2e/run.mjs   # PYTHON needs Pillow, pillow-heif, PyAV (default .venv/bin/python);
                                # E2E_OUT=<folder> keeps screenshots and downloads; CHROME=<path> picks the browser
```

## Data and goldens come from the desktop code

The phone never hand-copies a number or a rule from the desktop. Three scripts read `app/albumist/` and write the
phone's inputs. Run them from the repository root with the app's Python 3.12; they import `render.py` and
`video.py`, so Pillow and pillow-heif must be installed (`pip install -r app/requirements.txt`).

| Script | Writes | `packaging/check_mobile.sh` |
|---|---|---|
| `tools/gen_mobile_data.py` | `app/data/formats.json`, plus the generated Unicode block of `app/core/pyrt.js` | `--check` fails when either file is stale |
| `tools/gen_parity_cases.py` | `tests/golden/<suite>.json`: about 4,700 cases from the Python core on seeded synthetic inputs | regenerate, then run `node --test` |
| `tools/gen_exif_fixtures.py` | `tests/fixtures/exif/*.jpg, *.heic` + `expected.json` (Pillow's and pillow-heif's reading of each file) | regenerate before `node --test` |

`formats.json` uses the keys of the desktop's `GET /api/formats`: `presets`, `capacities`, `preset_group_list`,
`preset_groups`, `standard_sizes`, `size_groups` and `templates`. It also holds `template_defs` (each template as
exact fractions `[num, den]`), `default_spacing`, `kind_names`, `orient_words`, `max_sides` and `limits`, and the
constants of `layout`, `render`, `video` and `dates` (word tables included).

## The port contract (`app/core/`)

Each port mirrors its Python module. Function names are camelCased, positional arguments come in the same order, and
return values have the same shape. The goldens check every export in this table against Python:

| Module | Exports checked by the goldens |
|---|---|
| `pyrt.js`, `sha1.js` | see "Python semantics" below; `sha1Hex(text or bytes)` |
| `formats.js` | `load(json)` (the runner calls it first), `preset(id, capacity?)`, `withCapacity`, `standardSize`, `validate`, `custom(opts)`, `fromStandard(opts)`, `slotForPhoto`, `followsPhoto`, `slotOrient`, `isPx`, `capacity`, `displayName` |
| `layout.js` | `photoOrient`, `cropRatio`, `cellBoxes`, `printedBox`, `pixelFactor`, `effectiveDpi`, `isLowRes`, `sortIds`, `autoArrange(photos, fmt, ids?)`, `refit(state, fmt, photos, oldFmt)`, `applyOp(op, state, fmt, photos, args)`, `moveByDate`, `stats(state, photos, fmt)` |
| `dates.js` | `takenFromName(name, today?)`, `parseExifDatetime(value, today?)`, `parseExifRaw`, `cameraParts`, `exifInfo(meta)`, `takenFromExif(meta, today?)`, `orthodoxEaster`, `folderHint(parts, today?)`, `folderPlaceholder`, `folderParts`, `takenFromFolder(rel, root, today?)`, `resolve(opts)`; optional: `sidecarCandidates` |
| `geometry.js` | `mmToPx`, `splitRects`, `cropBox`, `normRot`, `safeName` (`_safe`), `stem` (`_stem`), `slotFileName`, `pageFileName`, `screenFileName`, `txtDate`, `photobookRects(fmt, dpi, bleed)`, `screenRects(fmt)`, `printSlot(fmt, slot, cell, photos)`; optional: `exportPlan(project, photos, lang)` |
| `slideshow-core.js` | `ease`, `cleanText`, `validateSettings`, `resolutionFor`, `defaultSettings`, `formatDate`, `formatRange`, `captionFor`, `kenBurns`, `timeline(project, photos, settings, lang)`, `frameState(tl, t)`, `clipRectAt(clip, t)`, `frameCount` |

Shapes:

- A Python tuple is a JS array: `autoArrange` returns `[pages, unplaced]`, `applyOp` returns `[state, fmt]`,
  `takenFromName` returns `[datetime, hasTime]`, `kenBurns` returns `[from, to]`, and `photobookRects` and
  `screenRects` return `[[w, h], rects]`. Where the golden group names the parts, the runner also accepts an
  object such as `{pages, unplaced}`.
- Datetimes are `[y, mo, d, h, mi, s]` and dates are `[y, m, d]`. Never parse a date through `Date`.
- `photos` (the index, id → photo) is a `Map` in Python's insertion order. Every other dict is a plain object, and
  its keys stay as Python writes them (`allow_two`, `bleed_mm`, `source_part`, ...).
- Option bags instead of long argument lists:
  - `custom({kind, pageW, pageH, rows, cols, slotW, slotH, margin, gap, sides, allowTwo?, dpi?, bleed?})`
  - `fromStandard({kind, sizeId, orientation, template, margin, gap, capacity, allowTwo?, dpi?, bleed?})`, where
    `null` means Python's `None` (use the default)
  - `resolve({exif, name, folder, rootName, lastModified, today})` returns `{taken, source, prec}`. The order is
    EXIF, then the file name, then folder names, then `lastModified` (ms) as source `"file"` (uncertain).
- `exif` / `meta` is what `exif.js`'s `readMeta` returns: at least `{dates, make, model, gps, offsetTime}`. `dates`
  holds the four raw strings in the desktop's fallback order: Exif-IFD DateTimeOriginal, Exif-IFD
  DateTimeDigitized, IFD0 DateTimeOriginal, IFD0 DateTime (`null` when absent). Read ASCII tags as latin-1, with one
  trailing NUL dropped, as Pillow does.
- Errors: where Python raises `ValueError("field: reason")`, throw an `Error` with exactly that message. An
  `OpError` also needs `.key` (`bad_args`, `slot_empty`, ...). Where Python raises `KeyError` or `TypeError`, any
  throw passes.
- `today`: dates.py's plausibility check uses the clock (year ≤ this year + 1). The goldens pass `today`
  (`[2026, 6, 15]`); without it, use the device's date. The goldens' time zone is UTC (epoch names, `lastModified`).
- `frameState(tl, t)` returns `{layers: [{item: {kind: 'title' | 'clip', clip?}, alpha, dx?, scale?}]}`, as in
  `app/albumist/web/slideshow.js`. It must follow `video.Renderer.frame`, including a negative `t`, which shows the
  first frame, and a title card with empty text.
- Project-level wrappers (`mutate(project, op)`, `stats(project)`) belong to `store/project.js` and call these.

## Python semantics: `app/core/pyrt.js`

Use these helpers wherever Python and JS differ. Each one names the Python behaviour it reproduces:

| Python | pyrt | Trap |
|---|---|---|
| `round(v)`, `round(v, n)` | `pyRound` | Ties go to even, on the exact binary value (`round(2.675, 2) == 2.67`); `Math.round` and `toFixed` differ |
| `math.floor(v + 0.5)`, `%`, `//` | `pyFloorHalf`, `pyMod`, `pyFloorDiv` | `-90 % 360 == 270` |
| `f"{v:g}"`, `repr(float)` | `pyFormatG`, `pyFloatRepr` | Error messages and format names print `225`, `1e+06`, `150.0` |
| `json.dumps(v)` | `pyJsonDumps` + `pyFloat(v)` | `std-`/`custom-` ids hash `[..., 100.0, ...]` with `", "` separators: wrap the values Python holds as floats |
| `str < str`, tuple order, `sorted` | `cmpStr`, `pyCompare`, `pySorted` | Python compares by code point, JS by UTF-16 unit |
| `layout._natkey` | `natKey`, `natCompare` | `casefold` (ß → ss), any Unicode digit, digit runs as BigInt |
| `dates._fold`, `_fold_mapped` | `fold`, `foldMapped` | NFKD, then drop combining classes (not `\p{M}`), then lower case |
| `\d`, `\w`, `\s`, `int("٣")` | `RE_DIGIT`, `RE_WORD`, `RE_SPACE`, `pyInt` | Python's `\d` matches every Nd digit; JS's `\s` is a different set (`\x85`, `﻿`) |
| `str.strip/split`, `s[a:b]`, `len` | `pyStrip`, `pySplit`, `pySlice`, `pyLen` | Python strips its own whitespace and indexes by code point |
| `datetime(...)`, `toordinal`, `isoformat` | `dateTime`, `toOrdinal`, `fromOrdinal`, `addDays`, `isoDateTime`, `parseIso` | Invalid dates give `null`, as Python's `ValueError` |

Limits of JS numbers that no port can remove: `5.0` and `5` are the same JS number, so a value Python treats as an
int (`_is_int`) when it is a whole float is accepted by the port. Numeric strings (`"12"`, which Python's `float()`
takes) are not in the goldens. The goldens avoid both cases on purpose.

## EXIF fixtures

`tests/fixtures/exif/expected.json` describes each file:

- `kind`, plus `stored` (SOF or `ispe` size) and `upright` (the size the desktop index stores, after the EXIF
  orientation or `clap` + `irot`)
- `orientation`, `irot`, `clap`
- `exif`: the `meta` input of `dates.js`
- `tiff_offset` and `beyond_256k`: when it is set, the reader needs one ranged slice after its first 256 KB
- `broken`: a damaged block; the values are what Pillow still recovers
- `taken` and `info`: `dates.py`'s results

The fixtures cover both byte orders, a missing Exif IFD, no EXIF, APP segments before the EXIF, EXIF after 256 KB in
a JPEG and in a HEIC, damaged blocks, UTF-8 bytes in a Make tag, progressive JPEG, HEIC `irot` 1/2/3 with `clap`, and
`iloc` versions 0, 1 (8-byte offsets, base offset) and 2.

## Before a release: checks on real phones

Everything above runs in desktop Chrome. These need one Android phone and one iPhone; each line says what to see.

Android (the APK from the Release, then the same in Chrome as a web app):

- [ ] The APK installs (allow "unknown apps" for the browser) and, in airplane mode, opens and makes an album.
- [ ] "Din galerie" shows Google Photos items that are only in the cloud; 100 photos picked at once all arrive, with
  the dates the gallery shows (the picker renames files, so the date must come from EXIF).
- [ ] "Din fișiere" opens the document picker (note which one on Samsung / Xiaomi); WhatsApp photos picked there
  keep the date from their name.
- [ ] "Alege după eveniment, loc sau dată" (APK only): "Allow all", then compare "N poze pe acest telefon" with the
  phone's own gallery, and check that the first 20 events look right. If not, tune `T` in `app/core/events.js`.
- [ ] Select a whole trip with one tap and add it; the album has every photo, on the right day.
- [ ] In Google Photos select one day and press Download: the photos appear under "Adăugate recent", with the right date
  and place.
- [ ] In the phone's app settings the size of Albumist's data barely grows after adding 100 Gallery photos (thumbnails only).
- [ ] Of an album made from the Gallery, move one photo to another folder, and use "Free up space" in Google Photos: the
  moved one still exports, the others are listed as no longer on the phone, and after a download the notice goes away.
- [ ] Withdraw the photo permission: the album opens with its thumbnails and offers the permission.
- [ ] Allow only some photos (Android 14 or newer): the Gallery shows those, and both of its buttons work.
- [ ] Share 100, then 300 photos from Google Photos into Albumist: all arrive.
- [ ] Share 5 photos from Google Photos, the Gallery app and WhatsApp into Albumist: the albums list says it got 5.
- [ ] Export as ZIP: the file is in Downloads and opens; a photo taken upright prints upright; JPEG size and 300 dpi
  as the export screen says.
- [ ] Share the export to WhatsApp or Drive in groups of 20.
- [ ] Slideshow: the button is there or the "use the computer" message; note the time for a 1080p film of 100 photos.
- [ ] Lock the screen during an import and an export of 100 photos: it finishes, or says what was done.
- [ ] After a phone restart the albums are still there; "Clear cache" in the app settings keeps them.
- [ ] In Chrome: "Install" appears; after one visit the installed app opens in airplane mode.

iPhone (Safari, then the Home Screen app):

- [ ] The "Add to Home Screen" guide matches what Safari shows; the Home Screen app opens in airplane mode after its
  first launch online. Albums made in a Safari tab may not show in the Home Screen app: note whether they do.
- [ ] 100 photos picked at once, iCloud-only ones included, all arrive without the page reloading; dates as in Photos.
- [ ] HEIC photos open (Safari decodes HEIC: no "cannot be opened" placeholder should appear).
- [ ] A portrait photo is upright in the editor and in the export (EXIF orientation on iOS).
- [ ] Export: "Save N Images" in the share sheet saves to Photos in groups of 20; the ZIP saves to Files.
- [ ] Slideshow: the film is made and plays, or the "use the computer" message shows. Note the iOS version (the app
  needs iOS 16.4 or later).
- [ ] Not opening the Home Screen app for 8 days does not lose the albums (Safari tabs may lose them after 7).
