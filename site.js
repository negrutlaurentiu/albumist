/* Albumist site: the shared copy (RO + EN) and the behaviour of every page (index.html, telefon.html, cloud.html,
   privacy.html).
   Vanilla JS, no dependencies, no network calls beyond a same-origin check of the local download files.
   DOM is built with createElement/textContent only.
   The Romanian copy is also written in the pages, so they are whole without JavaScript (app/tests/test_site.py checks
   that both say the same). Long texts (the install and cloud guides, the privacy policy) are only in the pages, once
   per language, in elements marked data-tr and lang="ro" / lang="en"; styles.css shows the ones in the language of <html>.
   Scroll animations are CSS (styles.css, "Motion"); scrubScroll() below plays the same ones by hand in browsers
   without scroll timelines. */
'use strict';

/* ---------- Release ---------- */

// The version the site offers, one line per platform. Every download address and every version in the copy ({mac},
// {android}, {win}) is built from these; the no-JavaScript hrefs and texts in the pages must agree (test_site.py).
const VERSION = '0.6.0';            // macOS and Android, released together by packaging/release_local.sh
const WINDOWS_VERSION = '0.5.0';    // built on a Windows PC, so its release can be an older one
const downloadsOf = (version) => `https://github.com/negrutlaurentiu/albumist/releases/download/v${version}/`;

const RELEASE = {
  version: VERSION,
  versions: { mac: VERSION, android: VERSION, win: WINDOWS_VERSION },
  files: {
    // site/serve.sh serves site/ only; packaging/build_mac.sh and build_windows.ps1 copy the builds here
    mac: `downloads/Albumist-${VERSION}-mac.dmg`,
    win: `downloads/Albumist-${WINDOWS_VERSION}-setup.exe`,
  },
  // The published builds (GitHub Releases), used when the site is not served from this computer
  // (GitHub Pages: https://negrutlaurentiu.github.io/albumist/).
  published: {
    mac: `${downloadsOf(VERSION)}Albumist-${VERSION}-mac.dmg`,
    win: `${downloadsOf(WINDOWS_VERSION)}Albumist-${WINDOWS_VERSION}-setup.exe`,
  },
  // The Android APK (mobile/android/: a native WebView shell with the phone app's files bundled inside, so it works
  // offline from the first launch), attached to the same release by packaging/release_local.sh.
  apk: `${downloadsOf(VERSION)}Albumist-android.apk`,
  // false shows every APK link as "coming soon" with a note instead of GitHub's 404 page, for a release without an
  // APK. A static flag on purpose: asking GitHub at run time would be a third-party request from every visitor.
  apkReady: true,
};

/* The phone app (mobile/app/), published next to the site as app/ by packaging/publish_site.sh. Pages link to it
   relatively; the QR code (assets/qr-app.svg) carries the full address. */
const PHONE_APP = {
  path: 'app/',
  url: 'https://negrutlaurentiu.github.io/albumist/app/',
};
const PHONES = ['android', 'iphone', 'ipad'];

/* ---------- The shelf: albums drawn from their real geometry ----------
   The same numbers (mm) as PRESETS in app/albumist/formats.py; app/tests/test_formats.py checks it. FORMATS[0] is also
   the album on the table at the top of the home page (its pockets are placed in styles.css, .pk and .s1 to .s10). */
const FORMATS = [
  { id: 'pockets-10x15-2v3h', kind: 'pockets', page: { w: 270, h: 330 }, slots: [
    { x: 7.5, y: 12.5, w: 100, h: 150 }, { x: 7.5, y: 167.5, w: 100, h: 150 },
    { x: 112.5, y: 10, w: 150, h: 100 }, { x: 112.5, y: 115, w: 150, h: 100 }, { x: 112.5, y: 220, w: 150, h: 100 },
  ] },
  { id: 'pockets-10x15-2h-memo', kind: 'pockets', page: { w: 225, h: 220 }, slots: [
    { x: 67, y: 6, w: 150, h: 100 }, { x: 67, y: 114, w: 150, h: 100 },
  ] },
  { id: 'pockets-glue-30x30-4', kind: 'pockets', page: { w: 300, h: 300 }, slots: [
    { x: 20, y: 20, w: 150, h: 100 }, { x: 180, y: 20, w: 100, h: 150 },
    { x: 130, y: 180, w: 150, h: 100 }, { x: 20, y: 130, w: 100, h: 150 },
  ] },
  { id: 'pockets-13x18-1v', kind: 'pockets', page: { w: 145, h: 195 }, slots: [
    { x: 7.5, y: 7.5, w: 130, h: 180 },
  ] },
  { id: 'photobook-21x21-4', kind: 'photobook', page: { w: 210, h: 210 }, slots: [
    { x: 8, y: 8, w: 95, h: 95 }, { x: 107, y: 8, w: 95, h: 95 },
    { x: 8, y: 107, w: 95, h: 95 }, { x: 107, y: 107, w: 95, h: 95 },
  ] },
  { id: 'photobook-30x20-1', kind: 'photobook', page: { w: 300, h: 200 }, slots: [
    { x: 0, y: 0, w: 300, h: 200 },
  ] },
];
/* Screen albums (SPEC 11.2): pixels, the same numbers as the screen presets in formats.py. A screen has no print size,
   so it is drawn at a nominal physical size (mm) that keeps its shape next to the printed pages. */
const SCREENS = [
  { id: 'screen-frame-1280x800-1', device: 'frame', px: { w: 1280, h: 800 }, mm: { w: 217, h: 136 } },
];
// The photo in each slot, by the start of its file name (PHOTOS). The frame shows two, one after the other.
const SHELF_PHOTOS = {
  'pockets-10x15-2v3h': ['21', '13', '08', '26', '17'],
  'pockets-10x15-2h-memo': ['06', '07'],
  'pockets-glue-30x30-4': ['18', '11', '19', '24'],
  'pockets-13x18-1v': ['03'],
  'photobook-21x21-4': ['16', '12', '10', '22'],
  'photobook-30x20-1': ['27'],
  'screen-frame-1280x800-1': ['29', '28'],
};

/* ---------- Photos built by script (photos/CREDITS.md has the authors) ---------- */

const PHOTOS = {
  '03': '03-pasi-pe-plaja', '04': '04-pepene-pe-prosop', '05': '05-ponton-cu-mama', '06': '06-doi-pe-creasta',
  '07': '07-casa-din-pestera', '08': '08-rosii-din-gradina', '10': '10-drum-prafuit', '11': '11-duba-la-apus',
  '12': '12-tort-cu-lumanari', '13': '13-tort-de-ciocolata', '14': '14-cadouri-sub-brad', '16': '16-cos-de-picnic',
  '17': '17-masa-cu-prieteni', '18': '18-bicicleta-in-flori', '19': '19-tricicleta-rosie', '21': '21-la-carusel',
  '22': '22-copil-in-padure', '24': '24-sub-magnolie', '25': '25-doi-in-zapada', '26': '26-cinci-in-frunze',
  '27': '27-pantofi-de-nunta', '28': '28-dans-pe-iarba', '29': '29-doi-la-apus',
};

