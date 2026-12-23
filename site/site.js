/* Albumist site: all copy (RO + EN) and the few interactions.
   Vanilla JS, no dependencies, no network calls beyond a same-origin check of the download files.
   DOM is built with createElement/textContent only. */
'use strict';

/* ---------- Release ---------- */

const RELEASE = {
  version: '0.3.0',
  files: {
    // site/serve.sh serves site/ only; packaging/build_mac.sh and build_windows.ps1 copy the builds here
    mac: 'downloads/Albumist-0.3.0-mac.dmg',
    win: 'downloads/Albumist-0.3.0-setup.exe',
  },
  // The published builds (GitHub Releases), used when the site is not served from this computer
  // (GitHub Pages: https://negrutlaurentiu.github.io/albumist/).
  published: {
    mac: 'https://github.com/negrutlaurentiu/albumist/releases/download/v0.3.0/Albumist-0.3.0-mac.dmg',
    win: 'https://github.com/negrutlaurentiu/albumist/releases/download/v0.3.0/Albumist-0.3.0-setup.exe',
  },
};

/* ---------- Album formats (mm), the same numbers as PRESETS in app/albumist/formats.py ----------
   A selection of the presets (the most common in Romania first, after the hero's album); each one shown has exactly
   the preset's page and slots (app/tests/test_formats.py checks it). The 10x15 "2 portrait + 3 landscape" page is
   270x330 there (the spec's 230 mm width cannot hold a 100 mm and a 150 mm column side by side). FORMATS[0] is the
   hero's album. Keep both in step when a preset changes. */
const FORMATS = [
  { id: 'pockets-10x15-2v3h', kind: 'pockets', page: { w: 270, h: 330 }, slots: [
    { x: 7.5, y: 12.5, w: 100, h: 150 }, { x: 7.5, y: 167.5, w: 100, h: 150 },
    { x: 112.5, y: 10, w: 150, h: 100 }, { x: 112.5, y: 115, w: 150, h: 100 }, { x: 112.5, y: 220, w: 150, h: 100 },
  ] },
  { id: 'pockets-10x15-2h-memo', kind: 'pockets', page: { w: 225, h: 220 }, slots: [
    { x: 67, y: 6, w: 150, h: 100 }, { x: 67, y: 114, w: 150, h: 100 },
  ] },
  { id: 'pockets-10x15-1v', kind: 'pockets', page: { w: 135, h: 170 }, slots: [
    { x: 17.5, y: 10, w: 100, h: 150 },
  ] },
  { id: 'pockets-10x15-3h', kind: 'pockets', page: { w: 190, h: 345 }, slots: [
    { x: 20, y: 12, w: 150, h: 100 }, { x: 20, y: 122, w: 150, h: 100 }, { x: 20, y: 232, w: 150, h: 100 },
  ] },
  { id: 'pockets-10x15-2h', kind: 'pockets', page: { w: 190, h: 250 }, slots: [
    { x: 20, y: 15, w: 150, h: 100 }, { x: 20, y: 135, w: 150, h: 100 },
  ] },
  { id: 'pockets-13x18-1v', kind: 'pockets', page: { w: 145, h: 195 }, slots: [
    { x: 7.5, y: 7.5, w: 130, h: 180 },
  ] },
  { id: 'pockets-glue-30x30-4', kind: 'pockets', page: { w: 300, h: 300 }, slots: [
    { x: 20, y: 20, w: 150, h: 100 }, { x: 180, y: 20, w: 100, h: 150 },
    { x: 130, y: 180, w: 150, h: 100 }, { x: 20, y: 130, w: 100, h: 150 },
  ] },
  { id: 'photobook-21x21-4', kind: 'photobook', page: { w: 210, h: 210 }, slots: [
    { x: 8, y: 8, w: 95, h: 95 }, { x: 107, y: 8, w: 95, h: 95 },
    { x: 8, y: 107, w: 95, h: 95 }, { x: 107, y: 107, w: 95, h: 95 },
  ] },
  { id: 'photobook-a4-4', kind: 'photobook', page: { w: 210, h: 280 }, slots: [
    { x: 7, y: 7, w: 95, h: 130 }, { x: 108, y: 7, w: 95, h: 130 },
    { x: 7, y: 143, w: 95, h: 130 }, { x: 108, y: 143, w: 95, h: 130 },
  ] },
  { id: 'photobook-15x15-1', kind: 'photobook', page: { w: 150, h: 150 }, slots: [
    { x: 10, y: 10, w: 130, h: 130 },
  ] },
  { id: 'photobook-30x30-1', kind: 'photobook', page: { w: 300, h: 300 }, slots: [
    { x: 15, y: 60, w: 270, h: 180 },
  ] },
  { id: 'photobook-30x20-1', kind: 'photobook', page: { w: 300, h: 200 }, slots: [
    { x: 0, y: 0, w: 300, h: 200 },
  ] },
];
/* Screen albums (SPEC 11.2): pixels, the same numbers as the screen presets in formats.py. A screen has no print size,
   so each is drawn at a nominal physical size (mm) that keeps its shape next to the printed pages. */
const SCREENS = [
  { id: 'screen-frame-1280x800-1', device: 'frame', px: { w: 1280, h: 800 }, mm: { w: 217, h: 136 } },
  { id: 'screen-frame-1024x600-1', device: 'frame', px: { w: 1024, h: 600 }, mm: { w: 154, h: 90 } },
  { id: 'screen-tablet-1', device: 'tablet', px: { w: 1200, h: 1920 }, mm: { w: 136, h: 217 } },
  { id: 'screen-ipad-1', device: 'tablet', px: { w: 2360, h: 1640 }, mm: { w: 227, h: 158 } },
  { id: 'screen-fullhd-1', device: 'tv', px: { w: 1920, h: 1080 }, mm: { w: 300, h: 169 } },
];
/* Standard sizes (formats.STANDARD_SIZES), listed in the formats section. */
const SIZE_GROUPS = [
  { key: 'sizes.print', items: ['9×13', '10×13', '10×15', '11×15', '13×18', '15×20', '15×21', '18×24', '20×25', '20×30', '24×30', '30×40', '30×45', '40×50', '40×60 cm'] },
  { key: 'sizes.paper', items: ['A6', 'A5', 'A4', 'A3', 'US Letter', '19×15', '21×28', '28×36', '35×25 cm'] },
  { key: 'sizes.square', items: ['15×15', '20×20', '21×21', '25×25', '30×30 cm'] },
  { key: 'sizes.screen', list: 'sizes.screenList' },
];
const CAPACITIES = [50, 100, 200, 300, 500];   // formats.CAPACITIES
const CUSTOM_DRAWING = { w: 236, h: 250 };
const HORIZONS = [0.6, 0.66, 0.55, 0.7];

