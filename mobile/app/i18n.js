// Albumist Mobile UI strings, Romanian (default) and English.
// t(key, params): {name} placeholders are filled from params (numbers formatted for the language).
// A string may be a plural set chosen by params.n: Romanian {one, few, other} ("1 poză", "3 poze", "20 de poze"),
// English {one, other}; an optional `zero` form wins for n === 0. Same rules as the desktop's web/i18n.js.
// Screens owned by other modules (editor, export, video) add their own strings with registerStrings(); the strings
// defined here win on a clash, so a module cannot change the shell's wording by accident.

export const LANGS = ['ro', 'en'];

export const STRINGS = {
  ro: {
    'app.title': 'Albumist',
    'app.loading': 'Se încarcă…',
    'common.back': 'Înapoi',
    'common.cancel': 'Renunță',
    'common.close': 'Închide',
    'common.retry': 'Încearcă din nou',
    'common.more': 'Mai multe',
    'common.continue': 'Continuă',
    'lang.switch': 'English',
    'lang.switch_label': 'Switch to English',

    'route.error_title': 'Ecranul acesta nu s-a deschis',
    'route.error_text': 'Reîncarcă aplicația. Dacă se repetă, deschide Albumist din nou cu internetul pornit, ca să se actualizeze.',
    'route.reload': 'Reîncarcă',
    'route.home': 'Înapoi la albume',

    'err.generic': 'Ceva n-a mers. Încearcă din nou.',
    'err.storage_full': 'Telefonul nu mai are loc pentru pozele albumului. Fă loc (șterge fișiere sau aplicații) și încearcă din nou.',
    'err.storage_blocked': 'Browserul nu lasă Albumist să păstreze date. Ieși din modul privat sau permite datele site-ului.',

    'home.title': 'Albumele mele',
    'home.count': { one: 'Un album', few: '{n} albume', other: '{n} de albume' },
    'home.new': 'Album nou',
    'home.welcome_title': 'Fă un album din pozele din telefon',
    'home.welcome_lead': 'Alegi cum arată albumul, adaugi pozele, iar Albumist le așază în ordinea în care s-au întâmplat. Tu muți ce vrei, apoi trimiți fișierele la tipărit.',
    'home.step1': 'Alege cum arată albumul',
    'home.step2': 'Adaugă pozele din galerie',
    'home.step3': 'Aranjează, apoi exportă pentru tipar',
    'home.new_first': 'Fă primul album',
    'home.privacy': 'Pozele rămân pe telefonul tău. Albumist nu le modifică și nu le trimite nicăieri.',
    'home.card_photos': { one: '{placed} din 1 poză în album', few: '{placed} din {n} poze în album', other: '{placed} din {n} de poze în album' },
    'home.card_empty': 'Nicio poză încă',
    'home.updated': 'modificat {when}',
    'home.actions': 'Mai multe pentru „{name}”',
    'home.open': 'Deschide albumul',
    'home.add': 'Adaugă poze',
    'home.delete': 'Șterge albumul',
    'home.delete_title': 'Ștergi albumul?',
    'home.delete_text': 'Albumul „{name}” și copiile pozelor făcute pentru el dispar din Albumist. Pozele din galeria telefonului rămân neatinse.',
    'home.delete_ok': 'Șterge albumul',
    'home.deleted': 'Am șters albumul „{name}”.',
    'home.load_error': 'Nu am putut încărca albumele',
    'home.shared_title': { one: 'Ai primit o poză', few: 'Ai primit {n} poze', other: 'Ai primit {n} de poze' },
    'home.shared_text': { one: 'Atinge albumul în care o pui sau fă unul nou.', other: 'Atinge albumul în care le pui sau fă unul nou.' },

    'wiz.title': 'Album nou',
    'wiz.step_of': 'Pasul {n} din {total}',
    'wiz.step1': 'Numele',
    'wiz.step2': 'Formatul',
    'wiz.step3': 'Pozele',
    'wiz.s1_title': 'Ce album facem?',
    'wiz.s1_lead': 'Dă-i un nume. La pasul următor alegi cum arată, iar la sfârșit adaugi pozele.',
    'wiz.name': 'Numele albumului',
    'wiz.name_ph': 'de exemplu: Vara la mare',
    'wiz.name_required': 'Scrie un nume pentru album.',
    'wiz.s2_title': 'Cum arată albumul?',
    'wiz.s2_lead': 'Alege un model. Desenul arată o pagină exact cum va ieși; poți schimba și mai târziu.',
    'wiz.tab_preset': 'Modele gata făcute',
    'wiz.tab_standard': 'Mărimi standard',
    'wiz.groups': 'Feluri de albume',
    'wiz.create': 'Fă albumul',
    'wiz.creating': 'Fac albumul…',
    'wiz.pick_format': 'Alege un format ca să continui.',
    'wiz.formats_error': 'Nu am putut încărca formatele de album',
    'wiz.create_error': 'Nu am putut face albumul',

    'fmt.kind_pockets': 'Album cu poze tipărite',
    'fmt.kind_photobook': 'Fotocarte',
    'fmt.kind_screen': 'Album digital',
    'fmt.kind_prints': 'Poze printate separat',
    'fmt.kind': 'Felul albumului',
    'fmt.kind_sub_pockets': 'Cu buzunare, de lipit sau poze separate',
    'fmt.kind_sub_photobook': 'Pagini tipărite, legate ca o carte',
    'fmt.kind_sub_screen': 'Tabletă, ramă foto, TV',
    'fmt.per_page': { one: 'o poză pe pagină', few: '{n} poze pe pagină', other: '{n} de poze pe pagină' },
    'fmt.follow_photo': 'Fiecare poză se tipărește separat, verticală sau orizontală ca ea',
    'fmt.photos': { one: 'o poză', few: '{n} poze', other: '{n} de poze' },
    'fmt.sides': { one: 'o pagină', few: '{n} pagini', other: '{n} de pagini' },
    'fmt.capacity': 'Câte poze încap în album',
    'fmt.size': 'Mărimea',
    'fmt.size_hint_pockets': 'Cu o poză pe pagină, e chiar mărimea pozei tipărite.',
    'fmt.size_hint_photobook': 'Mărimea unei pagini tipărite.',
    'fmt.size_hint_screen': 'Mărimea ecranului, în pixeli.',
    'fmt.orientation': 'Așezarea paginii',
    'fmt.or_portrait': 'Verticală',
    'fmt.or_landscape': 'Orizontală',
    'fmt.template': 'Cum stau pozele pe pagină',
    'fmt.template_pockets': 'Câte poze pe pagină',
    'fmt.err_format': 'Combinația aceasta nu se poate face. Încearcă altă mărime sau altă așezare.',
    'fmt.err_spacing': 'Marginea sau spațiul dintre poze e prea mare pentru pagina aceasta: pozele nu mai încap.',
    'fmt.no_sizes': 'Nu am găsit mărimi standard pentru acest fel de album. Alege un model gata făcut.',
    'presetgrp.slip-in': 'Albume cu buzunare',
    'presetgrp.glue-in': 'Albume de lipit și autoadezive',
    'presetgrp.prints': 'Poze printate separat',
    'presetgrp.photobook': 'Fotocărți',
    'presetgrp.screen': 'Ecrane',
    'presetgrp.other': 'Altele',
    'presetgrp_hint.slip-in': 'Poza tipărită intră în buzunarul ei. Cele mai cumpărate sunt primele.',
    'presetgrp_hint.glue-in': 'Pagini goale: locurile arată unde lipești fiecare poză.',
    'presetgrp_hint.prints': 'Pentru rame, cutii sau orice album: fiecare poză se tipărește separat, verticală sau orizontală, ca ea.',
    'presetgrp_hint.photobook': 'Fiecare pagină se tipărește întreagă, cu pozele așezate pe ea.',
    'presetgrp_hint.screen': 'Imagini pentru tabletă, ramă foto digitală sau televizor. Nu se tipăresc.',

    'add.title': 'Adaugă poze',
    'add.lead_first': 'Ultimul pas: adaugă pozele. Le așez în album în ordinea în care s-au întâmplat.',
    'add.lead': 'Pozele noi intră în album după data lor.',
    'add.batch_hint': 'Alege cam 100 de poze odată. Poți reveni de câte ori vrei.',
    'add.batch_hint_apk': 'Poți reveni de câte ori vrei: pozele deja în album nu intră de două ori.',
    'add.gallery': 'Din galerie / Google Photos',
    'add.gallery_sub': 'Pozele din telefon, inclusiv cele din Google Photos sau iCloud',
    'add.gallery_sub_apk': 'Una câte una, cel mult 100 odată, inclusiv cele aflate doar în Google Photos',
    'add.files': 'Din fișiere / Drive / OneDrive / WhatsApp',
    'add.files_sub': 'Fișiere din Drive, OneDrive, Descărcări sau folderul WhatsApp',
    'add.share': 'Din altă aplicație, cu Partajează',
    'add.share_sub': 'În Google Photos, Galerie sau WhatsApp alege pozele, apasă Partajează, apoi Albumist.',
    'add.share_install': 'Albumist apare în lista de partajare după ce îl instalezi pe ecranul de pornire.',
    'add.quality_note': 'Albumist păstrează în telefon o copie a fiecărei poze, de cel mult 3000 de pixeli, ca albumul să meargă și după repornire. Pozele ies clare la tipar până la 20×30 cm; pentru pagini de fotocarte mai mari, aplicația de calculator păstrează mai multe detalii.',
    'add.quality_note_apk': 'Pozele alese din Galerie rămân unde sunt: albumul păstrează doar o miniatură și deschide originalul la export. Nu le șterge de pe telefon până nu exporți albumul. Din pozele trimise cu Partajează sau alese una câte una, Albumist păstrează o copie de cel mult 3000 de pixeli. Toate ies clare la tipar până la 20×30 cm; pentru pagini de fotocarte mai mari, aplicația de calculator păstrează mai multe detalii.',
    'add.shared_banner': { one: 'Ai primit o poză prin Partajare.', few: 'Ai primit {n} poze prin Partajare.', other: 'Ai primit {n} de poze prin Partajare.' },
    'add.shared_add': { one: 'Adaug-o în acest album', other: 'Adaugă-le în acest album' },
    'add.importing': 'Adaug pozele…',
    'add.progress': '{done} din {total}',
    'add.keep_on': 'Ține ecranul aprins până termin. Le salvez câte 50 odată.',
    'add.big_pick': { one: 'Ai ales o poză.', few: 'Ai ales {n} poze; durează puțin mai mult.', other: 'Ai ales {n} de poze; durează puțin mai mult.' },
    'add.done_title': { zero: 'Nicio poză nouă', one: 'Am adăugat o poză', few: 'Am adăugat {n} poze', other: 'Am adăugat {n} de poze' },
    'add.restored': { one: 'O poză din album a fost refăcută.', few: '{n} poze din album au fost refăcute.', other: '{n} de poze din album au fost refăcute.' },
    'add.dups': { one: 'Una era deja în album.', few: '{n} erau deja în album.', other: '{n} erau deja în album.' },
    'add.undecodable': { one: 'Una nu se poate deschide pe acest telefon (de obicei HEIC): apare în album cu data ei, dar nu intră la export.', few: '{n} nu se pot deschide pe acest telefon (de obicei HEIC): apar în album cu data lor, dar nu intră la export.', other: '{n} nu se pot deschide pe acest telefon (de obicei HEIC): apar în album cu data lor, dar nu intră la export.' },
    'add.undecodable_hint': 'Exportă-le ca JPG din Google Photos sau din Fișiere, ori fă albumul în Albumist pe calculator.',
    'add.not_added': { one: 'Un fișier nu a fost adăugat:', few: '{n} fișiere nu au fost adăugate:', other: '{n} de fișiere nu au fost adăugate:' },
    'add.not_added_more': { one: 'și încă unul.', few: 'și încă {n}.', other: 'și încă {n}.' },
    'add.done_toast': { zero: 'Nicio poză nouă în „{name}”.', one: 'Am adăugat o poză în „{name}”.', few: 'Am adăugat {n} poze în „{name}”.', other: 'Am adăugat {n} de poze în „{name}”.' },
    'add.left_toast': { one: 'Una nu a putut fi adăugată.', few: '{n} nu au putut fi adăugate.', other: '{n} nu au putut fi adăugate.' },
    'add.busy': 'Încă adaug poze în „{name}”. Așteaptă să termin, apoi alege din nou.',
    'add.open': 'Deschide albumul',
    'add.more': 'Adaugă mai multe',
    'add.error': 'Nu am putut adăuga pozele',
    'add.error_partial': 'Pozele adăugate până aici au rămas în album.',
    'add.not_found': 'Albumul acesta nu mai există',
    'add.not_found_text': 'Poate l-ai șters. Alege alt album sau fă unul nou.',
    'add.load_error': 'Nu am putut deschide albumul',
  },
  en: {
    'app.title': 'Albumist',
    'app.loading': 'Loading…',
    'common.back': 'Back',
    'common.cancel': 'Cancel',
    'common.close': 'Close',
    'common.retry': 'Try again',
    'common.more': 'More',
    'common.continue': 'Continue',
    'lang.switch': 'Română',
    'lang.switch_label': 'Schimbă în română',

    'route.error_title': 'This screen did not open',
    'route.error_text': 'Reload the app. If it happens again, open Albumist once with the internet on so it can update.',
    'route.reload': 'Reload',
    'route.home': 'Back to albums',

    'err.generic': 'Something went wrong. Please try again.',
    'err.storage_full': 'The phone has no room left for the album’s photos. Free some space (delete files or apps) and try again.',
    'err.storage_blocked': 'The browser does not let Albumist keep data. Leave private mode or allow site data.',

    'home.title': 'My albums',
    'home.count': { one: 'One album', other: '{n} albums' },
    'home.new': 'New album',
    'home.welcome_title': 'Turn the photos on your phone into an album',
    'home.welcome_lead': 'Pick how the album looks, add your photos, and Albumist lays them out in the order they happened. Move whatever you like, then send the files to print.',
    'home.step1': 'Pick how the album looks',
    'home.step2': 'Add photos from your gallery',
    'home.step3': 'Arrange, then export for print',
    'home.new_first': 'Make your first album',
    'home.privacy': 'Your photos stay on your phone. Albumist never changes them or sends them anywhere.',
    'home.card_photos': { one: '{placed} of 1 photo in the album', other: '{placed} of {n} photos in the album' },
    'home.card_empty': 'No photos yet',
    'home.updated': 'edited {when}',
    'home.actions': 'More for “{name}”',
    'home.open': 'Open album',
    'home.add': 'Add photos',
    'home.delete': 'Delete album',
    'home.delete_title': 'Delete this album?',
    'home.delete_text': 'The album “{name}” and the copies of its photos are removed from Albumist. The photos in your phone’s gallery stay untouched.',
    'home.delete_ok': 'Delete album',
    'home.deleted': 'Deleted the album “{name}”.',
    'home.load_error': 'Could not load your albums',
    'home.shared_title': { one: 'You received a photo', other: 'You received {n} photos' },
    'home.shared_text': { one: 'Tap the album to put it in, or make a new one.', other: 'Tap the album to put them in, or make a new one.' },

    'wiz.title': 'New album',
    'wiz.step_of': 'Step {n} of {total}',
    'wiz.step1': 'Name',
    'wiz.step2': 'Format',
    'wiz.step3': 'Photos',
    'wiz.s1_title': 'What album are we making?',
    'wiz.s1_lead': 'Give it a name. Next you pick how it looks, and at the end you add the photos.',
    'wiz.name': 'Album name',
    'wiz.name_ph': 'for example: Summer by the sea',
    'wiz.name_required': 'Type a name for the album.',
    'wiz.s2_title': 'How should the album look?',
    'wiz.s2_lead': 'Pick a model. The drawing shows one page exactly as it will come out; you can change it later.',
    'wiz.tab_preset': 'Ready-made models',
    'wiz.tab_standard': 'Standard sizes',
    'wiz.groups': 'Kinds of albums',
    'wiz.create': 'Make the album',
    'wiz.creating': 'Making the album…',
    'wiz.pick_format': 'Pick a format to continue.',
    'wiz.formats_error': 'Could not load the album formats',
    'wiz.create_error': 'Could not make the album',

    'fmt.kind_pockets': 'Album of prints',
    'fmt.kind_photobook': 'Photobook',
    'fmt.kind_screen': 'Digital album',
    'fmt.kind_prints': 'Single prints',
    'fmt.kind': 'Kind of album',
    'fmt.kind_sub_pockets': 'Slip-in, glue-in or loose prints',
    'fmt.kind_sub_photobook': 'Printed pages, bound like a book',
    'fmt.kind_sub_screen': 'Tablet, photo frame, TV',
    'fmt.per_page': { one: '1 photo per page', other: '{n} photos per page' },
    'fmt.follow_photo': 'Each photo is printed on its own, portrait or landscape like the photo',
    'fmt.photos': { one: '1 photo', other: '{n} photos' },
    'fmt.sides': { one: '1 page', other: '{n} pages' },
    'fmt.capacity': 'How many photos the album holds',
    'fmt.size': 'Size',
    'fmt.size_hint_pockets': 'With one photo per page, this is the size of the print itself.',
    'fmt.size_hint_photobook': 'The size of one printed page.',
    'fmt.size_hint_screen': 'The screen size, in pixels.',
    'fmt.orientation': 'Page orientation',
    'fmt.or_portrait': 'Portrait',
    'fmt.or_landscape': 'Landscape',
    'fmt.template': 'How the photos sit on the page',
    'fmt.template_pockets': 'Photos per page',
    'fmt.err_format': 'This combination cannot be made. Try another size or orientation.',
    'fmt.err_spacing': 'The margin or the gap is too big for this page: the photos no longer fit.',
    'fmt.no_sizes': 'No standard sizes for this kind of album. Pick a ready-made model.',
    'presetgrp.slip-in': 'Slip-in albums',
    'presetgrp.glue-in': 'Glue-in and self-adhesive albums',
    'presetgrp.prints': 'Single prints',
    'presetgrp.photobook': 'Photobooks',
    'presetgrp.screen': 'Screens',
    'presetgrp.other': 'Other',
    'presetgrp_hint.slip-in': 'Each print slides into its pocket. The most bought come first.',
    'presetgrp_hint.glue-in': 'Blank pages: the slots show where each print goes.',
    'presetgrp_hint.prints': 'For frames, boxes or any album: each photo is printed on its own, portrait or landscape like the photo.',
    'presetgrp_hint.photobook': 'Each page is printed whole, with the photos laid out on it.',
    'presetgrp_hint.screen': 'Images for a tablet, a digital photo frame or a TV. Not printed.',

    'add.title': 'Add photos',
    'add.lead_first': 'Last step: add your photos. I lay them out in the order they happened.',
    'add.lead': 'New photos go into the album by their date.',
    'add.batch_hint': 'Pick about 100 photos at a time. You can come back as often as you like.',
    'add.batch_hint_apk': 'You can come back as often as you like: photos already in the album are not added twice.',
    'add.gallery': 'From the gallery / Google Photos',
    'add.gallery_sub': 'Photos on the phone, including Google Photos or iCloud',
    'add.gallery_sub_apk': 'One by one, at most 100 at a time, including those only in Google Photos',
    'add.files': 'From files / Drive / OneDrive / WhatsApp',
    'add.files_sub': 'Files from Drive, OneDrive, Downloads or the WhatsApp folder',
    'add.share': 'From another app, with Share',
    'add.share_sub': 'In Google Photos, Gallery or WhatsApp, select the photos, tap Share, then Albumist.',
    'add.share_install': 'Albumist shows up in the share list once you install it on your home screen.',
    'add.quality_note': 'Albumist keeps a copy of each photo on the phone, at most 3000 pixels, so the album still works after a restart. Prints up to 20×30 cm come out sharp; for larger photobook pages the computer app keeps more detail.',
    'add.quality_note_apk': 'Photos chosen in the Gallery stay where they are: the album keeps only a thumbnail and opens the original for the export. Do not delete them from the phone until you have exported the album. Of photos sent with Share or picked one by one, Albumist keeps a copy of at most 3000 pixels. All of them print sharp up to 20×30 cm; for larger photobook pages the computer app keeps more detail.',
    'add.shared_banner': { one: 'You received a photo through Share.', other: 'You received {n} photos through Share.' },
    'add.shared_add': { one: 'Add it to this album', other: 'Add them to this album' },
    'add.importing': 'Adding your photos…',
    'add.progress': '{done} of {total}',
    'add.keep_on': 'Keep the screen on until I finish. I save them 50 at a time.',
    'add.big_pick': { one: 'You picked 1 photo.', other: 'You picked {n} photos; this takes a little longer.' },
    'add.done_title': { zero: 'No new photos', one: 'Added 1 photo', other: 'Added {n} photos' },
    'add.restored': { one: 'Restored 1 photo of the album.', other: 'Restored {n} photos of the album.' },
    'add.dups': { one: 'One was already in the album.', other: '{n} were already in the album.' },
    'add.undecodable': { one: 'One cannot be opened on this phone (usually HEIC): it shows in the album with its date but is left out of the export.', other: '{n} cannot be opened on this phone (usually HEIC): they show in the album with their dates but are left out of the export.' },
    'add.undecodable_hint': 'Export them as JPG from Google Photos or Files, or make the album in Albumist on the computer.',
    'add.not_added': { one: 'One file was not added:', other: '{n} files were not added:' },
    'add.not_added_more': { one: 'and one more.', other: 'and {n} more.' },
    'add.done_toast': { zero: 'No new photos in “{name}”.', one: 'Added 1 photo to “{name}”.', other: 'Added {n} photos to “{name}”.' },
    'add.left_toast': { one: '1 could not be added.', other: '{n} could not be added.' },
    'add.busy': 'Still adding photos to “{name}”. Wait until I finish, then pick again.',
    'add.open': 'Open album',
    'add.more': 'Add more',
    'add.error': 'Could not add the photos',
    'add.error_partial': 'The photos added so far stay in the album.',
    'add.not_found': 'This album no longer exists',
    'add.not_found_text': 'Maybe you deleted it. Pick another album or make a new one.',
    'add.load_error': 'Could not open the album',
  },
};