/* ---------- The piles of the Android Gallery ----------
   Ten prints; every view puts the same ten in other piles. Names, days and counts are an example (the page says so). */
const PILE_PRINTS = [
  { id: '05', shape: 'wide' }, { id: '29', shape: 'wide' }, { id: '04', shape: 'wide' }, { id: '25', shape: 'wide' },
  { id: '14', shape: 'tall' }, { id: '10', shape: 'wide' }, { id: '07', shape: 'wide' }, { id: '06', shape: 'wide' },
  { id: '16', shape: 'square' }, { id: '17', shape: 'wide' },
];
const PILE_VIEWS = {
  events: [
    { ro: ['Neptun', '12-18 iulie 2025', '214 poze'], en: ['Neptun', '12-18 July 2025', '214 photos'], prints: ['04', '05', '29'] },
    { ro: ['Crăciun', '24-26 dec. 2024', '132 de poze'], en: ['Christmas', '24-26 Dec 2024', '132 photos'], prints: ['25', '14'] },
    { ro: ['Bran', '4-5 oct. 2025', '88 de poze'], en: ['Bran', '4-5 Oct 2025', '88 photos'], prints: ['10', '07', '06'] },
    { ro: ['Paște', '19-21 apr. 2025', '61 de poze'], en: ['Easter', '19-21 Apr 2025', '61 photos'], prints: ['16', '17'] },
  ],
  places: [
    { ro: ['Cluj-Napoca', '', '1.902 poze'], en: ['Cluj-Napoca', '', '1,902 photos'], prints: ['17', '14', '16'] },
    { ro: ['Neptun', '', '214 poze'], en: ['Neptun', '', '214 photos'], prints: ['29', '04', '05'] },
    { ro: ['Bran', '', '88 de poze'], en: ['Bran', '', '88 photos'], prints: ['06', '10', '07'] },
    { ro: ['Sibiu', '', '57 de poze'], en: ['Sibiu', '', '57 photos'], prints: ['25'] },
  ],
  dates: [
    { ro: ['Octombrie 2025', '', '143 de poze'], en: ['October 2025', '', '143 photos'], prints: ['07', '10', '06'] },
    { ro: ['Iulie 2025', '', '268 de poze'], en: ['July 2025', '', '268 photos'], prints: ['05', '29', '04'] },
    { ro: ['Aprilie 2025', '', '97 de poze'], en: ['April 2025', '', '97 photos'], prints: ['17', '16'] },
    { ro: ['Decembrie 2024', '', '301 poze'], en: ['December 2024', '', '301 photos'], prints: ['14', '25'] },
  ],
  folders: [
    { ro: ['Camera', '', '2.318 poze'], en: ['Camera', '', '2,318 photos'], prints: ['16', '29', '07', '14'] },
    { ro: ['WhatsApp Images', '', '640 de poze'], en: ['WhatsApp Images', '', '640 photos'], prints: ['25', '17'] },
    { ro: ['De la Ana', '', '75 de poze'], en: ['From Ana', '', '75 photos'], prints: ['04', '05'] },
    { ro: ['Drumeții', '', '119 poze'], en: ['Hikes', '', '119 photos'], prints: ['10', '06'] },
  ],
};
// Where the prints lie before they are gathered: x and y as parts of the board, then degrees. Fixed, so every visit
// starts with the same mess.
const PILE_MESS = [[.1, .4, -14], [.33, .68, 9], [.58, .34, 17], [.82, .6, -8], [.2, .8, 21], [.47, .46, -19], [.7, .8, 6],
  [.9, .34, 13], [.36, .3, 11], [.64, .6, -12]];

/* ---------- Copy ---------- */

