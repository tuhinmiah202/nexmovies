const express = require('express');
const fetch = require('node-fetch');
const path = require('path');

const app = express();
app.set('trust proxy', true); // Trust reverse proxies (Fly.io/Render) for HTTPS headers

// Fly.io usually expects 8080 or uses the PORT env variable
const PORT = process.env.PORT || 8080;
const API_URL = 'https://moviebox-api-steel.vercel.app';

const CDN_HEADERS = {
  'User-Agent': 'OkHttp/4.9.0',
  'Accept': '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Origin': 'https://movie-box.co',
  'Referer': 'https://movie-box.co/'
};

// Helper to construct secure HTTPS host URL for proxy links
function getHostUrl(req) {
  const host = req.get('x-forwarded-host') || req.get('host') || 'localhost:8080';
  const isLocal = host.includes('localhost') || host.includes('127.0.0.1');
  const protocol = isLocal ? 'http' : 'https';
  return `${protocol}://${host}`;
}

const http = require('http');
const https = require('https');

// Keep-Alive connection agent with automatic stale socket pruning (prevents 2-3 hour buffering freeze)
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 3000,
  maxSockets: 250,
  maxFreeSockets: 25,
  timeout: 15000
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 3000,
  maxSockets: 250,
  maxFreeSockets: 25,
  timeout: 15000
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// Enable global CORS headers for all API requests
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Helpers to rewrite DASH MPD manifests and HLS playlists so all sub-segment chunks route through /api/proxy
function rewriteMpdManifest(mpdText, originalUrl, req) {
  const host = getHostUrl(req);
  const proxyPrefix = `${host}/api/proxy?url=`;

  let baseUrl = originalUrl;
  let queryParams = '';
  if (baseUrl.includes('?')) {
    const qIndex = baseUrl.indexOf('?');
    queryParams = baseUrl.substring(qIndex);
    baseUrl = baseUrl.substring(0, qIndex);
  }
  baseUrl = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);

  let rewritten = mpdText;

  if (/<BaseURL>/i.test(rewritten)) {
    rewritten = rewritten.replace(/<BaseURL>([^<]+)<\/BaseURL>/gi, (match, p1) => {
      let target = p1.trim();
      if (!target.startsWith('http://') && !target.startsWith('https://')) {
        try { target = new URL(target, baseUrl).href; } catch (e) {}
      }
      if (queryParams && !target.includes('?')) {
        target += queryParams;
      }
      return `<BaseURL>${proxyPrefix}${encodeURIComponent(target)}</BaseURL>`;
    });
  } else {
    const fullBaseUrl = baseUrl + queryParams;
    const proxiedBaseUrl = `${proxyPrefix}${encodeURIComponent(fullBaseUrl)}`;
    if (/<Period/i.test(rewritten)) {
      rewritten = rewritten.replace(/(<Period[^>]*>)/i, `$1\n    <BaseURL>${proxiedBaseUrl}</BaseURL>`);
    } else if (/<MPD/i.test(rewritten)) {
      rewritten = rewritten.replace(/(<MPD[^>]*>)/i, `$1\n  <BaseURL>${proxiedBaseUrl}</BaseURL>`);
    }
  }

  return rewritten;
}

function rewriteM3u8Playlist(m3u8Text, originalUrl, req) {
  const host = getHostUrl(req);
  const proxyPrefix = `${host}/api/proxy?url=`;

  let baseUrl = originalUrl;
  let queryParams = '';
  if (baseUrl.includes('?')) {
    const qIndex = baseUrl.indexOf('?');
    queryParams = baseUrl.substring(qIndex);
    baseUrl = baseUrl.substring(0, qIndex);
  }
  baseUrl = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);

  const lines = m3u8Text.split('\n');
  const rewrittenLines = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    let absoluteUrl = trimmed;
    if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
      try { absoluteUrl = new URL(trimmed, baseUrl).href; } catch (e) {}
    }
    if (queryParams && !absoluteUrl.includes('?')) {
      absoluteUrl += queryParams;
    }
    return `${proxyPrefix}${encodeURIComponent(absoluteUrl)}`;
  });

  return rewrittenLines.join('\n');
}