let lang = 'ro';

export function setLang(l) { lang = STRINGS[l] ? l : 'ro'; }
export function getLang() { return lang; }
export function hasKey(key) { return key in STRINGS[lang] || key in STRINGS.ro; }

/**
 * Add the strings of a screen module (editor, export, video): {ro: {...}, en: {...}}. Keys already defined win,
 * and a value must be a string or a plural set of strings; anything else is refused with a warning.
 */
export function registerStrings(extra) {
  if (!extra || typeof extra !== 'object') return;
  for (const l of LANGS) {
    const add = extra[l];
    if (!add || typeof add !== 'object') continue;
    for (const [k, v] of Object.entries(add)) {
      if (k in STRINGS[l]) continue;
      const ok = typeof v === 'string' || (v && typeof v === 'object' && Object.values(v).every((x) => typeof x === 'string'));
      if (!ok) { console.warn('[albumist] refused string', l, k); continue; }
      STRINGS[l][k] = v;
    }
  }
}

/** The plural form for n: Romanian one / few (0, and 1-19 after the hundreds) / other ("de"); English one / other. */
export function pluralForm(n, l = lang) {
  if (l === 'ro') {
    if (n === 1) return 'one';
    const m = Math.abs(n) % 100;
    return n === 0 || (m >= 1 && m <= 19) ? 'few' : 'other';
  }
  return n === 1 ? 'one' : 'other';
}