const STRINGS = {
  ro: {
    'meta.title': 'Albumist: scoate pozele din telefon și pune-le într-un album',
    'meta.description': 'Albumist pune pozele din telefon sau din calculator în ordinea zilelor, pe paginile unui album: de printat, pentru tabletă sau ramă foto, ori ca film MP4. Pentru Android, iPhone, Mac și Windows. Gratuit și fără cont.',

    'nav.skip': 'Sari la conținut',
    'nav.label': 'Secțiuni',
    'nav.gallery': 'Alegi pozele',
    'nav.dates': 'Data lor',
    'nav.formats': 'Formate',
    'nav.faq': 'Întrebări',
    'nav.phone': 'Pe telefon',
    'nav.cloud': 'Poze din cloud',
    'nav.privacy': 'Confidențialitate',
    'nav.download': 'Descarcă',
    'lang.label': 'Limba site-ului',

    'hero.title': 'Scoate pozele din telefon.',
    'hero.lead': 'Albumist le pune în ordine pe pagini de album, gata de printat. E\u00a0gratuit, nu cere cont, iar pozele rămân la tine.',
    'hero.dlAny': 'Descarcă Albumist',
    'hero.dlAndroid': 'Descarcă pentru Android',
    'hero.dlMac': 'Descarcă pentru Mac',
    'hero.dlWin': 'Descarcă pentru Windows',
    'hero.openIphone': 'Deschide pe iPhone',
    'hero.openIpad': 'Deschide pe iPad',
    'hero.openApp': 'Deschide Albumist',
    'hero.openBrowser': 'Deschide în browser',
    'hero.fineAny': 'Pentru Android, iPhone, Mac și Windows.',
    'hero.fineAndroid': 'Fișier APK, Android 8 sau mai nou. Versiunea {android}.',
    'hero.fineMac': 'macOS 14 sau mai nou, cip M1 sau mai nou. Versiunea {mac}.',
    'hero.fineWin': 'Windows 10 sau 11, pe 64 de biți. Versiunea {win}.',
    'hero.phoneFine': 'Fără magazin de aplicații. iOS 16.4 sau mai nou.',
    'hero.guideAndroid': 'Cum îl instalezi',
    'hero.guideIos': 'Cum îl pui pe ecranul principal',
    'hero.othersAndroid': 'Mac, Windows, iPhone',
    'hero.othersIos': 'Android, Mac, Windows',
    'hero.othersMac': 'Android, Windows, iPhone',
    'hero.othersWin': 'Android, Mac, iPhone',
    'hero.missing': 'Descărcarea pentru {os} nu este încă disponibilă. Revino în curând.',

    'platforms.soon': 'în curând',
    'apk.missing': 'Fișierul APK pentru Android nu este încă publicat. Până atunci, instalează Albumist din Chrome.',
    'apk.missingLink': 'Cum se instalează din Chrome',
    'apk.download': 'Descarcă APK-ul',
    'apk.version': 'Versiunea {android}, Android 8 sau mai nou.',

    'album.title': 'Pune-le într-\u2060un album.',
    'album.text': 'Fiecare își găsește locul, în ordinea zilelor. Cele verticale merg în buzunare verticale, cele orizontale în buzunare orizontale. Apoi muți, rotești sau scoți ce vrei.',
    'album.cover': 'Anul nostru',

    'gallery.sea': 'Iulie',
    'gallery.title': 'Alegi toată vacanța dintr-\u2060o atingere.',
    'gallery.text': 'Ai mii de poze în telefon și nu le bifezi una câte una. Aplicația de Android le strânge singură în teancuri: după eveniment, loc, dată sau folder. Atingi teancul și ai ales tot ce e în el.',
    'gallery.views': 'Cum sunt grupate pozele',
    'gallery.events': 'Evenimente',
    'gallery.places': 'Locuri',
    'gallery.dates': 'Date',
    'gallery.folders': 'Foldere',
    'gallery.tap': 'Atinge un teanc.',
    'gallery.picked': 'Ai ales {count} dintr-\u2060o atingere.',
    'gallery.cloud': 'Pozele aflate doar în Google Photos nu apar în teancuri. Pe acelea le alegi din lista de poze a telefonului, care le arată și pe ele.',
    'gallery.note': 'Locurile, datele și numerele sunt un exemplu. Galeria e în aplicația de Android.',

    'dates.title': 'Pe spate scrie când a fost.',
    'dates.text': 'Albumist caută data fiecărei poze peste tot unde poate fi scrisă. Dacă e doar aproximativă, îți spune.',
    'dates.d1': '14 iulie 2024, 20:52',
    'dates.s1': 'scrisă în poză de aparat (EXIF)',
    'dates.d2': '15 decembrie 2024',
    'dates.s2': 'citită din numele fișierului,',
    'dates.d3': 'iulie 2019',
    'dates.s3': 'citită din numele folderului,',
    'dates.d4': '2 noiembrie 2022',
    'dates.s4': 'găsită în fișierul .json de la Google Takeout',
    'dates.clock': 'În aplicația de calculator pui mai multe foldere în același album. Dacă ceasul aparatului a fost greșit, spui data corectă a unei poze, iar celelalte din folder se mută cu aceeași diferență. Fișierele tale nu se schimbă.',

    'formats.title': 'Se potrivește cu albumul de pe raft.',
    'formats.text': '34 de formate gata făcute, după albumele care se vând în România, sau mărimea ta. Desenate la aceeași scară.',
    'fmt.pockets-10x15-2v3h': '10×15, 500 de poze',
    'fmt.pockets-10x15-2v3h.note': '5 pe pagină, în buzunare',
    'fmt.pockets-10x15-2h-memo': '10×15 cu memo',
    'fmt.pockets-10x15-2h-memo.note': '2 pe pagină și loc de scris',
    'fmt.pockets-glue-30x30-4': 'De lipit, 30×30',
    'fmt.pockets-glue-30x30-4.note': '4 poze în morișcă',
    'fmt.pockets-13x18-1v': 'Buzunare 13×18',
    'fmt.pockets-13x18-1v.note': 'o poză pe pagină',
    'fmt.photobook-21x21-4': 'Fotocarte 21×21',
    'fmt.photobook-21x21-4.note': '4 poze pe pagină',
    'fmt.photobook-30x20-1': 'Fotocarte 30×20',
    'fmt.photobook-30x20-1.note': 'o poză cât toată pagina',
    'fmt.screen-frame-1280x800-1': 'Ramă foto de 10,1″',
    'fmt.screen-frame-1280x800-1.note': 'imagini de 1280×800 pixeli',
    'formats.files': 'Pentru buzunare primești câte un JPEG la 300 dpi pentru fiecare loc, pentru fotocarte câte un fișier pe pagină, iar pentru ecran imagini la mărimea lui exactă.',
    'formats.sizes': 'Poze de la 9×13 la 40×60 cm, coli de la A6 la A3, tablete, rame foto și televizoare.',

    'film.card': 'Anul nostru',
    'film.d1': '14 iulie 2025',
    'film.d2': '2 august 2025',
    'film.d3': '19 octombrie 2025',
    'film.d4': '4 octombrie 2025',
    'film.d5': '25 decembrie 2025',
    'film.title': 'Și un film MP4',
    'film.text': 'Pozele trec una în alta și se apropie încet, cu data pe fiecare și un titlu la început. Până la 4K pe calculator.',

    'dl.title': 'Plicul tău e gata.',
    'dl.text': 'Pozele nu pleacă nicăieri. Aplicația de Android nici nu are permisiune de internet. Albumist doar citește pozele, iar ce face din ele salvează separat.',
    'dl.account': 'Cont',
    'dl.account.v': 'nu trebuie',
    'dl.internet': 'Internet',
    'dl.internet.v': 'doar la descărcare',
    'dl.code': 'Codul',
    'dl.code.v': 'la vedere, GPL-3.0',
    'dl.android.n': 'Versiunea {android}, fișier APK. Android 8 sau mai nou',
    'dl.mac.n': 'Versiunea {mac}. macOS 14 sau mai nou, cip M1 sau mai nou',
    'dl.win.n': 'Versiunea {win}. Windows 10 sau 11, pe 64 de biți',
    'dl.ios': 'Deschide pe iPhone sau iPad',
    'dl.ios.n': 'iOS 16.4 sau mai nou. În Safari: Partajează, apoi Adaugă pe ecranul principal',
    'dl.guide': 'Ghidul de instalare pe telefon',
    'dl.cloud': 'Pozele sunt în cloud? Vezi cum le aduci',
    'dl.qr': 'Scanează și deschizi Albumist pe telefon.',
    'phone.qrCaption': 'Scanează cu camera telefonului',
    'phone.qrAlt': 'Cod QR care deschide Albumist pe telefon',

    'faq.title': 'Întrebări',
    'faq.q1': 'Unde ajung pozele mele?',
    'faq.a1': 'Nicăieri. Albumist lucrează doar pe telefonul sau pe calculatorul tău: nu are cont, nu trimite nimic pe internet și nu modifică, nu redenumește și nu șterge nimic din folderul cu poze. Fișierele pentru tipar le salvează separat.',
    'faq.q2': 'Ce fișiere poate citi?',
    'faq.a2': 'JPG, PNG, HEIC (formatul pozelor de pe iPhone), WebP și TIFF. Fișierele ascunse și cele care nu sunt poze sunt ignorate, iar o poză deteriorată e sărită, fără să oprească restul.',
    'faq.q3': 'La prima pornire, sistemul nu mă lasă să deschid aplicația. Ce fac?',
    'faq.a3intro': 'Aplicația nu este încă semnată cu un certificat de dezvoltator, așa că macOS și Windows cer o confirmare la prima pornire. O faci o singură dată.',
    'faq.a3mac': 'În folderul Aplicații, dai click dreapta pe Albumist, alegi Deschide, apoi confirmi cu Deschide. Pe macOS 15 sau mai nou, după prima încercare mergi în Setări sistem, la Confidențialitate și securitate, și apeși „Deschide oricum”.',
    'faq.a3win': 'Când apare fereastra SmartScreen, apeși „Mai multe informații” (More info), apoi „Rulează oricum” (Run anyway).',
    'faq.q4': 'Pot printa acasă sau trebuie la un laborator foto?',
    'faq.a4': 'Cum vrei. Pentru albumele cu buzunare primești câte un fișier JPEG pentru fiecare poză, exact la mărimea buzunarului (de exemplu 10×15 cm), la 300 dpi, adică ce cere un laborator foto. Pentru fotocărți primești câte un fișier pe pagină. Le poți printa și acasă, pe hârtie foto de mărimea potrivită.',
    'faq.q5': 'Are nevoie de internet?',
    'faq.a5': 'Nu. Odată instalat, Albumist merge complet fără internet.',
    'faq.q9': 'Pozele mele sunt în Google Photos, iCloud sau OneDrive. Cum le aduc?',
    'faq.a9': 'Pe telefon, lista de poze a telefonului le arată și pe cele din Google Photos sau iCloud. Pe calculator, fiecare serviciu are drumul lui: Google Takeout, icloud.com, iCloud pentru Windows, aplicația Poze pe Mac, folderul OneDrive.',
    'faq.a9link': 'Ghidurile pas cu pas',

    'footer.navLabel': 'Linkuri de subsol',
    'footer.phone': 'Ghidul pentru telefon',
    'footer.code': 'Codul sursă',
    'footer.photos': 'Cine a făcut pozele',
    'footer.photosText': 'Pozele de pe site sunt exemple din domeniul public (CC0), luate de pe Wikimedia Commons. Mulțumim autorilor lor:',
    'footer.note': 'Site-ul ține minte doar limba aleasă, în browserul tău. Fără cookie-uri și fără statistici.',

    'meta.title.telefon': 'Albumist pe telefon: instalare pe Android și iPhone',
    'meta.description.telefon': 'Cum instalezi Albumist pe Android (ca APK sau din Chrome) și pe iPhone sau iPad (Adaugă pe ecranul principal). Fără cont, pozele rămân pe telefon.',
    'meta.title.cloud': 'Albumist: pozele din cloud, pas cu pas',
    'meta.description.cloud': 'Cum aduci în Albumist pozele din Google Photos, iCloud, OneDrive, Samsung Galerie și WhatsApp, fără cont nou.',
    'meta.title.privacy': 'Albumist: politica de confidențialitate',
    'meta.description.privacy': 'Albumist lucrează doar pe dispozitivul tău: nu are server, nu colectează date și nu trimite poze nicăieri.',
  },

  en: {
    'meta.title': 'Albumist: get photos off your phone and into an album',
    'meta.description': 'Albumist puts the photos from your phone or computer in date order on the pages of an album: to print, for a tablet or photo frame, or as an MP4 video. For Android, iPhone, Mac and Windows. Free, no account.',

    'nav.skip': 'Skip to content',
    'nav.label': 'Sections',
    'nav.gallery': 'Pick photos',
    'nav.dates': 'Their dates',
    'nav.formats': 'Formats',
    'nav.faq': 'Questions',
    'nav.phone': 'On your phone',
    'nav.cloud': 'Photos from the cloud',
    'nav.privacy': 'Privacy',
    'nav.download': 'Download',
    'lang.label': 'Site language',

    'hero.title': 'Get photos off your phone.',
    'hero.lead': 'Albumist puts them in order on album pages, ready to print. It is free, needs no account, and your photos stay with you.',
    'hero.dlAny': 'Download Albumist',
    'hero.dlAndroid': 'Download for Android',
    'hero.dlMac': 'Download for Mac',
    'hero.dlWin': 'Download for Windows',
    'hero.openIphone': 'Open on iPhone',
    'hero.openIpad': 'Open on iPad',
    'hero.openApp': 'Open Albumist',
    'hero.openBrowser': 'Open in the browser',
    'hero.fineAny': 'For Android, iPhone, Mac and Windows.',
    'hero.fineAndroid': 'APK file, Android 8 or later. Version {android}.',
    'hero.fineMac': 'macOS 14 or later, M1 chip or newer. Version {mac}.',
    'hero.fineWin': 'Windows 10 or 11, 64-bit. Version {win}.',
    'hero.phoneFine': 'No app store. iOS 16.4 or later.',
    'hero.guideAndroid': 'How to install it',
    'hero.guideIos': 'How to add it to your Home Screen',
    'hero.othersAndroid': 'Mac, Windows, iPhone',
    'hero.othersIos': 'Android, Mac, Windows',
    'hero.othersMac': 'Android, Windows, iPhone',
    'hero.othersWin': 'Android, Mac, iPhone',
    'hero.missing': 'The {os} download is not available yet. Check back soon.',

    'platforms.soon': 'coming soon',
    'apk.missing': 'The Android APK file is not published yet. Until then, install Albumist from Chrome.',
    'apk.missingLink': 'How to install it from Chrome',
    'apk.download': 'Download the APK',
    'apk.version': 'Version {android}, Android 8 or later.',

    'album.title': 'Put them in an album.',
    'album.text': 'Each one finds its place, in the order of the days. Portrait photos go in portrait pockets, landscape ones in landscape pockets. Then move, rotate or take out whatever you like.',
    'album.cover': 'Our year',

    'gallery.sea': 'July',
    'gallery.title': 'Pick the whole holiday with one tap.',
    'gallery.text': 'You have thousands of photos on your phone and you will not tick them one by one. The Android app gathers them into piles: by event, place, date or folder. Tap a pile and you have picked everything in it.',
    'gallery.views': 'How the photos are grouped',
    'gallery.events': 'Events',
    'gallery.places': 'Places',
    'gallery.dates': 'Dates',
    'gallery.folders': 'Folders',
    'gallery.tap': 'Tap a pile.',
    'gallery.picked': 'You picked {count} with one tap.',
    'gallery.cloud': 'Photos that are only in Google Photos do not show up in the piles. Pick those from your phone’s own photo list, which shows them too.',
    'gallery.note': 'The places, dates and numbers are an example. The Gallery is in the Android app.',

    'dates.title': 'The date is on the back.',
    'dates.text': 'Albumist looks for the date of each photo everywhere it can be written. If it is only approximate, it tells you.',
    'dates.d1': '14 July 2024, 20:52',
    'dates.s1': 'written in the photo by the camera (EXIF)',
    'dates.d2': '15 December 2024',
    'dates.s2': 'read from the file name,',
    'dates.d3': 'July 2019',
    'dates.s3': 'read from the folder name,',
    'dates.d4': '2 November 2022',
    'dates.s4': 'found in the .json file from Google Takeout',
    'dates.clock': 'In the computer app you put several folders in the same album. If the camera clock was wrong, give the right date of one photo and the others in the folder move by the same difference. Your files do not change.',

    'formats.title': 'It fits the album on your shelf.',
    'formats.text': '34 ready-made formats, based on the albums sold in Romania, or your own size. Drawn to the same scale.',
    'fmt.pockets-10x15-2v3h': '10×15, 500 photos',
    'fmt.pockets-10x15-2v3h.note': '5 per page, in pockets',
    'fmt.pockets-10x15-2h-memo': '10×15 with memo',
    'fmt.pockets-10x15-2h-memo.note': '2 per page and room to write',
    'fmt.pockets-glue-30x30-4': 'Glue-in, 30×30',
    'fmt.pockets-glue-30x30-4.note': '4 photos in a pinwheel',
    'fmt.pockets-13x18-1v': '13×18 pockets',
    'fmt.pockets-13x18-1v.note': 'one photo per page',
    'fmt.photobook-21x21-4': 'Photobook 21×21',
    'fmt.photobook-21x21-4.note': '4 photos per page',
    'fmt.photobook-30x20-1': 'Photobook 30×20',
    'fmt.photobook-30x20-1.note': 'one photo across the page',
    'fmt.screen-frame-1280x800-1': '10.1″ photo frame',
    'fmt.screen-frame-1280x800-1.note': 'images of 1280×800 pixels',
    'formats.files': 'For pockets you get one JPEG at 300 dpi for each place, for a photobook one file per page, and for a screen images at its exact size.',
    'formats.sizes': 'Prints from 9×13 to 40×60 cm, paper from A6 to A3, tablets, photo frames and TVs.',

    'film.card': 'Our year',
    'film.d1': '14 July 2025',
    'film.d2': '2 August 2025',
    'film.d3': '19 October 2025',
    'film.d4': '4 October 2025',
    'film.d5': '25 December 2025',
    'film.title': 'And an MP4 film',
    'film.text': 'Photos melt into each other and slowly come closer, with the date on each and a title at the start. Up to 4K on a computer.',

    'dl.title': 'Your envelope is ready.',
    'dl.text': 'Your photos go nowhere. The Android app does not even have internet permission. Albumist only reads your photos, and saves what it makes separately.',
    'dl.account': 'Account',
    'dl.account.v': 'not needed',
    'dl.internet': 'Internet',
    'dl.internet.v': 'only to download it',
    'dl.code': 'Code',
    'dl.code.v': 'open, GPL-3.0',
    'dl.android.n': 'Version {android}, APK file. Android 8 or later',
    'dl.mac.n': 'Version {mac}. macOS 14 or later, M1 chip or newer',
    'dl.win.n': 'Version {win}. Windows 10 or 11, 64-bit',
    'dl.ios': 'Open on iPhone or iPad',
    'dl.ios.n': 'iOS 16.4 or later. In Safari: Share, then Add to Home Screen',
    'dl.guide': 'The phone install guide',
    'dl.cloud': 'Photos in the cloud? See how to bring them in',
    'dl.qr': 'Scan it to open Albumist on your phone.',
    'phone.qrCaption': 'Scan with your phone’s camera',
    'phone.qrAlt': 'QR code that opens Albumist on your phone',

    'faq.title': 'Questions',
    'faq.q1': 'Where do my photos go?',
    'faq.a1': 'Nowhere. Albumist works only on your phone or your computer: it has no account, sends nothing over the internet, and never changes, renames or deletes anything in your photo folder. Print files are saved separately.',
    'faq.q2': 'Which files can it read?',
    'faq.a2': 'JPG, PNG, HEIC (the iPhone photo format), WebP and TIFF. Hidden files and anything that is not a photo are ignored, and a damaged photo is skipped without stopping the rest.',
    'faq.q3': 'The first time I open it, my computer will not let it start. What do I do?',
    'faq.a3intro': 'The app is not yet signed with a developer certificate, so macOS and Windows ask you to confirm the first time it starts. You only do this once.',
    'faq.a3mac': 'In the Applications folder, right-click Albumist, choose Open, then confirm with Open. On macOS 15 or later, after the first try go to System Settings, Privacy & Security, and click “Open Anyway”.',
    'faq.a3win': 'When the SmartScreen window appears, click “More info”, then “Run anyway”.',
    'faq.q4': 'Can I print at home, or do I need a photo lab?',
    'faq.a4': 'Either. For slip-in albums you get one JPEG per photo, at exactly the pocket size (10×15 cm, for example) and 300 dpi, which is what a photo lab asks for. For photobooks you get one file per page. You can also print them at home on photo paper of the right size.',
    'faq.q5': 'Does it need the internet?',
    'faq.a5': 'No. Once installed, Albumist works entirely offline.',
    'faq.q9': 'My photos are in Google Photos, iCloud or OneDrive. How do I bring them in?',
    'faq.a9': 'On a phone, the phone’s own photo list also shows the ones in Google Photos or iCloud. On a computer, each service has its own route: Google Takeout, icloud.com, iCloud for Windows, the Photos app on a Mac, the OneDrive folder.',
    'faq.a9link': 'The step-by-step guides',

    'footer.navLabel': 'Footer links',
    'footer.phone': 'The phone guide',
    'footer.code': 'Source code',
    'footer.photos': 'Who took the photos',
    'footer.photosText': 'The photos on this site are examples from the public domain (CC0), taken from Wikimedia Commons. Thank you to their authors:',
    'footer.note': 'This site only remembers the language you chose, in your browser. No cookies, no analytics.',

    'meta.title.telefon': 'Albumist on your phone: install on Android and iPhone',
    'meta.description.telefon': 'How to install Albumist on Android (as an APK or from Chrome) and on iPhone or iPad (Add to Home Screen). No account; your photos stay on your phone.',
    'meta.title.cloud': 'Albumist: photos from the cloud, step by step',
    'meta.description.cloud': 'How to bring your photos from Google Photos, iCloud, OneDrive, Samsung Gallery and WhatsApp into Albumist, with no new account.',
    'meta.title.privacy': 'Albumist: privacy policy',
    'meta.description.privacy': 'Albumist works only on your device: it has no server, collects no data and sends your photos nowhere.',
  },
};