// --- STABLE VIDEO PROXY WITH HTTPS SSL SUPPORT & DIRECT DOWNLOAD ---
app.get('/api/proxy', async (req, res) => {
  const { url, download, title, filename } = req.query;
  if (!url) return res.status(400).send('Missing url');

  const isDownload = download === '1' || !!filename || !!title;

  try {
    let proxyHeaders = { ...CDN_HEADERS };
    if (req.headers.range) {
      proxyHeaders['Range'] = req.headers.range;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    let response = await fetch(url, {
      headers: proxyHeaders,
      redirect: 'follow',
      agent: (_parsedURL) => _parsedURL.protocol === 'http:' ? httpAgent : httpsAgent,
      signal: controller.signal
    });
    clearTimeout(timeout);

    // If Moviebox CDN returns 429 Too Many Requests or 403 Forbidden, retry with iPhone Safari headers
    if (response.status === 429 || response.status === 403) {
      const retryHeaders = {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
        'Accept': '*/*',
        'Origin': 'https://moviebox.ph',
        'Referer': 'https://moviebox.ph/'
      };
      if (req.headers.range) retryHeaders['Range'] = req.headers.range;
      response = await fetch(url, {
        headers: retryHeaders,
        redirect: 'follow',
        agent: (_parsedURL) => _parsedURL.protocol === 'http:' ? httpAgent : httpsAgent
      });
    }

    if (!response.ok && response.status !== 206) {
      console.error(`CDN Proxy status error: ${response.status} for ${url}`);
      return res.status(response.status).send('CDN response error');
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');
    res.setHeader('Accept-Ranges', 'bytes');

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const isMpd = contentType.includes('dash+xml') || url.includes('.mpd');
    const isM3u8 = contentType.includes('mpegurl') || url.includes('.m3u8');

    // Intercept and rewrite manifest playlists so sub-segment chunk requests are proxied with CDN headers
    if (!isDownload && (isMpd || isM3u8)) {
      const rawText = await response.text();
      let rewritten = isMpd ? rewriteMpdManifest(rawText, url, req) : rewriteM3u8Playlist(rawText, url, req);
      res.setHeader('Content-Type', isMpd ? 'application/dash+xml' : 'application/x-mpegURL');
      res.setHeader('Content-Length', Buffer.byteLength(rewritten, 'utf-8'));
      return res.status(200).send(rewritten);
    }

    if (response.headers.get('content-length')) res.setHeader('Content-Length', response.headers.get('content-length'));
    if (response.headers.get('content-range')) res.setHeader('Content-Range', response.headers.get('content-range'));

    if (isDownload) {
      const rawName = (filename || title || 'video').toString();
      const safeAsciiName = rawName.replace(/["\r\n\t]/g, '').replace(/[^\x20-\x7E]/g, '').trim() || 'video';
      const asciiNameWithExt = safeAsciiName.toLowerCase().endsWith('.mp4') ? safeAsciiName : `${safeAsciiName}.mp4`;
      const encodedUtf8Name = encodeURIComponent(rawName.toLowerCase().endsWith('.mp4') ? rawName : `${rawName}.mp4`);

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${asciiNameWithExt}"; filename*=UTF-8''${encodedUtf8Name}`);
      res.status(response.status === 206 ? 206 : 200);
    } else {
      if (contentType) res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', 'inline');
      res.status(response.status === 206 ? 206 : 200);
    }

    const cleanup = () => {
      try {
        if (response.body && typeof response.body.destroy === 'function') {
          response.body.destroy();
        }
      } catch (e) {}
    };

    res.on('close', cleanup);
    res.on('finish', cleanup);
    res.on('error', cleanup);
    if (response.body && typeof response.body.on === 'function') {
      response.body.on('error', cleanup);
    }

    response.body.pipe(res);
  } catch (e) {
    console.error('Proxy error:', e);
    if (!res.headersSent) res.status(500).send('Proxy failed');
  }
});

app.get('/api/ping', (req, res) => res.send('pong'));

app.get('/api/dash-manifest', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'Missing url' });
  try {
    const proxyHeaders = { ...CDN_HEADERS };
    const response = await fetch(url, { headers: proxyHeaders });
    if (!response.ok) return res.status(404).json({ resolutions: [] });
    const text = await response.text();
    const resolutions = [];
    const matches = text.matchAll(/height="(\d+)"/g);
    const seen = new Set();
    for (const m of matches) {
      const h = parseInt(m[1]);
      if (h > 0 && !seen.has(h)) {
        seen.add(h);
        resolutions.push({ height: h, label: h + 'p' });
      }
    }
    resolutions.sort((a, b) => b.height - a.height);
    let codec = '';
    const codecMatch = text.match(/codecs="([^"]+)"/);
    if (codecMatch) codec = codecMatch[1];
    res.json({ resolutions, codec });
  } catch (e) {
    res.status(500).json({ resolutions: [] });
  }
});