/* ---------- The hero mockup: pages 2-3 of a 10x15 album, July photos in date order ---------- */

const SPREAD_PAGE = FORMATS[0].page;
// Fill order of a left page: the outer column of portrait pockets, then the landscape column.
const LEFT_SLOTS = FORMATS[0].slots;
// A right page mirrors it, read left to right: landscape column first, then the outer portrait column.
const RIGHT_SLOTS = [2, 3, 4, 0, 1].map((i) => {
  const s = LEFT_SLOTS[i];
  return { x: SPREAD_PAGE.w - s.x - s.w, y: s.y, w: s.w, h: s.h };
});
const MOCK_PHOTOS = [
  { scene: 'city', date: '2025-07-12' },
  { scene: 'lighthouse', date: '2025-07-13' },
  { scene: 'sea', date: '2025-07-13' },
  { scene: 'sunset', date: '2025-07-13' },
  { scene: 'hills', date: '2025-07-14' },
  { scene: 'field', date: '2025-07-15' },
  { scene: 'lake', date: '2025-07-16' },
  { scene: 'night', date: '2025-07-16' },
  { scene: 'mountain', date: '2025-07-17' },
  { scene: 'tree', date: '2025-07-18' },
];
const MOCK_UNPLACED = [{ scene: 'sea' }, { scene: 'sunset' }];
const MOCK_FIRST_COUNT = 5; // page 1 is already full
const MOCK_CAPACITY = 500;

/* ---------- Copy ---------- */