function locale() { return lang === 'en' ? 'en-GB' : 'ro-RO'; }

/** A count formatted for the language ("1.250" in Romanian, "1,250" in English). */
export function nf(n) { return new Intl.NumberFormat(locale()).format(n); }

function fmtParam(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return nf(v);
  return v === null || v === undefined ? '' : String(v);
}

export function t(key, params = {}) {
  let s = STRINGS[lang][key];
  if (s === undefined) s = STRINGS.ro[key];
  if (s === undefined) {
    console.warn('[albumist] missing string', key);
    return key;
  }
  if (typeof s === 'object') {
    const n = Number(params.n);
    s = (n === 0 && s.zero) || s[pluralForm(n)] || s.other || s.few || s.one;
  }
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in params ? fmtParam(params[k]) : m));
}

const UNITS = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];

/**
 * "acum 3 zile" / "3 days ago" for an absolute timestamp the app wrote itself (ISO with a zone, or epoch ms).
 * Photo dates never come through here: they are naive local tuples (spec §5).
 */
export function relTime(when, now = Date.now()) {
  const ms = typeof when === 'number' ? when : Date.parse(String(when || ''));
  if (!Number.isFinite(ms)) return '';
  const secs = Math.round((ms - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' });
  for (const [unit, size] of UNITS) {
    if (Math.abs(secs) >= size) return rtf.format(Math.trunc(secs / size), unit);
  }
  return rtf.format(0, 'minute');
}