// --- API ROUTES ---
app.get('/api/home', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=180, s-maxage=600');
  async function fetchHome() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const r = await fetch(`${API_URL}/home`, { signal: controller.signal }).then(res => res.json());
      clearTimeout(timer);
      if (Array.isArray(r.sections) && r.sections.length > 0) {
        return r.sections.map(s => ({
          title: s.section,
          items: (s.items || []).map(it => ({
            id: it.subject_id, title: it.name, poster: it.poster_url, slug: it.slug, badge: it.badge, source: 'nexmovies', type: it.subject_type === 2 ? 'tv' : 'movie', backdrop: it.image_url || it.poster_url
          }))
        }));
      }
    } catch (e) { clearTimeout(timer); }
    return null;
  }

  let sections = await fetchHome();
  if (!sections || !sections.length) {
    await sleep(400);
    sections = await fetchHome();
  }

  res.json({ sections: sections || [] });
});

app.get('/api/home/categories', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=180, s-maxage=600');
  try {
    const r = await fetch(`${API_URL}/home/categories`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({}); }
});

app.get('/api/detail', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=300');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const slug = req.query.slug || req.query.id || '';
    let r = null;
    if (slug) {
      try {
        r = await fetch(`${API_URL}/detail/${encodeURIComponent(slug)}`, { signal: controller.signal }).then(res => res.json());
      } catch(e) {}
    }
    clearTimeout(timer);
    const s = r?.data?.subject;
    if (s) {
      return res.json({
        id: s.subjectId, title: s.title, poster: s.cover?.url, backdrop: s.stills?.url || s.cover?.url,
        year: s.releaseDate?.substring(0,4), rating: s.imdbRatingValue, overview: s.description,
        genres: s.genre ? s.genre.split(',').map(g=>g.trim()) : [], type: s.subjectType === 2 ? 'tv' : 'movie',
        slug: s.detailPath, source: 'nexmovies', resource: r.data.resource || {}, dubs: s.dubs || []
      });
    }

    // Fallback if Moviebox API has no detail: Fetch TMDB detail so detail page NEVER fails!
    const tmdbType = req.query.type === 'tv' ? 'tv' : 'movie';
    const tmdbId = req.query.id;
    if (tmdbId) {
      try {
        const tmdbData = await fetch(`https://api.themoviedb.org/3/${tmdbType}/${tmdbId}?api_key=2dca580c2a14b55200e784d157207b4d`).then(res => res.json());
        if (tmdbData && (tmdbData.title || tmdbData.name)) {
          return res.json({
            id: tmdbId,
            title: tmdbData.title || tmdbData.name,
            poster: tmdbData.poster_path ? `https://image.tmdb.org/t/p/w500${tmdbData.poster_path}` : '',
            backdrop: tmdbData.backdrop_path ? `https://image.tmdb.org/t/p/w1280${tmdbData.backdrop_path}` : '',
            year: (tmdbData.release_date || tmdbData.first_air_date || '').substring(0, 4),
            rating: tmdbData.vote_average ? String(tmdbData.vote_average.toFixed(1)) : '',
            overview: tmdbData.overview || '',
            genres: (tmdbData.genres || []).map(g => g.name),
            type: tmdbType,
            slug: slug || tmdbId,
            source: 'tmdb',
            resource: {}
          });
        }
      } catch(e) {}
    }

    return res.status(404).send('Not found');
  } catch (e) { clearTimeout(timer); res.status(500).send('Error'); }
});