const STRINGS = {
  ro: {
    'meta.title': 'Albumist: din folderul cu poze, un album gata de printat',
    'meta.description': 'Albumist așază pozele din folderele tale, în ordinea zilelor, pe paginile unui album: tipărit, pentru tabletă sau ramă foto digitală, ori ca film MP4. Pentru macOS și Windows. Pozele nu pleacă de pe calculator.',

    'nav.skip': 'Sari la conținut',
    'nav.label': 'Secțiuni',
    'nav.how': 'Cum funcționează',
    'nav.formats': 'Formate',
    'nav.features': 'Ce face',
    'nav.faq': 'Întrebări',
    'lang.label': 'Limba site-ului',

    'hero.title': 'Din folderul cu poze, un album gata de printat.',
    'hero.sub': 'Albumist află când a fost făcută fiecare poză din folderele tale, le așază în ordine pe paginile albumului pe care îl alegi și pregătește fișierele pentru tipar, pentru o tabletă sau o ramă foto, ori un film cu toate. Pozele nu pleacă de pe calculatorul tău.',
    'hero.dlMac': 'Descarcă pentru macOS',
    'hero.dlWin': 'Descarcă pentru Windows',
    'hero.version': 'Versiunea {version}. Fără cont, fără internet.',
    'hero.mobile': 'Albumist se instalează pe calculator. Deschide pagina pe un Mac sau pe un PC cu Windows ca să-l descarci.',
    'hero.missing': 'Descărcarea pentru {os} nu este încă disponibilă. Revino în curând.',

    'mock.label': 'Fereastra Albumist: zece poze din iulie se așază, în ordinea zilelor, în buzunarele paginilor 2 și 3 ale unui album 10×15.',
    'mock.album': 'Vacanță la mare',
    'mock.slots': '{n} din {total} de locuri',
    'mock.export': 'Exportă',
    'mock.video': 'Film',
    'mock.drawer': 'Adaugă poze',
    'mock.unplaced': 'Doar nepuse',
    'mock.all': 'Toate',

    'how.title': 'Cum funcționează',
    'how.sub': 'Trei pași, de la folderele cu poze la album: tipărit, pe ecran sau ca film.',
    'how.s1.title': 'Alegi folderele',
    'how.s1.text': 'Arăți unul sau mai multe foldere cu poze: copiate de pe telefon, descărcate din Google Takeout sau păstrate pe un hard disk. Albumist află data fiecărei poze, chiar și când lipsește din fișier. Poți adăuga sau scoate foldere și mai târziu.',
    'how.s2.title': 'Alegi albumul',
    'how.s2.text': 'Un album cu buzunare, o fotocarte sau un album pentru ecran, la o mărime standard (de la 9×13 la 40×60 cm, A4, pătrat, tabletă sau ramă foto digitală) ori la mărimea ta. Pozele se așază singure, în ordine, fiecare în locul care i se potrivește.',
    'how.s3.title': 'Exporți',
    'how.s3.text': 'Muți, rotești sau scoți ce vrei, apoi exporți în folderul pe care îl alegi: fișiere la 300 dpi pentru tipar, imagini la mărimea exactă a ecranului sau un film MP4.',

    'formats.title': 'Formate',
    'formats.sub': 'Albume cu buzunare, fotocărți și albume pentru ecran, ca modele gata făcute, la mărimi standard sau la mărimea ta. Paginile tipărite sunt desenate la aceeași scară, ca să le poți compara.',
    'formats.capacity': 'Câte poze vrei să încapă în album?',
    'formats.pockets': 'Albume cu poze tipărite',
    'formats.pocketsNote': 'Primești câte o poză printată pentru fiecare loc: o pui în buzunar sau o lipești. Sau doar pozele, fiecare verticală ori orizontală, ca ea.',
    'formats.photobook': 'Fotocărți',
    'formats.photobookNote': 'Fiecare pagină se printează întreagă, cu pozele așezate pe ea.',
    'formats.screen': 'Albume pentru ecran',
    'formats.screenNote': 'Fiecare pagină devine o imagine la mărimea exactă a ecranului, în pixeli. Desenele arată forma ecranului.',
    'formats.screens': { one: '{n} ecran', few: '{n} ecrane', other: '{n} de ecrane' },
    'formats.screenMeta': 'o poză pe ecran · {w}×{h} px',
    'formats.perPage': { one: '{n} poză pe pagină', few: '{n} poze pe pagină', other: '{n} de poze pe pagină' },
    'formats.pages': { one: '{n} pagină', few: '{n} pagini', other: '{n} de pagini' },
    'formats.drawing': '{name}: pagină de {w} × {h} mm',
    'formats.customTitle': 'Orice format, setezi tu',
    'formats.customText': 'Alegi mărimea paginii, câte poze pe rând și pe coloană, mărimea pozelor, marginile și rezoluția. Pagina se redesenează pe loc.',
    'fmt.pockets-10x15-2v3h': '10×15, 2 verticale și 3 orizontale (500 de poze)',
    'fmt.pockets-10x15-2h-memo': '10×15 cu memo, 2 orizontale (200 de poze)',
    'fmt.pockets-10x15-1v': '10×15 minimax, 1 verticală',
    'fmt.pockets-10x15-3h': '10×15, 3 orizontale (300 de poze)',
    'fmt.pockets-10x15-2h': '10×15, 2 orizontale',
    'fmt.pockets-13x18-1v': '13×18, 1 verticală',
    'fmt.pockets-glue-30x30-4': 'De lipit 30×30, 4 poze în morișcă',
    'fmt.photobook-21x21-4': '21×21, grilă de 2 × 2',
    'fmt.photobook-a4-4': '21×28 („A4”), grilă de 2 × 2',
    'fmt.photobook-15x15-1': '15×15, o poză cu chenar alb',
    'fmt.photobook-30x30-1': '30×30 de nuntă, o poză 3:2',
    'fmt.photobook-30x20-1': '30×20, o poză pe toată pagina',
    'fmt.screen-frame-1280x800-1': 'Ramă foto digitală 10,1″',
    'fmt.screen-frame-1024x600-1': 'Ramă foto digitală 7″',
    'fmt.screen-tablet-1': 'Tabletă Android, ținută vertical',
    'fmt.screen-ipad-1': 'iPad 10,9″–11″',
    'fmt.screen-fullhd-1': 'Televizor sau monitor Full HD',

    'sizes.title': 'Mărimi standard',
    'sizes.sub': 'Alegi mărimea, așezarea pozelor pe pagină și câte poze vrei. Sau setezi totul de mână, la Avansat.',
    'sizes.print': 'Poze tipărite',
    'sizes.paper': 'Coli și pagini de fotocarte',
    'sizes.square': 'Pătrate',
    'sizes.screen': 'Ecrane',
    'sizes.screenList': 'Full HD · 4K · HD · iPad 10,9″–11″ · iPad 4:3 · iPad mini · tabletă Android 10–11″ · tabletă Android 11–12″ · Galaxy Tab A9 · ramă foto 7″ · ramă foto 8″ / 10,1″ · ramă foto 15,6″ · telefon · Instagram · ecran pătrat',
    'sizes.templates': 'Pe fiecare pagină: o poză, o poză cu chenar alb, 2 alăturate sau una sub alta, 3 (una mare și 2 mici, pe rând sau una sub alta), 4 în grilă sau în morișcă, 5 (2 verticale și 3 orizontale), 6 în grilă, 9 în grilă de 3 × 3.',

    'features.title': 'Făcut pentru mii de poze, nu pentru zece.',
    'private.title': 'Pozele rămân pe calculatorul tău.',
    'private.text': 'Albumist nu are cont și nu trimite nimic pe internet. Citește pozele din foldere fără să le modifice, să le redenumească sau să le mute, iar fișierele pentru tipar și filmul le scrie unde alegi tu, într-un folder nou.',
    'private.from': 'Folderul tău cu poze',
    'private.fromNote': 'doar citit, rămâne neatins',
    'private.appNote': 'lucrează pe calculatorul tău',
    'private.to': 'Folder nou, pentru tipar',
    'private.toNote': 'Imagini/Albumist/Vacanță la mare',
    'feat.dates.title': 'Găsește data oricărei poze',
    'feat.dates.text': 'Din datele EXIF ale camerei, din fișierele JSON de la Google Takeout, din nume ca IMG_20241215_184807 sau din foldere ca „2019 - 07 - Neptun”. Când data e doar aproximativă, îți spune.',
    'feat.folders.title': 'Mai multe foldere într-un album',
    'feat.folders.text': 'Pozele de pe telefon, cele de pe aparat și cele primite de la alții intră în același album, în ordinea zilelor. Adaugi un folder mai târziu și pozele lui își găsesc singure locul după dată; scoți unul și poți anula.',
    'feat.arrange.title': 'Pozele se așază singure',
    'feat.arrange.text': 'În ordinea în care le-ai făcut, cele verticale în locurile verticale și cele orizontale în cele orizontale, ca să se taie cât mai puțin din ele. Duplicatele rămân deoparte.',
    'feat.edit.title': 'Le muți cu mouse-ul',
    'feat.edit.text': 'Tragi o poză peste alta ca să schimbi locul, o rotești, alegi ce parte din ea rămâne sau pui două poze într-un loc. Orice pas se poate anula.',
    'feat.export.title': 'Fișiere gata de tipar sau de ecran',
    'feat.export.text': 'JPEG la 300 dpi, la mărimea exactă a fiecărui loc din album, sau imagini la pixelii exacți ai ecranului, în folderul pe care îl alegi (Albumist îl ține minte pentru fiecare album). Înainte de export vezi ce poze se taie mult și care au rezoluție prea mică pentru mărimea lor.',
    'feat.export.crop': 'taie 34%',
    'feat.export.lowres': 'rezoluție mică',
    'feat.video.title': 'Un film din album',
    'feat.video.text': 'Albumul devine o prezentare pe care o vezi pe loc: pozele trec una în alta (se topesc, prin negru, alunecă sau cu zoom), se apropie încet ca într-un documentar (Ken Burns), cu data sub fiecare și un titlu la început. Apoi o salvezi ca film MP4, în HD, Full HD, 4K, pentru telefon sau pentru tabletă.',
    'feat.platforms.title': 'Pe Mac și pe Windows',
    'feat.platforms.text': 'Aceeași aplicație pe macOS 14 (Sonoma) sau mai nou și pe Windows 10 și 11, în română și în engleză. Merge și fără internet.',

    'faq.title': 'Întrebări',
    'faq.q1': 'Unde ajung pozele mele?',
    'faq.a1': 'Nicăieri. Albumist lucrează doar pe calculatorul tău: nu are cont, nu trimite nimic pe internet și nu modifică, nu redenumește și nu șterge nimic din folderul cu poze. Fișierele pentru tipar le salvează separat, într-un folder ales de tine.',
    'faq.q2': 'Ce fișiere poate citi?',
    'faq.a2': 'JPG, PNG, HEIC (formatul pozelor de pe iPhone), WebP și TIFF. Fișierele ascunse și cele care nu sunt poze sunt ignorate, iar o poză deteriorată e sărită, fără să oprească restul.',
    'faq.q3': 'La prima pornire, sistemul nu mă lasă să deschid aplicația. Ce fac?',
    'faq.a3intro': 'Versiunea {version} nu este încă semnată cu un certificat de dezvoltator, așa că macOS și Windows cer o confirmare la prima pornire. O faci o singură dată.',
    'faq.a3mac': 'În folderul Aplicații, dai click dreapta pe Albumist, alegi Deschide, apoi confirmi cu Deschide. Pe macOS 15 sau mai nou, după prima încercare mergi în Setări sistem, la Confidențialitate și securitate, și apeși „Deschide oricum”.',
    'faq.a3win': 'Când apare fereastra SmartScreen, apeși „Mai multe informații” (More info), apoi „Rulează oricum” (Run anyway).',
    'faq.q4': 'Pot printa acasă sau trebuie la un laborator foto?',
    'faq.a4': 'Cum vrei. Pentru albumele cu buzunare primești câte un fișier JPEG pentru fiecare poză, exact la mărimea buzunarului (de exemplu 10×15 cm), la 300 dpi, adică ce cere un laborator foto. Pentru fotocărți primești câte un fișier pe pagină. Le poți printa și acasă, pe hârtie foto de mărimea potrivită.',
    'faq.q5': 'Are nevoie de internet?',
    'faq.a5': 'Nu. Odată instalat, Albumist merge complet fără internet.',
    'faq.q6': 'Ce se întâmplă cu pozele care nu încap în album?',
    'faq.a6': 'Rămân deoparte, în lista pozelor nepuse. Le poți pune oricând pe pagini, poți adăuga pagini noi sau poți alege un album mai mare.',
    'faq.q7': 'Merge și pentru o tabletă, o ramă foto digitală sau televizor?',
    'faq.a7': 'Da. Alegi un album pentru ecran (tabletă, ramă foto digitală, televizor, telefon) și primești câte o imagine pe pagină, la mărimea exactă a ecranului, în pixeli. Sau faci din album un film MP4, cu treceri între poze, și îl pui pe orice telefon, televizor sau calculator.',

    'footer.navLabel': 'Linkuri de subsol',
    'footer.download': 'Descarcă',
    'footer.note': 'Site-ul ține minte doar limba aleasă, în browserul tău. Fără cookie-uri și fără statistici.',
  },

  en: {
    'meta.title': 'Albumist: from a folder of photos to an album ready to print',
    'meta.description': 'Albumist lays out the photos in your folders, in date order, on the pages of an album: printed, for a tablet or a digital photo frame, or as an MP4 video. For macOS and Windows. Your photos never leave your computer.',

    'nav.skip': 'Skip to content',
    'nav.label': 'Sections',
    'nav.how': 'How it works',
    'nav.formats': 'Formats',
    'nav.features': 'What it does',
    'nav.faq': 'Questions',
    'lang.label': 'Site language',

    'hero.title': 'From a folder of photos to an album ready to print.',
    'hero.sub': 'Albumist works out when each photo in your folders was taken, lays them out in order on the pages of the album you choose, and prepares the files for printing, for a tablet or a photo frame, or a video of them all. Your photos never leave your computer.',
    'hero.dlMac': 'Download for macOS',
    'hero.dlWin': 'Download for Windows',
    'hero.version': 'Version {version}. No account, no internet needed.',
    'hero.mobile': 'Albumist installs on a computer. Open this page on a Mac or a Windows PC to download it.',
    'hero.missing': 'The {os} download is not available yet. Check back soon.',

    'mock.label': 'The Albumist window: ten photos from July fall into place, in date order, in the pockets of pages 2 and 3 of a 10×15 album.',
    'mock.album': 'Seaside holiday',
    'mock.slots': '{n} of {total} slots',
    'mock.export': 'Export',
    'mock.video': 'Video',
    'mock.drawer': 'Add photos',
    'mock.unplaced': 'Not placed',
    'mock.all': 'All',

    'how.title': 'How it works',
    'how.sub': 'Three steps, from folders of photos to an album: printed, on a screen or as a video.',
    'how.s1.title': 'Pick the folders',
    'how.s1.text': 'Point Albumist at one or more folders of photos: copied from a phone, downloaded from Google Takeout or kept on an external drive. It works out the date of every photo, even when the file does not say. You can add or remove folders later.',
    'how.s2.title': 'Pick the album',
    'how.s2.text': 'A slip-in album, a photobook or a screen album, at a standard size (from 9×13 to 40×60 cm, A4, square, a tablet or a digital photo frame) or at your own size. The photos lay themselves out in order, each in the slot that suits it.',
    'how.s3.title': 'Export',
    'how.s3.text': 'Move, rotate or remove what you like, then export to the folder you choose: files at 300 dpi for print, images at the exact size of a screen, or an MP4 video.',

    'formats.title': 'Formats',
    'formats.sub': 'Slip-in albums, photobooks and screen albums, as ready-made models, at standard sizes or at your own size. The printed pages are drawn to the same scale, so you can compare them.',
    'formats.capacity': 'How many photos should the album hold?',
    'formats.pockets': 'Albums of prints',
    'formats.pocketsNote': 'You get one print for every slot: slide it into its pocket or glue it in. Or just the prints, each portrait or landscape like its photo.',
    'formats.photobook': 'Photobooks',
    'formats.photobookNote': 'Each page is printed whole, with the photos placed on it.',
    'formats.screen': 'Screen albums',
    'formats.screenNote': 'Each page becomes one image at the exact size of the screen, in pixels. The drawings show the shape of the screen.',
    'formats.screens': { one: '{n} screen', other: '{n} screens' },
    'formats.screenMeta': 'one photo per screen · {w}×{h} px',
    'formats.perPage': { one: '{n} photo per page', other: '{n} photos per page' },
    'formats.pages': { one: '{n} page', other: '{n} pages' },
    'formats.drawing': '{name}: a {w} × {h} mm page',
    'formats.customTitle': 'Any format, set by you',
    'formats.customText': 'Choose the page size, how many photos per row and column, photo size, margins and resolution. The page redraws as you type.',
    'fmt.pockets-10x15-2v3h': '10×15, 2 portrait and 3 landscape (500 photos)',
    'fmt.pockets-10x15-2h': '10×15, 2 landscape',
    'fmt.pockets-10x15-1v': '10×15 minimax, 1 portrait',
    'fmt.pockets-10x15-3h': '10×15, 3 landscape (300 photos)',
    'fmt.pockets-10x15-2h-memo': '10×15 with memo, 2 landscape (200 photos)',
    'fmt.pockets-13x18-1v': '13×18, 1 portrait',
    'fmt.pockets-glue-30x30-4': 'Glue-in 30×30, 4 in a pinwheel',
    'fmt.photobook-21x21-4': '21×21, a 2 × 2 grid',
    'fmt.photobook-a4-4': '21×28 ("A4"), a 2 × 2 grid',
    'fmt.photobook-15x15-1': '15×15, one photo with a white border',
    'fmt.photobook-30x30-1': '30×30 wedding album, one 3:2 photo',
    'fmt.photobook-30x20-1': '30×20, one photo across the page',
    'fmt.screen-frame-1280x800-1': 'Digital photo frame 10.1″',
    'fmt.screen-frame-1024x600-1': 'Digital photo frame 7″',
    'fmt.screen-tablet-1': 'Android tablet, held upright',
    'fmt.screen-ipad-1': 'iPad 10.9″–11″',
    'fmt.screen-fullhd-1': 'Full HD TV or monitor',

    'sizes.title': 'Standard sizes',
    'sizes.sub': 'Pick the size, how the photos sit on the page, and how many photos you want. Or set everything by hand, under Advanced.',
    'sizes.print': 'Photo prints',
    'sizes.paper': 'Paper and photobook pages',
    'sizes.square': 'Square',
    'sizes.screen': 'Screens',
    'sizes.screenList': 'Full HD · 4K · HD · iPad 10.9″–11″ · iPad 4:3 · iPad mini · Android tablet 10–11″ · Android tablet 11–12″ · Galaxy Tab A9 · photo frame 7″ · photo frame 8″ / 10.1″ · photo frame 15.6″ · phone · Instagram · square screen',
    'sizes.templates': 'On each page: one photo, one photo with a white border, 2 side by side or stacked, 3 (one big and 2 small, in a row or stacked), 4 in a grid or a pinwheel, 5 (2 portrait and 3 landscape), 6 in a grid, 9 in a 3 × 3 grid.',

    'features.title': 'Made for thousands of photos, not ten.',
    'private.title': 'Your photos stay on your computer.',
    'private.text': 'Albumist has no account and sends nothing over the internet. It reads the photos in your folders without changing, renaming or moving them, and writes the print files and the video where you choose, to a new folder.',
    'private.from': 'Your photo folder',
    'private.fromNote': 'read only, left untouched',
    'private.appNote': 'runs on your computer',
    'private.to': 'A new folder, for print',
    'private.toNote': 'Pictures/Albumist/Seaside holiday',
    'feat.dates.title': 'Finds the date of every photo',
    'feat.dates.text': 'From the camera’s EXIF data, from Google Takeout JSON files, from names like IMG_20241215_184807 or from folders like “2019 - 07 - Seaside”. When a date is only approximate, it tells you.',
    'feat.folders.title': 'Several folders in one album',
    'feat.folders.text': 'Photos from your phone, your camera and the ones friends sent go into the same album, in date order. Add a folder later and its photos find their place by date; remove one and you can undo it.',
    'feat.arrange.title': 'Photos lay themselves out',
    'feat.arrange.text': 'In the order you took them, portrait photos in portrait slots and landscape in landscape, so as little as possible gets cropped. Duplicates are set aside.',
    'feat.edit.title': 'Rearrange with the mouse',
    'feat.edit.text': 'Drag one photo onto another to swap them, rotate it, choose which part of it stays in the frame, or put two photos in one slot. Every step can be undone.',
    'feat.export.title': 'Files ready for print or screen',
    'feat.export.text': 'JPEG at 300 dpi, at the exact size of every slot in the album, or images at a screen’s exact pixels, in the folder you choose (Albumist remembers it for each album). Before you export, you see which photos lose a lot to cropping and which are too low in resolution for their size.',
    'feat.export.crop': 'crops 34%',
    'feat.export.lowres': 'low resolution',
    'feat.video.title': 'A video of the album',
    'feat.video.text': 'The album becomes a slideshow you can watch right away: photos change with a crossfade, through black, a slide or a zoom, drift slowly like in a documentary (Ken Burns), with the date under each and a title at the start. Then save it as an MP4 video, in HD, Full HD, 4K, for a phone or for a tablet.',
    'feat.platforms.title': 'On Mac and Windows',
    'feat.platforms.text': 'The same app on macOS 14 (Sonoma) or later and on Windows 10 and 11, in English and Romanian. It works offline too.',

    'faq.title': 'Questions',
    'faq.q1': 'Where do my photos go?',
    'faq.a1': 'Nowhere. Albumist works only on your computer: it has no account, sends nothing over the internet, and never changes, renames or deletes anything in your photo folder. Print files are saved separately, in a folder you choose.',
    'faq.q2': 'Which files can it read?',
    'faq.a2': 'JPG, PNG, HEIC (the iPhone photo format), WebP and TIFF. Hidden files and anything that is not a photo are ignored, and a damaged photo is skipped without stopping the rest.',
    'faq.q3': 'The first time I open it, my computer will not let it start. What do I do?',
    'faq.a3intro': 'Version {version} is not yet signed with a developer certificate, so macOS and Windows ask you to confirm the first time it starts. You only do this once.',
    'faq.a3mac': 'In the Applications folder, right-click Albumist, choose Open, then confirm with Open. On macOS 15 or later, after the first try go to System Settings, Privacy & Security, and click “Open Anyway”.',
    'faq.a3win': 'When the SmartScreen window appears, click “More info”, then “Run anyway”.',
    'faq.q4': 'Can I print at home, or do I need a photo lab?',
    'faq.a4': 'Either. For slip-in albums you get one JPEG per photo, at exactly the pocket size (10×15 cm, for example) and 300 dpi, which is what a photo lab asks for. For photobooks you get one file per page. You can also print them at home on photo paper of the right size.',
    'faq.q5': 'Does it need the internet?',
    'faq.a5': 'No. Once installed, Albumist works entirely offline.',
    'faq.q6': 'What happens to photos that do not fit in the album?',
    'faq.a6': 'They are set aside in the list of photos not yet placed. You can put them on a page at any time, add pages, or pick a bigger album.',
    'faq.q7': 'Does it work for a tablet, a digital photo frame or a TV?',
    'faq.a7': 'Yes. Pick a screen album (tablet, digital photo frame, TV, phone) and you get one image per page, at the exact size of the screen in pixels. Or turn the album into an MP4 video, with transitions between the photos, and play it on any phone, TV or computer.',

    'footer.navLabel': 'Footer links',
    'footer.download': 'Download',
    'footer.note': 'This site only remembers the language you chose, in your browser. No cookies, no analytics.',
  },
};

