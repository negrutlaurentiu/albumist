// What the album, export and film screens say when photos of an album have no picture to print: which ones, why, and
// what to do about it. The reasons come from store/photos.js (checkPhotos); each gets its own banner, because the way out
// differs: allow access, download from Google Photos, or choose the photos again.
import { t, registerStrings } from '../i18n.js';
import { el, add, button, toast } from '../app.js';
import { access, openPhotosApp, openSettings, requestAccess } from '../import/gallery.js';
import { edIcon } from './cell-sheet.js';

const NAMES_SHOWN = 3;
export const REASONS = ['denied', 'partial', 'gone', 'copy', 'failed'];

export const STRINGS = {
  ro: {
    'miss.denied_title': 'Albumist nu mai are acces la poze',
    'miss.denied_text': { one: 'O poză din album e doar în galeria telefonului. Permite accesul ca s-o pot pune în export și în film.', few: '{n} poze din album sunt doar în galeria telefonului. Permite accesul ca să le pot pune în export și în film.', other: '{n} de poze din album sunt doar în galeria telefonului. Permite accesul ca să le pot pune în export și în film.' },
    'miss.partial_title': 'Albumist vede doar o parte din poze',
    'miss.partial_text': { one: 'O poză din album nu e printre cele permise sau nu mai e pe telefon. Permite toate pozele; dacă tot lipsește, descarc-o din nou din Google Photos.', few: '{n} poze din album nu sunt printre cele permise sau nu mai sunt pe telefon. Permite toate pozele; dacă tot lipsesc, descarcă-le din nou din Google Photos.', other: '{n} de poze din album nu sunt printre cele permise sau nu mai sunt pe telefon. Permite toate pozele; dacă tot lipsesc, descarcă-le din nou din Google Photos.' },
    'miss.gone_title': { one: 'O poză din album nu mai e pe telefon', few: '{n} poze din album nu mai sunt pe telefon', other: '{n} de poze din album nu mai sunt pe telefon' },
    'miss.gone_text': { one: 'A fost ștearsă, modificată sau a rămas doar în Google Photos. Rămâne la locul ei în album, dar n-o pot pune în export sau în film. Descarc-o din nou din Google Photos și o găsesc singur. Dacă tot lipsește, alege-o din nou.', other: 'Au fost șterse, modificate sau au rămas doar în Google Photos. Rămân la locul lor în album, dar nu le pot pune în export sau în film. Descarcă-le din nou din Google Photos și le găsesc singur. Dacă tot lipsesc, alege-le din nou.' },
    'miss.copy_title': 'Browserul a șters copiile unor poze',
    'miss.copy_text': { one: 'O poză apare ca „lipsă” și nu intră în export sau în film. Alege-o din nou din galerie și o refac; albumul rămâne cum e.', few: '{n} poze apar ca „lipsă” și nu intră în export sau în film. Alege-le din nou din galerie și le refac; albumul rămâne cum e.', other: '{n} de poze apar ca „lipsă” și nu intră în export sau în film. Alege-le din nou din galerie și le refac; albumul rămâne cum e.' },
    'miss.failed_title': 'Nu am putut verifica pozele de pe telefon',
    'miss.failed_text': { one: 'O poză din album e doar în galeria telefonului, iar telefonul nu a răspuns.', few: '{n} poze din album sunt doar în galeria telefonului, iar telefonul nu a răspuns.', other: '{n} de poze din album sunt doar în galeria telefonului, iar telefonul nu a răspuns.' },
    'miss.names_more': '{names} și încă {n}',
    'miss.allow': 'Permite accesul',
    'miss.allow_all': 'Permite toate pozele',
    'miss.photos_app': 'Deschide Google Photos',
    'miss.photos_app_failed': 'Google Photos nu s-a deschis. Verifică dacă e instalat.',
    'miss.again': 'Alege-le din nou',
    'miss.show': 'Arată-mi-le pe rând',
  },
  en: {
    'miss.denied_title': 'Albumist no longer has access to your photos',
    'miss.denied_text': { one: '1 photo of the album is only in your phone\'s gallery. Allow access so I can put it in the export and the film.', other: '{n} photos of the album are only in your phone\'s gallery. Allow access so I can put them in the export and the film.' },
    'miss.partial_title': 'Albumist sees only some of your photos',
    'miss.partial_text': { one: '1 photo of the album is not among the allowed ones, or is no longer on the phone. Allow all photos; if it is still missing, download it again from Google Photos.', other: '{n} photos of the album are not among the allowed ones, or are no longer on the phone. Allow all photos; if they are still missing, download them again from Google Photos.' },
    'miss.gone_title': { one: '1 photo of the album is no longer on the phone', other: '{n} photos of the album are no longer on the phone' },
    'miss.gone_text': { one: 'It was deleted, changed, or is now only in Google Photos. It keeps its place in the album, but I cannot put it in the export or the film. Download it again from Google Photos and I will find it. If it is still missing, pick it again.', other: 'They were deleted, changed, or are now only in Google Photos. They keep their places in the album, but I cannot put them in the export or the film. Download them again from Google Photos and I will find them. If they are still missing, pick them again.' },
    'miss.copy_title': 'The browser removed the copies of some photos',
    'miss.copy_text': { one: '1 photo shows as "missing" and is left out of the export and the film. Pick it again from your gallery and I will make it again; the album stays as it is.', other: '{n} photos show as "missing" and are left out of the export and the film. Pick them again from your gallery and I will make them again; the album stays as it is.' },
    'miss.failed_title': 'I could not check the photos on the phone',
    'miss.failed_text': { one: '1 photo of the album is only in your phone\'s gallery, and the phone did not answer.', other: '{n} photos of the album are only in your phone\'s gallery, and the phone did not answer.' },
    'miss.names_more': '{names} and {n} more',
    'miss.allow': 'Allow access',
    'miss.allow_all': 'Allow all photos',
    'miss.photos_app': 'Open Google Photos',
    'miss.photos_app_failed': 'Google Photos did not open. Check that it is installed.',
    'miss.again': 'Pick them again',
    'miss.show': 'Show them one by one',
  },
};
registerStrings(STRINGS);