const streamMemoryCache = new Map();

app.get('/api/stream', async (req, res) => {
  const { subject_id, slug, se, ep } = req.query;
  const s = se !== undefined ? parseInt(se) : 0;
  const e = ep !== undefined ? parseInt(ep) : 0;

  const cacheKey = `${subject_id}_${slug}_${s}_${e}`;
  const cached = streamMemoryCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts < 300000)) { // 5-minute memory cache (5ms response time!)
    res.setHeader('Cache-Control', 'public, max-age=180, s-maxage=300');
    return res.json(cached.data);
  }

  async function fetchBackendStream(season, episode) {
    const streamUrl = `${API_URL}/api/stream/${subject_id}?detail_path=${encodeURIComponent(slug || '')}&se=${season}&ep=${episode}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(streamUrl, { signal: controller.signal });
      clearTimeout(timer);
      return await response.json();
    } catch (e) {
      clearTimeout(timer);
      return null;
    }
  }

  // 1. Fetch from backend API
  try {
    let data = await fetchBackendStream(s, e);
    let hasSources = Array.isArray(data?.sources) && data.sources.length > 0;
    let hasDash = Array.isArray(data?.dash) && data.dash.length > 0;
    let hasHls = Array.isArray(data?.hls) && data.hls.length > 0;

    if ((!data || !data.has_resource || (!hasSources && !hasDash && !hasHls))) {
      const altS = s === 0 ? 1 : 0;
      const altE = e === 0 ? 1 : 0;
      const altData = await fetchBackendStream(altS, altE);
      const altSources = Array.isArray(altData?.sources) && altData.sources.length > 0;
      const altDash = Array.isArray(altData?.dash) && altData.dash.length > 0;
      const altHls = Array.isArray(altData?.hls) && altData.hls.length > 0;
      if (altData && altData.has_resource && (altSources || altDash || altHls)) {
        data = altData;
        hasSources = altSources;
        hasDash = altDash;
        hasHls = altHls;
      }
    }

    if (data && data.has_resource && (hasSources || hasDash || hasHls)) {
      const host = getHostUrl(req);
      if (data.sources) data.sources.forEach(src => { if (src.url) src.url = `${host}/api/proxy?url=${encodeURIComponent(src.url)}`; });
      if (data.dash) data.dash.forEach(d => { if (d.url) d.url = `${host}/api/proxy?url=${encodeURIComponent(d.url)}`; });
      if (data.hls) data.hls.forEach(h => { if (h.url) h.url = `${host}/api/proxy?url=${encodeURIComponent(h.url)}`; });

      streamMemoryCache.set(cacheKey, { data, ts: Date.now() });
      res.setHeader('Cache-Control', 'public, max-age=180, s-maxage=300');
      return res.json(data);
    }
  } catch (err) {}

  // 2. Direct fallback to netfilm if non-empty streams exist
  try {
    const directUrl = `https://netfilm.world/wefeed-h5api-bff/subject/play?subjectId=${subject_id}&se=${s}&ep=${e}&detailPath=${encodeURIComponent(slug || '')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const directRes = await fetch(directUrl, { headers: CDN_HEADERS, signal: controller.signal });
    clearTimeout(timer);
    const directData = await directRes.json();

    const play = directData?.data;
    const hasStreams = Array.isArray(play?.streams) && play.streams.length > 0;
    const hasDash = Array.isArray(play?.dash) && play.dash.length > 0;

    if (directData && play && (hasStreams || hasDash)) {
      const host = getHostUrl(req);
      const sources = (play.streams || []).map(src => ({ ...src, url: `${host}/api/proxy?url=${encodeURIComponent(src.url)}`, resolution: (src.resolutions || '') + 'p' }));
      const dash = (play.dash || []).map(d => ({ ...d, url: `${host}/api/proxy?url=${encodeURIComponent(d.url)}` }));
      return res.json({ subject_id, se: s, ep: e, has_resource: true, sources, dash, hls: play.hls || [] });
    }
  } catch (err) {}

  res.status(404).json({ error: 'Stream not found' });
});

