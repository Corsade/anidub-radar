// Restores MAL IDs for calendar events that arrive without one.
// Only public calendar titles reach this module. Never pass imported list data here.
import { TITLE_IDS } from './title-ids.js?v=2e998fd5fd4b';
import { anilistRequest } from './posters.js?v=2e998fd5fd4b';
const LOOKUP_KEY = 'anidub:title-ids:v1';
const FOUND_TTL = 90 * 86400000, MISS_TTL = 86400000;
const BATCH_SIZE = 10, MAX_AGE_YEARS = 5;
export const normalizeTitle = title => String(title ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const known = new Map(TITLE_IDS.map(([id, title]) => [normalizeTitle(title), id]));
const lookups = new Map();
const validId = id => Number.isSafeInteger(id) && id > 0;
try {
  const rows = JSON.parse(localStorage.getItem(LOOKUP_KEY) || '[]'), now = Date.now();
  if (Array.isArray(rows)) for (const row of rows.slice(-500)) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[1]) continue;
    const {id, expires} = row[1];
    if ((id === null || validId(id)) && Number.isFinite(expires) && expires > now && expires <= now + FOUND_TTL) lookups.set(row[0], {id, expires});
  }
} catch { /* Storage can be disabled; in-memory lookups still work. */ }
function persist() {
  while (lookups.size > 500) lookups.delete(lookups.keys().next().value);
  try { localStorage.setItem(LOOKUP_KEY, JSON.stringify([...lookups])); } catch { /* Best effort. */ }
}
export function applyTitleIds(events) {
  let changed = false;
  for (const event of events) {
    if (event.malId) continue;
    const key = normalizeTitle(event.title);
    const id = known.get(key) || lookups.get(key)?.id;
    if (!key || !id) continue;
    event.malId = id; event.url = `https://myanimelist.net/anime/${id}`; changed = true;
  }
  return changed;
}
// Accept only an identical title or synonym that points to one recent anime.
// A close match could be another season, or the original of a remake.
export function pickExactMatch(title, media, year) {
  const key = normalizeTitle(title);
  if (!key || !Array.isArray(media)) return null;
  const recent = media.filter(item => validId(item?.idMal) && item.startDate?.year >= year - MAX_AGE_YEARS);
  const same = names => names.some(name => normalizeTitle(name) === key);
  const only = items => { const ids = new Set(items.map(item => item.idMal)); return ids.size === 1 ? [...ids][0] : null; };
  const byTitle = recent.filter(item => same([item.title?.english, item.title?.romaji]));
  return byTitle.length ? only(byTitle) : only(recent.filter(item => same(item.synonyms || [])));
}
let running = false;
export async function lookUpTitles(events, retryMisses = false) {
  if (running) return false;
  running = true;
  try {
    const wanted = new Map(), now = Date.now();
    for (const event of events) {
      const key = normalizeTitle(event.title), saved = lookups.get(key);
      if (event.malId || !key || (saved && saved.expires > now && !(retryMisses && saved.id === null))) continue;
      wanted.set(key, {title: event.title, year: Number(event.date.slice(0, 4))});
    }
    const rows = [...wanted];
    for (let start = 0; start < rows.length; start += BATCH_SIZE) {
      const batch = rows.slice(start, start + BATCH_SIZE);
      const query = `query (${batch.map((_, i) => `$t${i}: String`).join(', ')}) { ${batch.map((_, i) =>
        `r${i}: Page(perPage: 6) { media(search: $t${i}, type: ANIME) { idMal startDate { year } title { romaji english } synonyms } }`).join(' ')} }`;
      const data = await anilistRequest(query, Object.fromEntries(batch.map(([, row], i) => [`t${i}`, row.title])));
      if (!data) break; // Outage or rate limit: try again on the next load, without recording misses.
      batch.forEach(([key, row], i) => {
        const media = data[`r${i}`]?.media;
        if (!Array.isArray(media)) return;
        const id = pickExactMatch(row.title, media, row.year);
        lookups.set(key, {id, expires: Date.now() + (id ? FOUND_TTL : MISS_TTL)});
      });
      persist();
    }
  } finally { running = false; }
  return applyTitleIds(events);
}