const OS_NAMES = { mac: 'macOS', win: 'Windows' };
const LANG_KEY = 'albumist.lang';

/* ---------- Boot: runs in <head>, before the first paint ---------- */

const state = {
  lang: urlLang() || readStoredLang() || 'ro',
  view: 'events',     // how the piles are grouped
  picked: -1,         // the pile that is ticked
  gathered: false,    // the prints start scattered and gather once, when the board comes into view
};
document.documentElement.lang = state.lang;
document.documentElement.classList.add('js');
// Who plays the scroll animations (styles.css, "Motion"): the browser's scroll timelines, or scrubScroll() below (?fb in
// the address forces it, for testing), or nobody. Without .motion the page keeps its still layout.
const byScroll = Boolean(window.CSS && window.CSS.supports('animation-timeline: view()')
  && window.CSS.supports('animation-range: contain 0% contain 100%')) && !/[?&]fb\b/.test(window.location.search);
const byHand = !byScroll && typeof document.getAnimations === 'function';
if (byScroll || byHand) document.documentElement.classList.add('motion');
if (byHand) document.documentElement.classList.add('fb');
// The pages are written in Romanian: only another language has to wait for the script before the first paint.
if (state.lang !== 'ro') document.documentElement.classList.add('i18n-pending');
document.addEventListener('DOMContentLoaded', init);