// --- Adult Content & Search Relevance Filter Helpers ---
const ADULT_KEYWORDS_REGEX = /\b(18\+|adult|porn|porno|sex|sexy|xxx|x-rated|nude|nudity|erotic|erotica|hentai|softcore|strip|desire|sensual|hot short|hot tv|hot series|uncensored)\b/i;

function extractItemsList(r) {
  if (!r) return [];
  if (Array.isArray(r)) return r;
  if (Array.isArray(r.items)) return r.items;
  if (Array.isArray(r.data)) return r.data;
  if (Array.isArray(r.data?.items)) return r.data.items;
  if (Array.isArray(r.data?.list)) return r.data.list;
  if (Array.isArray(r.list)) return r.list;
  if (Array.isArray(r.results)) return r.results;
  return [];
}

function extractBadge(title, badge) {
  if (badge && badge.trim().length > 0) return badge.trim();
  if (!title) return '';
  const badges = [];
  if (/hindi/i.test(title)) badges.push('Hindi');
  if (/cam/i.test(title)) badges.push('CAM');
  if (/4k/i.test(title)) badges.push('4K');
  if (/hd/i.test(title)) badges.push('HD');
  if (/dub/i.test(title) && !badges.includes('Hindi')) badges.push('Dubbed');
  return badges.join(' ');
}

function isAdultContent(text) {
  if (!text) return false;
  return ADULT_KEYWORDS_REGEX.test(text);
}

function getSearchVariants(query) {
  if (!query) return [];
  const raw = query.trim();
  const qClean = raw.replace(/[:\-\–\(\)\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();

  const coreTitle = raw
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^\)]*\)/g, '')
    .replace(/\b(in hindi|hindi dub|full movie|full episode|hindi|cam|hd|dvd|web-dl|dubbed|movie|series)\b/gi, '')
    .replace(/[:\-\–\s]+/g, ' ')
    .trim();

  const qNoSpace = (coreTitle || qClean).toLowerCase().replace(/[^a-z0-9]+/g, '');
  const words = (coreTitle || qClean).split(/\s+/).filter(w => w.length >= 2);
  const mainWords = words.filter(w => !/movie|series|season|episode|full|hindi|dub|cam/i.test(w));

  const searchQueries = [
    raw,
    qClean,
    coreTitle,
    mainWords.join(' '),
    ...mainWords,
    coreTitle ? `${coreTitle} Hindi` : '',
    qNoSpace
  ].filter((v, i, self) => v && v.length >= 2 && self.indexOf(v) === i);

  return searchQueries;
}

