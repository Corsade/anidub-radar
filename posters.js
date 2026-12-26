// Only public calendar IDs reach this module. Never pass imported list data here.
const posterCache = new Map();
const posterBatch = new Map();
const jikanCache = new Map();
const jikanQueue = [];
const loadedUrls = new Set();
const POSTER_KEY = 'anidub:posters:v1';
const POSTER_TTL = 7 * 86400000;
const ANILIST_BATCH_SIZE = 50;
const ANILIST_QUERY = 'query ($ids: [Int]) { Page(perPage: 50) { media(idMal_in: $ids, type: ANIME) { idMal coverImage { large extraLarge } } } }';
const saved = new Map();
function safeImage(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && ['cdn.myanimelist.net', 's4.anilist.co'].includes(url.hostname) ? url.href : null; }
  catch { return null; }
}
try {
  const rows = JSON.parse(localStorage.getItem(POSTER_KEY) || '[]');
  if (Array.isArray(rows)) for (const row of rows.slice(-500)) {
    if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || row[0] <= 0 || !row[1]) continue;
    const value = row[1], now = Date.now();
    const url = safeImage(value.url);
    if (url && Number.isFinite(value.expires) && value.expires > now && value.expires <= now + POSTER_TTL) {
      saved.set(row[0], {url, expires:value.expires});
    }
  }
} catch { /* Storage can be disabled; in-memory caching still works. */ }
function persist() {
  const now = Date.now();
  for (const [id, entry] of saved) if (entry.expires <= now) saved.delete(id);
  while (saved.size > 500) saved.delete(saved.keys().next().value);
  try { localStorage.setItem(POSTER_KEY, JSON.stringify([...saved])); } catch { /* Best effort. */ }
}
function forgetPoster(id) {
  saved.delete(id); posterCache.delete(id); jikanCache.delete(id); persist();
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let anilistRunning = false;
let anilistPausedUntil = 0;
let anilistScheduled = false;
// Shared by poster and title lookups so both respect one rate limit. Returns null on any failure.
export async function anilistRequest(query, variables) {
  while (anilistPausedUntil > Date.now()) await delay(anilistPausedUntil - Date.now());
  anilistPausedUntil = Date.now() + 2100;
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('https://graphql.anilist.co', {
      method:'POST', headers:{'Content-Type':'application/json'}, credentials:'omit', referrerPolicy:'no-referrer', signal:controller.signal,
      body:JSON.stringify({query, variables})
    });
    if (response.status === 429) {
      const retry = Number(response.headers.get('Retry-After'));
      anilistPausedUntil = Date.now() + Math.max(60000, Math.min(Number.isFinite(retry) ? retry * 1000 : 60000, 300000));
    }
    if (!response.ok) return null;
    return (await response.json())?.data || null;
  } catch { return null; }
  finally { clearTimeout(timeout); }
}
async function fetchAniListBatch(ids) {
  const urls = new Map();
  const wanted = new Set(ids);
  // A failed batch returns no URLs and falls back to Jikan.
  const media = (await anilistRequest(ANILIST_QUERY, {ids}))?.Page?.media;
  if (Array.isArray(media)) for (const item of media) {
    const id = item?.idMal;
    if (!Number.isSafeInteger(id) || !wanted.has(id) || urls.has(id)) continue;
    const url = safeImage(item.coverImage?.large) || safeImage(item.coverImage?.extraLarge);
    if (url) urls.set(id, url);
  }
  return urls;
}
async function processPosterBatch() {
  if (anilistRunning) return;
  anilistRunning = true;
  while (posterBatch.size) {
    const jobs = [];
    for (const [id, job] of posterBatch) {
      posterBatch.delete(id);
      if (!job.targets.some(target => target.isConnected && !target.closest('.compact'))) {
        posterCache.delete(id); job.resolve(null); continue;
      }
      jobs.push(job);
      if (jobs.length === ANILIST_BATCH_SIZE) break;
    }
    if (!jobs.length) continue;
    const urls = await fetchAniListBatch(jobs.map(job => job.id));
    const now = Date.now();
    let changed = false;
    for (const job of jobs) {
      const url = urls.get(job.id) || null;
      job.expires = url ? now + POSTER_TTL : now + 60000;
      if (url) { saved.set(job.id, {url, expires:now + POSTER_TTL}); changed = true; }
      job.resolve(url);
    }
    if (changed) persist();
  }
  anilistRunning = false;
}
function getPoster(id, target) {
  const stored = saved.get(id);
  if (stored?.url && stored.expires > Date.now()) return Promise.resolve(stored.url);
  let job = posterCache.get(id);
  if (job && job.expires < Date.now()) { posterCache.delete(id); job = null; }
  if (!job) {
    job = {id, targets:[], expires:Infinity};
    job.promise = new Promise(resolve => { job.resolve = resolve; });
    posterCache.set(id, job); posterBatch.set(id, job);
  }
  if (!job.targets.includes(target)) job.targets.push(target);
  if (!anilistScheduled) {
    anilistScheduled = true;
    queueMicrotask(() => { anilistScheduled = false; void processPosterBatch(); });
  }
  return job.promise;
}
let jikanRunning = false;
let jikanPausedUntil = 0;
async function processJikanQueue() {
  if (jikanRunning) return;
  jikanRunning = true;
  while (jikanQueue.length) {
    const job = jikanQueue.shift();
    if (!job.targets.some(target => target.isConnected && !target.closest('.compact'))) {
      jikanCache.delete(job.id); job.resolve(null); continue;
    }
    await delay(Math.max(0, jikanPausedUntil - Date.now()));
    if (!job.targets.some(target => target.isConnected && !target.closest('.compact'))) {
      jikanCache.delete(job.id); job.resolve(null); continue;
    }
    jikanPausedUntil = Math.max(jikanPausedUntil, Date.now() + 500);
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000);
    let url = null;
    try {
      const response = await fetch(`https://api.jikan.moe/v4/anime/${job.id}`, {
        signal:controller.signal, credentials:'omit', referrerPolicy:'no-referrer'
      });
      if (response.status === 429) jikanPausedUntil = Date.now() + 60000;
      if (response.ok) {
        const {data} = await response.json();
        if (Number(data?.mal_id) === job.id) {
          url = safeImage(data.images?.webp?.image_url || data.images?.webp?.large_image_url || data.images?.jpg?.image_url || data.images?.jpg?.large_image_url);
        }
      }
    } catch { /* Poster fallback failures never block the calendar. */ }
    finally { clearTimeout(timeout); }
    const now = Date.now();
    job.expires = url ? now + POSTER_TTL : now + 60000;
    if (url) { saved.set(job.id, {url, expires:now + POSTER_TTL}); persist(); }
    job.resolve(url);
  }
  jikanRunning = false;
}
function getJikanPoster(id, target) {
  const stored = saved.get(id);
  if (stored?.url && stored.expires > Date.now()) return Promise.resolve(stored.url);
  let job = jikanCache.get(id);
  if (job && job.expires < Date.now()) { jikanCache.delete(id); job = null; }
  if (!job) {
    job = {id, targets:[], expires:Infinity};
    job.promise = new Promise(resolve => { job.resolve = resolve; });
    jikanCache.set(id, job); jikanQueue.push(job);
  }
  if (!job.targets.includes(target)) job.targets.push(target);
  void processJikanQueue();
  return job.promise;
}
function loadImage(target, url, id) {
  if (target.dataset.loading === 'true' || target.classList.contains('has-poster')) return;
  const fail = () => {
    target.dataset.loading = 'false'; target.classList.add('poster-failed');
    target.querySelector('.poster-label').textContent = 'Poster unavailable';
  };
  if (!url) { fail(); return; }
  target.classList.remove('poster-failed'); target.dataset.loading = 'true';
  const image = new Image();
  image.alt = ''; image.decoding = 'async'; image.referrerPolicy = 'no-referrer';
  const finish = instant => {
    clearTimeout(timeout); image.onload = null; image.onerror = null;
    loadedUrls.add(url);
    target.dataset.loading = 'false';
    if (instant) target.classList.add('instant');
    target.classList.add('has-poster');
  };
  const timeout = setTimeout(() => image.onerror(), 15000);
  image.onload = () => finish(false);
  image.onerror = () => {
    clearTimeout(timeout); image.onload = null; image.onerror = null;
    image.remove(); loadedUrls.delete(url);
    if (saved.get(id)?.url === url) forgetPoster(id);
    fail();
  };
  image.src = url; target.append(image);
  if ((image.complete && image.naturalWidth > 0) || loadedUrls.has(url)) finish(true);
}
async function loadCard(card) {
  if (card.dataset.loading === 'true' || card.closest('.compact')) return;
  const poster = card.querySelector('.poster');
  if (poster.classList.contains('has-poster')) return;
  card.dataset.loading = 'true';
  const id = Number(card.dataset.malId);
  let url = await getPoster(id, card);
  if (!url && card.isConnected && !card.closest('.compact')) url = await getJikanPoster(id, card);
  card.dataset.loading = 'false';
  if (!card.isConnected || card.closest('.compact')) return;
  loadImage(poster, url, id);
}
export function retryPosters(container) {
  if (container.classList.contains('compact')) return;
  const cards = [...container.querySelectorAll('.event[data-mal-id]')].filter(card => card.querySelector('.poster-failed'));
  for (const card of cards) forgetPoster(Number(card.dataset.malId));
  for (const card of cards) void loadCard(card);
}
const observer = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.isIntersecting) { observer.unobserve(entry.target); void loadCard(entry.target); }
}, {rootMargin:'250px'}) : null;
export function observePosters(container) {
  observer?.disconnect();
  if (container.classList.contains('compact')) return;
  for (const card of container.querySelectorAll('.event[data-mal-id]')) {
    if (card.querySelector('.poster.has-poster')) continue;
    void getPoster(Number(card.dataset.malId), card);
    if (observer) observer.observe(card); else void loadCard(card);
  }
}