const LOCALES = { ro: 'ro-RO', en: 'en-GB' };
const OS_NAMES = { mac: 'macOS', win: 'Windows' };
const LANG_KEY = 'albumist.lang';

/* ---------- Boot: runs in <head>, before the first paint ---------- */

const state = {
  lang: readStoredLang() || 'ro',
  capacity: 100,
  mockCount: MOCK_FIRST_COUNT,
};
document.documentElement.lang = state.lang;
document.documentElement.classList.add('js', 'i18n-pending');
document.addEventListener('DOMContentLoaded', init);

function init() {
  try {
    buildMock();
    wireLanguage();
    wireCapacity();
    wireDownloads();
    applyLanguage(state.lang, false);
  } catch (err) {
    console.error('Albumist site: setup failed', err);
  } finally {
    document.documentElement.classList.remove('i18n-pending');
  }
  playMock();
}

/* ---------- i18n ---------- */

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
  let value = key in table ? table[key] : STRINGS.ro[key];
  if (value === undefined) {
    console.warn('Albumist site: missing string', key);
    return '';
  }
  if (typeof value !== 'string') return value;
  const all = Object.assign({ version: RELEASE.version }, params || {});
  return value.replace(/\{(\w+)\}/g, (m, name) => (name in all ? String(all[name]) : m));
}