function processMovieboxItem(it, seenIds) {
  if (!it) return null;
  const sid = String(it.subject_id || it.subjectId || it.id || '');
  if (!sid || sid === '0' || seenIds.has(sid)) return null;

  let itemTitle = it.name || it.title || '';
  let badge = extractBadge(itemTitle, it.badge || it.cornerMark);
  const slug = it.slug || it.detailPath || '';
  const country = it.country || '';

  const isHindi = /hindi/i.test(itemTitle) || /hindi/i.test(slug) || country === 'India' || /hindi/i.test(badge);
  const isCam = /cam/i.test(itemTitle) || /cam/i.test(slug) || /cam/i.test(badge);

  if (isHindi && !itemTitle.toLowerCase().includes('hindi')) {
    itemTitle += ' [Hindi]';
  }
  if (isCam && !itemTitle.toLowerCase().includes('cam')) {
    itemTitle += ' [CAM]';
  }

  if (isHindi && (!badge || !badge.toLowerCase().includes('hindi'))) {
    badge = badge ? `Hindi ${badge}` : 'Hindi';
  }
  if (isCam && (!badge || !badge.toLowerCase().includes('cam'))) {
    badge = badge ? `${badge} CAM` : 'CAM';
  }

  seenIds.add(sid);
  return {
    id: sid,
    title: itemTitle,
    poster: it.poster_url || it.poster || it.cover || '',
    slug: slug,
    badge: badge.trim(),
    year: it.year || '',
    rating: it.rating ? String(it.rating) : '',
    source: 'nexmovies',
    type: (it.subject_type === 2 || it.type === 'tv' || it.subjectType === 2) ? 'tv' : 'movie'
  };
}

