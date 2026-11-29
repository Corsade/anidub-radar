// Only public calendar IDs reach this module. Never pass imported list data here.
const cache = new Map();
const queue = [];
const posterCache = new Map();
const posterBatch = new Map();
const loadedUrls = new Set();
const POSTER_KEY = 'anidub:posters:v1';
const POSTER_TTL = 7 * 86400000;
const SCORE_TTL = 86400000;
const ANILIST_BATCH_SIZE = 50;
const ANILIST_QUERY = 'query ($ids: [Int]) { Page(perPage: 50) { media(idMal_in: $ids, type: ANIME) { idMal coverImage { large extraLarge } } } }';
const saved = new Map();
const validScore = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 10;
function safeImage(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && ['cdn.myanimelist.net', 's4.anilist.co'].includes(url.hostname) ? url.href : null; }
  catch { return null; }
}
try {
  const rows = JSON.parse(localStorage.getItem(POSTER_KEY) || '[]');
  if (Array.isArray(rows)) for (const row of rows.slice(-500)) {
    if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || row[0] <= 0 || !row[1]) continue;
    const value = row[1], now = Date.now();
    const imageValid = safeImage(value.url) && Number.isFinite(value.expires) && value.expires > now && value.expires <= now + POSTER_TTL;
    const ratingValid = value.scoreAvailable !== false && (value.score === null || validScore(value.score)) && Number.isFinite(value.scoreExpires) && value.scoreExpires > now && value.scoreExpires <= now + SCORE_TTL && Number.isFinite(value.checkedAt) && value.checkedAt <= now;
    if (imageValid || ratingValid) saved.set(row[0], {
      url:imageValid ? value.url : null, expires:imageValid ? value.expires : 0,
      scoreAvailable:ratingValid, score:ratingValid ? value.score : null, scoreExpires:ratingValid ? value.scoreExpires : 0,
      checkedAt:ratingValid ? value.checkedAt : 0,
      scoredBy:Number.isSafeInteger(value.scoredBy) && value.scoredBy > 0 ? value.scoredBy : null
    });
  }
} catch { /* Storage can be disabled; in-memory caching still works. */ }
function persist() {
  for (const [id, entry] of saved) if (Math.max(entry.expires, entry.scoreExpires) <= Date.now()) saved.delete(id);
  while (saved.size > 500) saved.delete(saved.keys().next().value);
  try { localStorage.setItem(POSTER_KEY, JSON.stringify([...saved])); } catch { /* Best effort. */ }
}
function forgetFailed(id, clearPoster, clearRating) {
  const entry = saved.get(id);
  if (clearPoster) {
    posterCache.delete(id);
    if (entry) { entry.url = null; entry.expires = 0; }
  }
  if (clearRating) {
    cache.delete(id);
    if (entry) { entry.scoreAvailable = false; entry.score = null; entry.scoredBy = null; entry.scoreExpires = 0; entry.checkedAt = 0; }
  } else if (clearPoster) {
    cache.delete(id);
  }
  if (entry && !entry.url && !entry.scoreAvailable) saved.delete(id);
  persist();
}
let running = false;
let pausedUntil = 0;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let anilistRunning = false;
let anilistPausedUntil = 0;
let anilistScheduled = false;
async function fetchAniListBatch(ids) {
  const urls = new Map();
  const wanted = new Set(ids);
  await delay(Math.max(0, anilistPausedUntil - Date.now()));
  anilistPausedUntil = Math.max(anilistPausedUntil, Date.now() + 2100);
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('https://graphql.anilist.co', {
      method:'POST', headers:{'Content-Type':'application/json'}, credentials:'omit', referrerPolicy:'no-referrer', signal:controller.signal,
      body:JSON.stringify({query:ANILIST_QUERY, variables:{ids}})
    });
    if (response.status === 429) {
      const retry = Number(response.headers.get('Retry-After'));
      anilistPausedUntil = Date.now() + Math.max(60000, Math.min(Number.isFinite(retry) ? retry * 1000 : 60000, 300000));
    }
    if (!response.ok) return urls;
    const {data} = await response.json();
    const media = data?.Page?.media;
    if (Array.isArray(media)) for (const item of media) {
      const id = item?.idMal;
      if (!Number.isSafeInteger(id) || !wanted.has(id) || urls.has(id)) continue;
      const url = safeImage(item.coverImage?.large) || safeImage(item.coverImage?.extraLarge);
      if (url) urls.set(id, url);
    }
  } catch { /* Poster batch failure falls back to Jikan. */ }
  finally { clearTimeout(timeout); }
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
      if (url) {
        const existing = saved.get(job.id);
        saved.set(job.id, {
          ...(existing || {scoreAvailable:false, score:null, scoredBy:null, scoreExpires:0, checkedAt:0}),
          url, expires:now + POSTER_TTL
        });
        changed = true;
      }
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
async function processQueue() {
  if (running) return;
  running = true;
  while (queue.length) {
    const job = queue.shift();
    if (!job.targets.some(target => target.isConnected)) { cache.delete(job.id); job.resolve(null); continue; }
    await delay(Math.max(0, pausedUntil - Date.now()));
    if (!job.targets.some(target => target.isConnected)) { cache.delete(job.id); job.resolve(null); continue; }
    pausedUntil = Math.max(pausedUntil, Date.now() + 500);
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000);
    const existing = saved.get(job.id);
    let metadata = existing?.scoreExpires > Date.now() ? {...existing} : null;
    try {
      if (!metadata) {
        const response = await fetch(`https://api.jikan.moe/v4/anime/${job.id}`, {
          signal:controller.signal, credentials:'omit', referrerPolicy:'no-referrer'
        });
        if (response.status === 429) pausedUntil = Date.now() + 60000;
        if (response.ok) {
          const {data} = await response.json();
          if (Number(data?.mal_id) === job.id) {
            const now = Date.now();
            const jikanUrl = safeImage(data.images?.webp?.image_url || data.images?.webp?.large_image_url || data.images?.jpg?.image_url || data.images?.jpg?.large_image_url);
            metadata = {
              url:jikanUrl, expires:jikanUrl ? now + POSTER_TTL : 0,
              scoreAvailable:true, score:validScore(data.score) ? data.score : null,
              scoredBy:Number.isSafeInteger(data.scored_by) && data.scored_by > 0 ? data.scored_by : null,
              scoreExpires:now + SCORE_TTL, checkedAt:now
            };
          }
        }
      }
    } catch { /* Artwork and rating failures never block the calendar. */ }
    finally { clearTimeout(timeout); }
    const latest = saved.get(job.id);
    if (latest?.url && latest.expires > Date.now()) {
      metadata = {
        ...(metadata || {scoreAvailable:false, score:null, scoredBy:null, scoreExpires:0, checkedAt:0}),
        url:latest.url, expires:latest.expires
      };
    }
    job.expires = metadata?.scoreExpires > Date.now() ? metadata.scoreExpires : Date.now() + 60000;
    if (metadata) { saved.set(job.id, metadata); persist(); }
    job.resolve(metadata);
  }
  running = false;
}
function getMetadata(id, target) {
  const stored = saved.get(id);
  if (stored?.scoreExpires > Date.now()) return Promise.resolve(stored);
  let job = cache.get(id);
  if (job && job.expires < Date.now()) { cache.delete(id); job = null; }
  if (!job) {
    job = {id, targets:[], expires:Infinity};
    job.promise = new Promise(resolve => {job.resolve = resolve;});
    cache.set(id, job); queue.push(job);
  }
  if (!job.targets.includes(target)) job.targets.push(target);
  void processQueue();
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
    const entry = saved.get(id);
    if (entry?.url === url) { entry.url = null; entry.expires = 0; cache.delete(id); posterCache.delete(id); persist(); }
    fail();
  };
  image.src = url; target.append(image);
  if ((image.complete && image.naturalWidth > 0) || loadedUrls.has(url)) finish(true);
}
async function loadCard(card) {
  if (card.dataset.loading === 'true') return;
  card.dataset.loading = 'true'; card.classList.remove('metadata-failed');
  const id = Number(card.dataset.malId), rating = card.querySelector('.rating'), poster = card.querySelector('.poster');
  const stored = saved.get(id);
  const showPoster = () => !card.closest('.compact');
  if (!card.dataset.ratingLoaded) rating.textContent = 'MAL score: loading…';
  let posterReady = poster.classList.contains('has-poster');
  if (showPoster() && !posterReady && stored?.expires > Date.now() && stored.url) {
    loadImage(poster, stored.url, id);
    posterReady = true;
  }
  const posterPromise = showPoster() && !posterReady ? getPoster(id, card).then(url => {
    if (url && card.isConnected && showPoster()) {
      loadImage(poster, url, id);
      posterReady = true;
    }
    return url;
  }) : Promise.resolve(null);
  const metadata = await getMetadata(id, card);
  if (!card.isConnected) { card.dataset.loading = 'false'; return; }
  if (metadata && metadata.scoreAvailable !== false) {
    card.dataset.ratingLoaded = 'true';
    rating.textContent = metadata.score === null ? 'MAL: not rated yet' : `★ MAL ${metadata.score.toFixed(2)} / 10`;
    rating.title = `MAL community rating via Jikan. Checked ${new Date(metadata.checkedAt).toLocaleString()}.${metadata.scoredBy ? ` ${metadata.scoredBy.toLocaleString()} ratings.` : ''}`;
  } else {
    delete card.dataset.ratingLoaded;
    card.classList.add('metadata-failed'); rating.textContent = 'MAL score unavailable';
    rating.title = 'Could not retrieve the community rating. Use Retry artwork & ratings.';
  }
  const posterUrl = await posterPromise;
  card.dataset.loading = 'false';
  if (!card.isConnected) return;
  if (showPoster() && !posterReady) {
    const current = saved.get(id);
    loadImage(poster, posterUrl || metadata?.url || (current?.expires > Date.now() ? current.url : null), id);
  }
}
export function retryPosters(container) {
  const cards = [...container.querySelectorAll('.event[data-mal-id]')].filter(card => card.classList.contains('metadata-failed') || card.querySelector('.poster-failed'));
  for (const card of cards) {
    const clearPoster = Boolean(card.querySelector('.poster-failed'));
    const clearRating = card.classList.contains('metadata-failed');
    if (clearRating) delete card.dataset.ratingLoaded;
    forgetFailed(Number(card.dataset.malId), clearPoster, clearRating);
  }
  for (const card of cards) void loadCard(card);
}
const observer = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.isIntersecting) { observer.unobserve(entry.target); void loadCard(entry.target); }
}, {rootMargin:'250px'}) : null;
export function observePosters(container) {
  observer?.disconnect();
  const compact = container.classList.contains('compact');
  const cards = container.querySelectorAll('.event[data-mal-id]');
  for (const card of cards) {
    const needsPoster = !compact && !card.querySelector('.poster.has-poster');
    const needsRating = !card.dataset.ratingLoaded;
    if (needsPoster) void getPoster(Number(card.dataset.malId), card);
    if (!needsPoster && !needsRating) continue;
    if (observer) observer.observe(card); else void loadCard(card);
  }
}