function init() {
  try {
    wireLanguage();
    wireDownloads();
    buildShelf();
    buildPiles();
    applyLanguage(state.lang, false);
    wireHeader();
    wireCredits();
  } catch (err) {
    console.error('Albumist site: setup failed', err);
  } finally {
    document.documentElement.classList.remove('i18n-pending');
  }
  watchScenes();
  scrubScroll();
}

/* ---------- i18n ---------- */

// ?lang=en (or ro) in a link opens the page in that language and remembers it, e.g. privacy.html?lang=en for a reviewer.
function urlLang() {
  const v = new URLSearchParams(window.location.search).get('lang');
  if (v !== 'ro' && v !== 'en') return null;
  storeLang(v);
  return v;
}

function readStoredLang() {
  try {
    const v = window.localStorage.getItem(LANG_KEY);
    return v === 'ro' || v === 'en' ? v : null;
  } catch (err) {
    return null; // storage blocked (private mode, file://): fall back to the default language
  }
}

function storeLang(lang) {
  try {
    window.localStorage.setItem(LANG_KEY, lang);
  } catch (err) {
    console.warn('Albumist site: could not remember the language', err);
  }
}

function t(key, params) {
  const table = STRINGS[state.lang];
  const value = key in table ? table[key] : STRINGS.ro[key];
  if (value === undefined) {
    console.warn('Albumist site: missing string', key);
    return '';
  }
  const all = Object.assign({}, RELEASE.versions, params || {});
  return value.replace(/\{(\w+)\}/g, (m, name) => (name in all ? String(all[name]) : m));
}