function isRelevantSearchMatch(title, slug, query) {
  if (!query) return true;
  const qClean = query.toLowerCase().replace(/[:\-\–\(\)\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (qClean.length < 2) return true;
  const titleClean = (title || '').toLowerCase().replace(/[:\-\–\(\)\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  const slugClean = (slug || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  const qNoSpace = qClean.replace(/\s+/g, '');
  const titleNoSpace = titleClean.replace(/\s+/g, '');

  if (titleClean.includes(qClean) || slugClean.includes(qClean) || titleNoSpace.includes(qNoSpace)) return true;

  const words = qClean.split(/\s+/).filter(w => w.length >= 2 && !/movie|series|season|episode|full|hindi|dub|cam/i.test(w));
  if (words.length > 0) {
    return words.every(w => titleClean.includes(w) || slugClean.includes(w) || titleNoSpace.includes(w));
  }

  const allWords = qClean.split(/\s+/).filter(w => w.length >= 2);
  if (allWords.length > 0) {
    return allWords.some(w => titleClean.includes(w) || slugClean.includes(w) || titleNoSpace.includes(w));
  }

  return true;
}

function calculateSearchRelevance(title, query) {
  if (!title || !query) return 0;
  const cleanTitle = (title || '').toLowerCase().replace(/[:\-\–\(\)\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  const cleanQuery = (query || '')
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^\)]*\)/g, '')
    .replace(/\b(in hindi|hindi dub|full movie|full episode|hindi|cam|hd|dvd|web-dl|dubbed|movie|series)\b/gi, '')
    .replace(/[:\-\–\(\)\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || query.toLowerCase().replace(/[:\-\–\(\)\[\]]+/g, ' ').trim();

  if (cleanTitle === cleanQuery) return 10000;
  if (cleanTitle.startsWith(cleanQuery)) return 8000;
  if (cleanTitle.includes(cleanQuery)) return 6000;

  const queryWords = cleanQuery.split(/\s+/).filter(w => w.length >= 2);
  let matchCount = 0;
  for (const w of queryWords) {
    if (cleanTitle.includes(w)) matchCount++;
  }

  if (queryWords.length > 0 && matchCount === queryWords.length) {
    return 4000 + matchCount * 10;
  }

  return matchCount * 100;
}

async function searchMovieboxAPI(query) {
  if (!query) return [];
  const searchQueries = getSearchVariants(query);
  const allItems = [];
  const seenIds = new Set();

  const fetchPromises = [];

  for (const qStr of searchQueries) {
    const encodedQ = encodeURIComponent(qStr);

    fetchPromises.push(
      fetch(`${API_URL}/search?q=${encodedQ}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'application/json'
        }
      }).then(res => res.json()).catch(() => null)
    );

    fetchPromises.push(
      fetch(`https://netfilm.world/wefeed-h5api-bff/search?q=${encodedQ}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Origin': 'https://moviebox.ph',
          'Referer': 'https://moviebox.ph/'
        }
      }).then(res => res.json()).catch(() => null)
    );
  }

  const results = await Promise.all(fetchPromises);

  for (const r of results) {
    const items = extractItemsList(r);
    for (const it of items) {
      const processed = processMovieboxItem(it, seenIds);
      if (processed) {
        allItems.push(processed);
      }
    }
  }

  return allItems;
}

app.get('/api/netfilm-search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ movies: [] });

  const items = await searchMovieboxAPI(q);
  const cleanItems = items.filter(m => !isAdultContent(m.title) && !isAdultContent(m.slug) && isRelevantSearchMatch(m.title, m.slug, q));
  return res.json({ movies: cleanItems });
});

app.get('/api/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ movies: [] });

  let movieboxItems = await searchMovieboxAPI(q);
  let tmdbItems = [];

  // 2. Fetch from TMDB for global movies/shows not on Moviebox
  try {
    const tmdbRes = await fetch(`https://api.themoviedb.org/3/search/multi?api_key=2dca580c2a14b55200e784d157207b4d&query=${encodeURIComponent(q)}`).then(res => res.json());
    tmdbItems = (tmdbRes.results || []).filter(it => (it.media_type === 'movie' || it.media_type === 'tv') && it.poster_path).map(it => ({
      id: String(it.id),
      title: it.title || it.name || '',
      poster: `https://image.tmdb.org/t/p/w500${it.poster_path}`,
      slug: (it.title || it.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      source: 'tmdb',
      type: it.media_type,
      year: (it.release_date || it.first_air_date || '').substring(0, 4),
      rating: it.vote_average ? String(it.vote_average.toFixed(1)) : ''
    }));
  } catch (e) {}

  // Filter out adult items & non-matching irrelevant items
  const cleanMoviebox = movieboxItems.filter(m => !isAdultContent(m.title) && !isAdultContent(m.slug) && isRelevantSearchMatch(m.title, m.slug, q));
  const cleanTmdb = tmdbItems.filter(t => !isAdultContent(t.title) && !isAdultContent(t.slug) && isRelevantSearchMatch(t.title, t.slug, q));

  const seenIds = new Set();
  const seenExactTitles = new Set();
  const combined = [];

  // Moviebox items
  for (const m of cleanMoviebox) {
    if (m.id && m.id !== '0' && !seenIds.has(m.id)) {
      seenIds.add(m.id);
      seenExactTitles.add(m.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
      combined.push(m);
    }
  }

  // TMDB items appended ONLY if exact title match does not already exist in Moviebox
  for (const t of cleanTmdb) {
    const exactKey = t.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (exactKey && !seenExactTitles.has(exactKey) && !seenIds.has(t.id)) {
      seenIds.add(t.id);
      combined.push(t);
    }
  }

  // Sort combined results: Moviebox API items ALWAYS come first (#1 position)!
  combined.sort((a, b) => {
    let relA = calculateSearchRelevance(a.title, q);
    let relB = calculateSearchRelevance(b.title, q);

    if (a.source === 'nexmovies') relA += 500;
    if (b.source === 'nexmovies') relB += 500;

    return relB - relA;
  });

  return res.json({ movies: combined });
});

function cleanSuggestionWord(rawWord) {
  if (!rawWord) return '';
  return rawWord
    .replace(/\[[^\]]*\]/g, '') // remove [Hindi], [CAM], [Full movie], etc.
    .replace(/\([^\)]*\)/g, '') // remove (2026), (Hindi), etc.
    .replace(/\b(19|20)\d{2}\b/g, '') // remove year numbers like 2026, 2025
    .replace(/\b(in hindi|hindi dub|full movie|full episode|hindi|cam|hd|dvd|web-dl|dubbed)\b/gi, '') // remove extra tags
    .replace(/[:\-\–\s]+$/g, '') // trim trailing punctuation/dashes
    .replace(/\s+/g, ' ')
    .trim();
}

app.get('/api/search/suggest', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ suggestions: [] });

  let suggestions = [];
  const seenWords = new Set();

  // 1. Suggestions from Moviebox
  try {
    const qClean = q.replace(/[:\-\–\(\)\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
    const r = await fetch(`${API_URL}/search/suggest?q=${encodeURIComponent(qClean || q)}`).then(res => res.json());
    (r.suggestions || []).forEach(s => {
      if (s && s.word && !isAdultContent(s.word)) {
        const cleanWord = cleanSuggestionWord(s.word);
        const wKey = cleanWord.toLowerCase();
        if (cleanWord.length >= 2 && !seenWords.has(wKey)) {
          seenWords.add(wKey);
          suggestions.push({ word: cleanWord });
        }
      }
    });
  } catch(e) {}

  // 2. Suggestions from TMDB global database if Moviebox returned few suggestions
  if (suggestions.length < 5) {
    try {
      const tmdbRes = await fetch(`https://api.themoviedb.org/3/search/multi?api_key=2dca580c2a14b55200e784d157207b4d&query=${encodeURIComponent(q)}`).then(res => res.json());
      (tmdbRes.results || []).forEach(it => {
        const title = it.title || it.name;
        if (title && !isAdultContent(title)) {
          const cleanWord = cleanSuggestionWord(title);
          const wKey = cleanWord.toLowerCase();
          if (cleanWord.length >= 2 && !seenWords.has(wKey)) {
            seenWords.add(wKey);
            suggestions.push({ word: cleanWord });
          }
        }
      });
    } catch(e) {}
  }

  res.json({ suggestions: suggestions.slice(0, 8) });
});