/** The missing photos among `ids`, by reason: [{reason, ids}], what the user can settle soonest first. */
export function missingGroups(why, ids) {
  const out = [];
  for (const reason of REASONS) {
    const hit = [...new Set(ids)].filter((id) => why[id] === reason);
    if (hit.length) out.push({ reason, ids: hit });
  }
  return out;
}

/** "a.jpg, b.jpg, c.jpg and 4 more" */
export function namesText(ids, photos) {
  const names = ids.slice(0, NAMES_SHOWN).map((id) => (photos[id] && photos[id].name) || id).join(', ');
  return ids.length > NAMES_SHOWN ? t('miss.names_more', { names, n: ids.length - NAMES_SHOWN }) : names;
}

/** Ask Android for the photos, or open the settings when it asks no more. The answer comes through gallery.onAccess. */
function allow() {
  if (['dialog', 'all'].includes(access().ask)) requestAccess();
  else openSettings();
}

/**
 * One banner per reason for the missing photos among `ids`. `pickAgain()` opens Add photos, `retry()` checks once more,
 * `show(ids)` (optional) brings one of them into view, the next one at each tap.
 */
export function missingBanners(why, ids, photos, { pickAgain, retry, show = null }) {
  return missingGroups(why, ids).map(({ reason, ids: hit }) => {
    const n = hit.length;
    const box = el('section', 'banner warn');
    box.dataset.reason = reason;
    const ic = el('div', 'banner-icon');
    ic.append(edIcon('alert', 22));
    const text = el('div', 'banner-text');
    add(text, el('p', 'banner-title', t(`miss.${reason}_title`, { n })), el('p', 'banner-sub', t(`miss.${reason}_text`, { n })),
      el('p', 'banner-sub', namesText(hit, photos)));
    const act = (label, fn, iconName = null) => text.append(button(t(label), { kind: 'secondary', iconName, onClick: fn }));
    if (reason === 'denied') act('miss.allow', allow);
    if (reason === 'partial') act('miss.allow_all', allow);
    if (reason === 'gone' && access().photosApp) {
      act('miss.photos_app', () => { if (!openPhotosApp()) toast(t('miss.photos_app_failed'), 'error'); });
    }
    if (reason === 'gone' || reason === 'copy') act('miss.again', pickAgain, 'imagePlus');
    if (reason === 'failed') act('common.retry', retry, 'refresh');
    if (show) act('miss.show', () => show(hit));
    add(box, ic, text);
    return box;
  });
}