function applyLanguage(lang, persist) {
  state.lang = lang;
  document.documentElement.lang = lang;
  if (persist) storeLang(lang);

  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-attr]').forEach((node) => {
    node.dataset.i18nAttr.split(';').forEach((pair) => {
      const [attr, key] = pair.split(':');
      node.setAttribute(attr.trim(), t(key.trim()));
    });
  });
  const page = document.documentElement.dataset.page;
  document.title = t(page ? 'meta.title.' + page : 'meta.title');
  document.querySelectorAll('.lang-switch button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.lang === lang));
  });

  layoutPiles();
  hide('dl-missing');
}

function wireLanguage() {
  document.querySelectorAll('.lang-switch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.lang !== state.lang) applyLanguage(btn.dataset.lang, true);
    });
  });
}

/* ---------- DOM helpers ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// The small file (480 px) is enough wherever a script puts a photo.
function photo(id, className) {
  const img = el('img', className);
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.src = `photos/${PHOTOS[id]}-480.webp`;
  return img;
}

function hide(id) {
  const node = document.getElementById(id);
  if (node) node.hidden = true;
}

function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/* ---------- Header: out of the way going down, back going up ---------- */

function wireHeader() {
  const header = document.querySelector('.site-header');
  if (!header) return;
  const areas = Array.from(document.querySelectorAll('[data-bar]'));
  let last = window.scrollY;
  let queued = false;
  const update = () => {
    queued = false;
    const y = window.scrollY;
    const top = y < 24;
    if (Math.abs(y - last) > 6 || top) {
      const away = y > last && !top && !header.contains(document.activeElement);
      header.classList.toggle('is-away', away);
      if (!away) {
        // the bar takes the colour of what it lies on
        const under = areas.filter((area) => area.getBoundingClientRect().top <= 30).pop();
        header.dataset.on = under ? under.dataset.bar : '';
      }
      last = y;
    }
    header.classList.toggle('is-solid', !top);
  };
  window.addEventListener('scroll', () => {
    if (!queued) { queued = true; window.requestAnimationFrame(update); }
  }, { passive: true });
  header.addEventListener('focusin', () => header.classList.remove('is-away'));
  update();
}

// "Who took the photos" is a closed list in the footer: a link to it (from any page) also opens it.
function wireCredits() {
  const box = document.getElementById('photos');
  if (!box) return;
  const open = () => { if (location.hash === '#photos') { box.open = true; box.scrollIntoView(); } };
  window.addEventListener('hashchange', open);
  open();
}

/* ---------- The shelf ---------- */

function buildShelf() {
  document.querySelectorAll('.shelf [data-format]').forEach((item) => {
    const id = item.dataset.format;
    const box = el('div', 'fmt-box sd');
    box.setAttribute('aria-hidden', 'true');
    const screen = SCREENS.find((s) => s.id === id);
    if (screen) {
      setSize(box, screen.mm.w, screen.mm.h);
      SHELF_PHOTOS[id].forEach((p) => box.append(photo(p)));
    } else {
      const fmt = FORMATS.find((f) => f.id === id);
      setSize(box, fmt.page.w, fmt.page.h);
      fmt.slots.forEach((s, i) => {
        const img = photo(SHELF_PHOTOS[id][i]);
        img.style.left = pct(s.x, fmt.page.w);
        img.style.top = pct(s.y, fmt.page.h);
        img.style.width = pct(s.w, fmt.page.w);
        img.style.height = pct(s.h, fmt.page.h);
        box.append(img);
      });
    }
    const stand = el('div', 'fmt-stand');
    stand.append(box);
    item.prepend(stand);
  });
  // a stop for the Tab key only where the shelf scrolls sideways (phones)
  const shelf = document.querySelector('.shelf');
  if (shelf && 'ResizeObserver' in window) {
    new ResizeObserver(() => { shelf.tabIndex = getComputedStyle(shelf).overflowX === 'auto' ? 0 : -1; }).observe(shelf);
  }
}

function setSize(box, w, h) {
  box.style.setProperty('--w', String(w));
  box.style.setProperty('--h', String(h));
}

function pct(part, whole) {
  return (part / whole * 100).toFixed(3) + '%';
}

/* ---------- The piles ---------- */

const board = { root: null, prints: [], blanks: [], piles: [] };