app.get('/api/recent-movies', async (req, res) => {
  try {
    const r = await fetch(`${API_URL}/movies?page=1`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/movies', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const r = await fetch(`${API_URL}/movies?page=${page}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/tv-series', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const r = await fetch(`${API_URL}/tv-series?page=${page}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/animation', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const r = await fetch(`${API_URL}/animation?page=${page}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/ranking', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const r = await fetch(`${API_URL}/ranking?page=${page}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/top-imdb', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const r = await fetch(`${API_URL}/top-imdb?page=${page}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/dubbed', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const lang = req.query.language || 'Hindi';
    const r = await fetch(`${API_URL}/dubbed?language=${encodeURIComponent(lang)}&page=${page}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/genre/:name', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const type = req.query.type || 'movie';
    const r = await fetch(`${API_URL}/genre/${encodeURIComponent(req.params.name)}?type=${type}&page=${page}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ items: [] }); }
});

app.get('/api/section', async (req, res) => {
  try {
    const r = await fetch(`${API_URL}/home`).then(res => res.json());
    const target = (req.query.name || '').toLowerCase();
    const sec = (r.sections || []).find(s => s.section && s.section.toLowerCase().includes(target));
    res.json({ title: sec?.section || req.query.name, items: sec?.items || [], hasMore: false });
  } catch (e) { res.json({ items: [], hasMore: false }); }
});

app.get('/api/stream/:id/captions', async (req, res) => {
  try {
    const { detail_path, se, ep } = req.query;
    const r = await fetch(`${API_URL}/api/stream/${req.params.id}/captions?detail_path=${encodeURIComponent(detail_path || '')}&se=${se || 0}&ep=${ep || 0}`).then(res => res.json());
    res.json(r);
  } catch (e) { res.json({ captions: [] }); }
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, '0.0.0.0', () => console.log(`🚀 Nexmovies Engine listening on ${PORT}`));