function tPlural(key, n) {
  const forms = t(key);
  const category = new Intl.PluralRules(LOCALES[state.lang]).select(n);
  const form = forms[category] || forms.other;
  return form.replace('{n}', formatNumber(n));
}

function formatNumber(n) {
  return new Intl.NumberFormat(LOCALES[state.lang]).format(n);
}

function applyLanguage(lang, persist) {
  state.lang = lang;
  document.documentElement.lang = lang;
  if (persist) storeLang(lang);

  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-attr]').forEach((el) => {
    el.dataset.i18nAttr.split(';').forEach((pair) => {
      const [attr, key] = pair.split(':');
      el.setAttribute(attr.trim(), t(key.trim()));
    });
  });
  document.title = t('meta.title');
  document.querySelectorAll('.lang-switch button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.lang === lang));
  });

  renderMockText();
  renderFormats();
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

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs || {}).forEach(([k, v]) => node.setAttribute(k, String(v)));
  return node;
}

function hide(id) {
  const node = document.getElementById(id);
  if (node) node.hidden = true;
}

/* ---------- Hero mockup ---------- */

function buildMock() {
  const left = document.getElementById('page-left');
  const right = document.getElementById('page-right');
  const grid = document.getElementById('drawer-grid');
  const slots = LEFT_SLOTS.map((s) => ({ page: left, s })).concat(RIGHT_SLOTS.map((s) => ({ page: right, s })));

  state.mockItems = MOCK_PHOTOS.map((photo, i) => {
    const { page, s } = slots[i];
    const pocket = el('div', 'pocket');
    pocket.style.left = pct(s.x, SPREAD_PAGE.w);
    pocket.style.top = pct(s.y, SPREAD_PAGE.h);
    pocket.style.width = pct(s.w, SPREAD_PAGE.w);
    pocket.style.height = pct(s.h, SPREAD_PAGE.h);
    const img = el('div', 'ph mock-photo s-' + photo.scene);
    img.append(el('span', 'imprint', imprint(photo.date)));
    pocket.append(img);
    page.append(pocket);

    const thumb = el('div', 'thumb');
    thumb.append(el('div', 'ph s-' + photo.scene));
    grid.append(thumb);
    return { photo: img, thumb };
  });
  MOCK_UNPLACED.forEach((photo) => {
    const thumb = el('div', 'thumb');
    thumb.append(el('div', 'ph s-' + photo.scene));
    grid.append(thumb);
  });
}