function buildPiles() {
  const root = document.getElementById('board');
  if (!root) return;
  board.root = root;
  // A pile is thicker than the photos drawn in it: under each lie two prints turned face down.
  board.blanks = [0, 1, 2, 3].map(() => [0, 1].map(() => {
    const blank = el('div', 'print blank');
    blank.setAttribute('aria-hidden', 'true');
    root.append(blank);
    return blank;
  }));
  board.prints = PILE_PRINTS.map((p) => {
    const print = el('div', 'print');
    print.setAttribute('aria-hidden', 'true');
    print.append(photo(p.id));
    root.append(print);
    return Object.assign({ node: print }, p);
  });
  board.piles = [0, 1, 2, 3].map((i) => {
    const pile = el('button', 'pile');
    pile.type = 'button';
    pile.append(el('span', 'tick'), el('b'), el('span', 'when'), el('span', 'count'));
    pile.addEventListener('click', () => {
      state.picked = state.picked === i ? -1 : i;
      layoutPiles();
    });
    root.append(pile);
    return pile;
  });

  const views = Array.from(document.querySelectorAll('[data-view]'));
  views.forEach((btn) => btn.addEventListener('click', () => {
    state.view = btn.dataset.view;
    state.picked = -1;
    state.gathered = true;
    views.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    layoutPiles();
  }));

  if (reducedMotion() || !('IntersectionObserver' in window)) {
    state.gathered = true;
    root.classList.add('is-live');
  } else {
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      state.gathered = true;
      root.classList.add('is-live');
      layoutPiles();
    }, { rootMargin: '0px 0px -40% 0px' });
    seen.observe(root);
  }
  if ('ResizeObserver' in window) new ResizeObserver(layoutPiles).observe(root);
}

function layoutPiles() {
  if (!board.root) return;
  const W = board.root.clientWidth;
  const H = board.root.clientHeight;
  const cols = W < 700 ? 2 : 4;
  const cw = W / cols;
  const ch = H / (4 / cols);
  const label = W < 700 ? 92 : 108;               // room for the name, the days and the count
  const long = Math.min(cw * .7, (ch - label) * .98, 250);  // a fan of rotated prints stays inside its own cell
  const size = { wide: [long, long * .67], tall: [long * .74, long * .92], square: [long * .78, long * .78] };

  PILE_VIEWS[state.view].forEach((group, gi) => {
    const col = gi % cols;
    const cx = cw * (col + .5);
    const top = ch * Math.floor(gi / cols);
    const cy = top + (ch - label) / 2;
    const on = state.picked === gi;
    const [name, when, count] = group[state.lang];

    const pile = board.piles[gi];
    pile.style.width = `${cw}px`;
    pile.style.height = `${ch}px`;
    pile.style.paddingTop = `${ch - label + 12}px`;
    pile.style.transform = `translate(${cw * col}px, ${top}px)`;
    const [tick, title, days, total] = pile.children;
    title.textContent = name;
    days.textContent = when;
    days.hidden = !when;
    total.textContent = count;
    tick.style.left = `${Math.min(cw / 2 + long * .5, cw) - 46}px`;
    tick.style.top = `${(ch - label) / 2 - long * .46}px`;
    pile.setAttribute('aria-pressed', String(on));

    board.blanks[gi].forEach((blank, j) => {
      const [w, h] = size.wide;
      const side = j ? 1 : -1;
      place(blank, state.gathered ? cx + side * 3 : cx, state.gathered ? cy + 4 : H + long, w, h, side * 5 + 1, gi * 6);
    });
    group.prints.forEach((id, j) => {
      const print = board.prints.find((p) => p.id === id);
      const [w, h] = size[print.shape];
      const m = j - (group.prints.length - 1) / 2;
      const step = group.prints.length > 3 ? .11 : .15;
      let x = cx + m * long * (on ? step : .05);
      let y = cy + (on ? Math.abs(m) * 8 - 10 : m * 7);
      let turn = on ? m * 10 : m * 6 + [-3, 4, -2, 5][j];
      if (!state.gathered) {
        const lie = PILE_MESS[board.prints.indexOf(print)];
        x = lie[0] * W;
        y = lie[1] * (H - 60);
        turn = lie[2];
      }
      place(print.node, x, y, w, h, turn, gi * 6 + j + 2);
      print.node.style.transitionDelay = state.picked < 0 ? `${board.prints.indexOf(print) * 26}ms` : '0ms';
    });
  });

  const status = document.getElementById('picked');
  const group = PILE_VIEWS[state.view][state.picked];
  status.classList.toggle('is-on', Boolean(group));
  status.textContent = group ? t('gallery.picked', { count: group[state.lang][2] }) : t('gallery.tap');
}

function place(node, x, y, w, h, turn, z) {
  node.style.width = `${w}px`;
  node.style.height = `${h}px`;
  node.style.zIndex = String(z);
  node.style.transform = `translate(${x - w / 2}px, ${y - h / 2}px) rotate(${turn}deg)`;
}

/* ---------- Scroll animations ---------- */

// .is-near while a scene is on or close to the screen: only then does it keep its own layers (will-change), and only
// then does the picture frame on the shelf change its photo.
function watchScenes() {
  const scenes = document.querySelectorAll('[data-timeline], .fmt-frame');
  if (!('IntersectionObserver' in window)) {
    scenes.forEach((scene) => scene.classList.add('is-near'));
    return;
  }
  const near = new IntersectionObserver((entries) => entries.forEach((e) => {
    e.target.classList.toggle('is-near', e.isIntersecting);
  }), { rootMargin: '30% 0px' });
  scenes.forEach((scene) => near.observe(scene));
}

/* The fallback for browsers without scroll timelines (Firefox, Safari before 26). The keyframes are the ones in styles.css: each animation is paused and its time set from the scroll
   position. The ranges are read from the same custom properties the native version uses. */
function scrubScroll() {
  if (!byHand) return;
  const calm = window.matchMedia('(prefers-reduced-motion: reduce), (max-height: 479px)');
  let tracks = [];
  let queued = false;

  const collect = () => {
    tracks = [];
    document.querySelectorAll('[data-timeline] .sd').forEach((node) => node.getAnimations({ subtree: true }).forEach((anim) => {
      const target = anim.effect && anim.effect.target;
      if (target !== node || !(anim instanceof CSSAnimation) || ['toss', 'dissolve'].includes(anim.animationName)) return;
      const style = getComputedStyle(node);
      const part = (name, otherwise) => {
        const v = parseFloat(style.getPropertyValue(name));
        return Number.isNaN(v) ? otherwise : v / 100;
      };
      const away = ['away', 'around'].includes(anim.animationName);
      const to = away ? part('--off', .2) : part('--to', 1);
      const span = away ? to : part('--span', NaN);   // only the album's prints have one
      anim.pause();
      tracks.push({ anim, box: node.closest('[data-timeline]'), from: Number.isNaN(span) ? part('--from', 0) : to - span, to });
    }));
    run();
  };
  const run = () => {
    queued = false;
    const H = window.innerHeight;
    const progress = new Map();
    tracks.forEach(({ anim, box, from, to }) => {
      let p = progress.get(box);
      if (p === undefined) {
        const r = box.getBoundingClientRect();
        if (box.dataset.timeline === 'contain') p = -r.top / Math.max(1, r.height - H);
        else if (box.dataset.timeline === 'exit') p = -r.top / r.height;
        else p = (H - r.top) / (r.height + H);
        progress.set(box, p);
      }
      if (p < -.5 || p > 1.5) return;
      anim.currentTime = Math.min(1, (p - from) / (to - from)) * 1000;  // below 0: not started, so it has no effect yet
    });
  };
  window.addEventListener('scroll', () => {
    if (!queued) { queued = true; window.requestAnimationFrame(run); }
  }, { passive: true });
  window.addEventListener('resize', collect);
  calm.addEventListener('change', collect);
  window.requestAnimationFrame(collect);
}