function pct(part, whole) {
  return (part / whole * 100).toFixed(3) + '%';
}

// The orange date a film camera prints in the corner: 'YY M D.
function imprint(iso) {
  const [y, m, d] = iso.split('-');
  return "'" + y.slice(2) + ' ' + Number(m) + ' ' + Number(d);
}

function renderMockText() {
  const chip = document.getElementById('mock-chip');
  if (chip) chip.textContent = t('mock.slots', { n: formatNumber(state.mockCount), total: formatNumber(MOCK_CAPACITY) });
  const month = document.getElementById('mock-month');
  if (month) {
    const label = new Intl.DateTimeFormat(LOCALES[state.lang], { month: 'long', year: 'numeric' })
      .format(new Date(2025, 6, 1));
    month.textContent = label.charAt(0).toLocaleUpperCase(LOCALES[state.lang]) + label.slice(1);
  }
}

// One orchestrated moment: each photo lifts off its thumbnail in the drawer and drops into its pocket,
// in date order. With reduced motion (or no Web Animations), the album is simply shown filled.
function playMock() {
  const items = state.mockItems || [];
  const finish = (item) => {
    item.photo.classList.remove('is-flying');
    item.thumb.classList.add('is-placed');
  };
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || typeof Element.prototype.animate !== 'function') {
    items.forEach(finish);
    state.mockCount = MOCK_FIRST_COUNT + items.length;
    renderMockText();
    return;
  }

  items.forEach((item, i) => {
    const to = item.photo.getBoundingClientRect();
    const from = item.thumb.getBoundingClientRect();
    const delay = 650 + i * 170;
    let start;
    if (from.width > 0 && to.width > 0) {
      start = {
        transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`,
        opacity: 1,
      };
    } else {
      // Drawer hidden on small screens: the photos settle into place instead.
      start = { transform: 'translateY(-6%) scale(1.04)', opacity: 0 };
    }
    item.photo.classList.add('is-flying');
    const anim = item.photo.animate(
      [start, { transform: 'none', opacity: 1 }],
      { duration: 760, delay, easing: 'cubic-bezier(.22,.8,.26,1)', fill: 'backwards' },
    );
    window.setTimeout(() => item.thumb.classList.add('is-placed'), delay);
    anim.finished.then(() => {
      finish(item);
      state.mockCount += 1;
      renderMockText();
    }).catch(() => finish(item));
  });
}

/* ---------- Formats ---------- */

function sidesFor(fmt, capacity) {
  let sides = Math.ceil(capacity / fmt.slots.length);
  if (sides % 2) sides += 1;
  return sides;
}

function wireCapacity() {
  document.querySelectorAll('input[name="capacity"]').forEach((input) => {
    if (input.checked) state.capacity = Number(input.value);
    input.addEventListener('change', () => {
      if (!input.checked) return;
      const value = Number(input.value);
      if (CAPACITIES.includes(value)) {
        state.capacity = value;
        renderFormats();
      }
    });
  });
}

function renderFormats() {
  const root = document.getElementById('format-groups');
  if (!root) return;
  root.replaceChildren();
  [
    { kind: 'pockets', title: 'formats.pockets', note: 'formats.pocketsNote' },
    { kind: 'photobook', title: 'formats.photobook', note: 'formats.photobookNote' },
  ].forEach((group) => {
    const formats = FORMATS.filter((f) => f.kind === group.kind);
    const hmax = Math.max(...formats.map((f) => f.page.h), group.kind === 'photobook' ? CUSTOM_DRAWING.h : 0);

    const section = el('div', 'fmt-group');
    const head = el('div', 'fmt-group-head');
    head.append(el('h3', '', t(group.title)), el('p', '', t(group.note)));
    const row = el('ul', 'fmt-row');
    row.style.setProperty('--hmax', String(hmax));

    formats.forEach((fmt, fi) => row.append(formatItem(fmt, fi)));
    if (group.kind === 'photobook') row.append(customItem());

    section.append(head, row);
    root.append(section);
  });

  const screens = el('div', 'fmt-group');
  const head = el('div', 'fmt-group-head');
  head.append(el('h3', '', t('formats.screen')), el('p', '', t('formats.screenNote')));
  const row = el('ul', 'fmt-row fmt-row-screens');
  row.style.setProperty('--hmax', String(Math.max(...SCREENS.map((s) => s.mm.h)) + 24));
  SCREENS.forEach((s, i) => row.append(screenItem(s, i)));
  screens.append(head, row);
  root.append(screens);
  renderSizes();
}

/** A screen album: the device drawn around one photo, with its pixel size. */
function screenItem(scr, index) {
  const name = t('fmt.' + scr.id);
  const { w, h } = scr.mm;
  const bezel = scr.device === 'frame' ? 12 : 7;
  const stand = scr.device === 'tv' ? 24 : 0;
  const W = w + bezel * 2, H = h + bezel * 2 + stand;
  const item = el('li', 'fmt fmt-screen');
  item.style.setProperty('--w', String(W));

  const draw = el('div', 'fmt-draw');
  const drawing = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': name + ', ' + scr.px.w + '×' + scr.px.h + ' px' });
  if (stand) drawing.append(svg('path', { class: 'fd-stand', d: `M${W / 2 - 34} ${H - 2}h68M${W / 2} ${h + bezel * 2}v${stand - 2}` }));
  drawing.append(svg('rect', { class: scr.device === 'frame' ? 'fd-frame' : 'fd-bezel', x: 0, y: 0, width: W, height: h + bezel * 2, rx: scr.device === 'frame' ? 3 : 9 }));
  const tone = index % 4;
  const horizon = h * HORIZONS[tone];
  drawing.append(svg('rect', { class: 'fd-sky-' + tone, x: bezel, y: bezel, width: w, height: h }));
  drawing.append(svg('rect', { class: 'fd-ground-' + tone, x: bezel, y: bezel + horizon, width: w, height: h - horizon }));
  draw.append(drawing);

  const cap = el('div', 'fmt-cap');
  cap.append(el('p', 'fmt-name', name));
  cap.append(el('p', 'fmt-meta', t('formats.screenMeta', { w: scr.px.w, h: scr.px.h })));
  cap.append(el('p', 'fmt-pages', tPlural('formats.screens', state.capacity)));
  item.append(draw, cap);
  return item;
}

function renderSizes() {
  const root = document.getElementById('size-list');
  if (!root) return;
  root.replaceChildren();
  SIZE_GROUPS.forEach((g) => {
    const row = el('div', 'size-row');
    const dd = el('dd', 'size-chips');
    if (g.list) dd.append(el('span', 'size-text', t(g.list)));
    else g.items.forEach((name) => dd.append(el('span', 'size-chip', name)));
    row.append(el('dt', '', t(g.key)), dd);
    root.append(row);
  });
}

function formatItem(fmt, index) {
  const name = t('fmt.' + fmt.id);
  const item = el('li', 'fmt');
  item.style.setProperty('--w', String(fmt.page.w));

  const draw = el('div', 'fmt-draw');
  const drawing = svg('svg', {
    viewBox: `0 0 ${fmt.page.w} ${fmt.page.h}`,
    role: 'img',
    'aria-label': t('formats.drawing', { name, w: fmt.page.w, h: fmt.page.h }),
  });
  drawing.append(svg('rect', { class: 'fd-page', x: 0, y: 0, width: fmt.page.w, height: fmt.page.h, rx: 1.5 }));
  fmt.slots.forEach((s, si) => {
    // Each slot reads as a small photo: a sky over a ground, the horizon at a varying height.
    const tone = (index + si) % 4;
    const horizon = s.h * HORIZONS[tone];
    drawing.append(svg('rect', { class: 'fd-sky-' + tone, x: s.x, y: s.y, width: s.w, height: s.h }));
    drawing.append(svg('rect', { class: 'fd-ground-' + tone, x: s.x, y: s.y + horizon, width: s.w, height: s.h - horizon }));
    if (fmt.kind === 'pockets') {
      drawing.append(svg('rect', { class: 'fd-pocket', x: s.x, y: s.y, width: s.w, height: s.h }));
    }
  });
  draw.append(drawing);

  const cap = el('div', 'fmt-cap');
  cap.append(el('p', 'fmt-name', name));
  cap.append(el('p', 'fmt-meta', tPlural('formats.perPage', fmt.slots.length)));
  const sides = sidesFor(fmt, state.capacity);
  // every preset x capacity fits: the app allows up to 500 sides (formats.MAX_SIDES), 500 photos at 1 per page
  cap.append(el('p', 'fmt-pages', tPlural('formats.pages', sides)));

  item.append(draw, cap);
  return item;
}

function customItem() {
  const { w, h } = CUSTOM_DRAWING;
  const item = el('li', 'fmt fmt-custom');
  item.style.setProperty('--w', String(w));

  const draw = el('div', 'fmt-draw');
  const drawing = svg('svg', { viewBox: `-14 -14 ${w + 14} ${h + 14}`, 'aria-hidden': 'true', focusable: 'false' });
  drawing.append(svg('rect', { class: 'fd-custom-page', x: 0, y: 0, width: w - 14, height: h - 14, rx: 2 }));
  const cols = 3;
  const rows = 3;
  const gap = 8;
  const margin = 14;
  const cw = (w - 14 - margin * 2 - gap * (cols - 1)) / cols;
  const ch = (h - 14 - margin * 2 - gap * (rows - 1)) / rows;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      drawing.append(svg('rect', { class: 'fd-dash', x: margin + c * (cw + gap), y: margin + r * (ch + gap), width: cw, height: ch, rx: 1 }));
    }
  }
  // Dimension ticks along the top and left edges.
  drawing.append(svg('path', { class: 'fd-dim', d: `M0 -8H${w - 14}M0 -12v8M${w - 14} -12v8M-8 0V${h - 14}M-12 0h8M-12 ${h - 14}h8` }));
  draw.append(drawing);

  const cap = el('div', 'fmt-cap');
  cap.append(el('p', 'fmt-name', t('formats.customTitle')), el('p', 'fmt-meta', t('formats.customText')));
  item.append(draw, cap);
  return item;
}

/* ---------- Downloads ---------- */

function detectPlatform() {
  const ua = navigator.userAgent || '';
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  const touchMac = /Mac/i.test(platform) && navigator.maxTouchPoints > 1; // iPadOS reports a Mac
  if (/Android|iPhone|iPad|iPod/i.test(ua) || touchMac) return 'mobile';
  if (/Win/i.test(platform) || /Windows/i.test(ua)) return 'win';
  return 'mac';
}

function wireDownloads() {
  const links = Array.from(document.querySelectorAll('.downloads a[data-os]'));
  // Served from this computer (site/serve.sh or a file): the local builds; anywhere else: the GitHub Release.
  const local = location.protocol === 'file:' || ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  links.forEach((link) => {
    link.href = (local ? RELEASE.files : RELEASE.published)[link.dataset.os];
  });

  // The button for this computer goes first and is the primary one.
  const platform = detectPlatform();
  if (platform === 'win') {
    const win = links.find((l) => l.dataset.os === 'win');
    const mac = links.find((l) => l.dataset.os === 'mac');
    win.className = 'btn btn-primary';
    mac.className = 'btn btn-secondary';
    win.parentNode.insertBefore(win, mac);
  }
  if (platform === 'mobile') document.getElementById('dl-mobile').hidden = false;

  // When the page is served over http and a package is not there yet, say so instead of
  // sending the visitor to an error page. Same-origin HEAD only; nothing leaves the machine.
  if (local && (location.protocol === 'http:' || location.protocol === 'https:')) {
    links.forEach((link) => {
      fetch(link.href, { method: 'HEAD', cache: 'no-store' })
        .then((res) => { link.dataset.available = res.ok ? 'yes' : (res.status === 404 ? 'no' : 'unknown'); })
        .catch(() => { link.dataset.available = 'unknown'; });
    });
  }
  links.forEach((link) => {
    link.addEventListener('click', (event) => {
      if (link.dataset.available !== 'no') return;
      event.preventDefault();
      const note = document.getElementById('dl-missing');
      note.textContent = t('hero.missing', { os: OS_NAMES[link.dataset.os] });
      note.hidden = false;
    });
  });
}