/* ---------- Downloads and the phone app ---------- */

/**
 * The device the page is open on: 'android', 'iphone', 'ipad', 'win', 'mac', or 'desktop' (Linux, ChromeOS, unknown).
 * Takes a navigator-like object ({userAgent, platform, userAgentData, maxTouchPoints}) so it can be tested alone.
 * userAgentData.platform comes first where the browser has it: Chrome keeps "Android" there even with "Desktop site" on.
 */
function detectDevice(nav) {
  const ua = nav.userAgent || '';
  const platform = (nav.userAgentData && nav.userAgentData.platform) || nav.platform || '';
  if (/Android/i.test(platform) || /Android/i.test(ua)) return 'android';
  if (/iPhone|iPod/i.test(platform) || /iPhone|iPod/i.test(ua)) return 'iphone';
  if (/iPad/i.test(platform) || /iPad/i.test(ua)) return 'ipad';
  if (/Mac/i.test(platform) && nav.maxTouchPoints > 1) return 'ipad';  // iPadOS 13+ presents itself as a Mac; Macs have no touch screen
  if (/Win/i.test(platform) || /Windows/i.test(ua)) return 'win';
  if (/Mac/i.test(platform) || /Macintosh|Mac OS X/i.test(ua)) return 'mac';
  return 'desktop';
}

function wireDownloads() {
  const device = detectDevice(navigator);
  document.documentElement.dataset.device = device;
  document.documentElement.classList.toggle('is-phone', PHONES.includes(device));

  arrangeHero(device);
  arrangeSystems(device);
  arrangeGuide(device);

  // Served from this computer (site/serve.sh or a file): the local builds; anywhere else: the GitHub Release.
  const links = Array.from(document.querySelectorAll('a[data-os="mac"], a[data-os="win"]'));
  const local = location.protocol === 'file:' || ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  links.forEach((link) => {
    link.href = (local ? RELEASE.files : RELEASE.published)[link.dataset.os];
  });
  document.querySelectorAll('a[data-os="android"]').forEach(wireApk);

  // When the page is served over http and a package is not there yet, say so instead of
  // sending the visitor to an error page. Same-origin HEAD only; nothing leaves the machine.
  if (local && (location.protocol === 'http:' || location.protocol === 'https:')) {
    const checks = new Map();  // one HEAD per file, however many links point to it
    links.forEach((link) => {
      if (!checks.has(link.href)) {
        checks.set(link.href, fetch(link.href, { method: 'HEAD', cache: 'no-store' })
          .then((res) => (res.ok ? 'yes' : (res.status === 404 ? 'no' : 'unknown')))
          .catch(() => 'unknown'));
      }
      checks.get(link.href).then((available) => { link.dataset.available = available; });
    });
  }
  links.forEach((link) => {
    link.addEventListener('click', (event) => {
      const note = document.getElementById('dl-missing');
      if (link.dataset.available !== 'no' || !note) return;
      event.preventDefault();
      note.textContent = t('hero.missing', { os: OS_NAMES[link.dataset.os] });
      showNote(note);
    });
  });
}

/** The hero's one button and its links, for this device. Without JavaScript, or on an unknown system, the button leads
    to the envelope with every download. */
function arrangeHero(device) {
  const main = document.getElementById('dl-main');
  if (!main) return;
  const fit = {
    android: { os: 'android', label: 'hero.dlAndroid', fine: 'hero.fineAndroid', others: 'hero.othersAndroid', guide: ['hero.guideAndroid', 'telefon.html#apk'] },
    iphone: { label: 'hero.openIphone', fine: 'hero.phoneFine', others: 'hero.othersIos', guide: ['hero.guideIos', 'telefon.html#iphone'] },
    ipad: { label: 'hero.openIpad', fine: 'hero.phoneFine', others: 'hero.othersIos', guide: ['hero.guideIos', 'telefon.html#iphone'] },
    mac: { os: 'mac', label: 'hero.dlMac', fine: 'hero.fineMac', others: 'hero.othersMac' },
    win: { os: 'win', label: 'hero.dlWin', fine: 'hero.fineWin', others: 'hero.othersWin' },
  }[device];
  if (!fit) return;
  main.dataset.i18n = fit.label;
  if (fit.os) main.dataset.os = fit.os;     // wireDownloads gives it the address
  else main.href = PHONE_APP.path;
  document.getElementById('dl-fine').dataset.i18n = fit.fine;
  const others = document.getElementById('dl-others');
  others.dataset.i18n = fit.others;
  others.hidden = false;
  if (fit.guide) {
    const guide = document.getElementById('dl-guide');
    [guide.dataset.i18n, guide.href] = fit.guide;
    guide.hidden = false;
  }
}

/** The envelope's list: this visitor's system first, ticked. */
function arrangeSystems(device) {
  const mine = document.querySelector(`.systems [data-for="${device === 'iphone' || device === 'ipad' ? 'ios' : device}"]`);
  if (!mine) return;
  mine.classList.add('is-mine');
  mine.parentNode.prepend(mine);
}

/** telefon.html: the APK is the main button, except on an iPhone or iPad, which cannot use it. */
function arrangeGuide(device) {
  const box = document.getElementById('guide-actions');
  if (!box || (device !== 'iphone' && device !== 'ipad')) return;
  const apk = box.querySelector('[data-os="android"]');
  const open = box.querySelector('[data-role="open-app"]');
  apk.className = 'more';
  open.className = 'btn';
  open.dataset.i18n = 'hero.openApp';
  box.prepend(open);
  document.getElementById('guide-fine').dataset.i18n = 'hero.phoneFine';
}

function showNote(note) {
  note.hidden = false;
  note.scrollIntoView({ block: 'nearest' });
}

/** An APK link: the release asset once it is published, until then a "coming soon" mark and a note instead of a 404. */
function wireApk(link) {
  if (RELEASE.apkReady) {
    link.href = RELEASE.apk;
    return;
  }
  link.href = 'telefon.html#android';
  link.classList.add('is-soon');
  const badge = el('span', 'soon');
  badge.dataset.i18n = 'platforms.soon';
  link.after(badge);
  link.addEventListener('click', (event) => {
    const note = document.getElementById('dl-missing');
    if (!note) return;
    event.preventDefault();
    const how = el('a', '', t('apk.missingLink'));
    how.href = document.getElementById('android') ? '#android' : 'telefon.html#android';
    note.replaceChildren(document.createTextNode(t('apk.missing') + ' '), how);
    showNote(note);
  });
}
