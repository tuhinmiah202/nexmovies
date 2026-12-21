function rewriteMpdManifest(mpdText, originalUrl, host) {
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
      return `<BaseURL>${target}</BaseURL>`;
    });
  } else {
    const fullBaseUrl = baseUrl + queryParams;
    if (/<Period/i.test(rewritten)) {
      rewritten = rewritten.replace(/(<Period[^>]*>)/i, `$1\n    <BaseURL>${fullBaseUrl}</BaseURL>`);
    } else if (/<MPD/i.test(rewritten)) {
      rewritten = rewritten.replace(/(<MPD[^>]*>)/i, `$1\n  <BaseURL>${fullBaseUrl}</BaseURL>`);
    }
  }

  return rewritten;
}

function rewriteM3u8Playlist(m3u8Text, originalUrl, host) {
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

function extractBadge(title, rawBadge) {
  if (rawBadge && rawBadge.trim().length > 0) return rawBadge.trim();
  if (!title) return '';
  const badges = [];
  if (/hindi/i.test(title)) badges.push('Hindi');
  if (/cam/i.test(title)) badges.push('CAM');
  if (/dub/i.test(title) && !badges.includes('Hindi')) badges.push('Dubbed');
  return badges.join(' ');
}

function cleanSuggestionWord(rawWord) {
  if (!rawWord) return '';
  return rawWord
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^\)]*\)/g, '')
    .replace(/\b(19|20)\d{2}\b/g, '')
    .replace(/\b(in hindi|hindi dub|full movie|full episode|hindi|cam|hd|dvd|web-dl|dubbed)\b/gi, '')
    .replace(/[:\-\–\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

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

  if (cleanTitle === cleanQuery) return 1000;
  if (cleanTitle.startsWith(cleanQuery)) return 800;
  if (cleanTitle.includes(cleanQuery)) return 600;

  const queryWords = cleanQuery.split(/\s+/).filter(w => w.length >= 2);
  let matchCount = 0;
  for (const w of queryWords) {
    if (cleanTitle.includes(w)) matchCount++;
  }

  if (queryWords.length > 0 && matchCount === queryWords.length) {
    return 400 + matchCount * 10;
  }

  return matchCount * 10;
}

async function searchMovieboxAPIWorker(query) {
  if (!query) return [];
  const searchQueries = getSearchVariants(query);
  const allItems = [];
  const seenIds = new Set();

  const fetchPromises = [];

  for (const qStr of searchQueries) {
    const encodedQ = encodeURIComponent(qStr);

    fetchPromises.push(
      fetch(`https://moviebox-api-steel.vercel.app/search?q=${encodedQ}`, {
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        }
      });
    }

    // 2. Cloudflare Edge Proxy for /api/* routes
    if (url.pathname.startsWith('/api/')) {
      let targetUrl = '';

      if (url.pathname === '/api/netfilm-search') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) return new Response(JSON.stringify({ movies: [] }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });

        const items = await searchMovieboxAPIWorker(q);
        const cleanItems = items.filter(m => !isAdultContent(m.title) && !isAdultContent(m.slug) && isRelevantSearchMatch(m.title, m.slug, q));
        return new Response(JSON.stringify({ movies: cleanItems }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }

      if (url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim();
        let mbItems = await searchMovieboxAPIWorker(q);
        let tmdbItems = [];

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
        } catch(e) {}

        const cleanMoviebox = mbItems.filter(m => !isAdultContent(m.title) && !isAdultContent(m.slug) && isRelevantSearchMatch(m.title, m.slug, q));
        const cleanTmdb = tmdbItems.filter(t => !isAdultContent(t.title) && !isAdultContent(t.slug) && isRelevantSearchMatch(t.title, t.slug, q));

        const seenIds = new Set();
        const seenMbTitles = new Set();
        const combined = [];

        for (const m of cleanMoviebox) {
          if (m.id && m.id !== '0' && !seenIds.has(m.id)) {
            seenIds.add(m.id);
            seenMbTitles.add(m.title.toLowerCase().replace(/[^a-z0-9]+/g, ''));
            combined.push(m);
          }
        }
        for (const t of cleanTmdb) {
          const cleanKey = t.title.toLowerCase().replace(/[^a-z0-9]+/g, '');
          if (cleanKey && !seenMbTitles.has(cleanKey) && !seenIds.has(t.id)) {
            seenIds.add(t.id);
            combined.push(t);
          }
        }
        // Sort combined results by relevance to search query
        combined.sort((a, b) => {
          const relA = calculateSearchRelevance(a.title, q);
          const relB = calculateSearchRelevance(b.title, q);
          if (relA !== relB) return relB - relA;
          if (a.source === 'nexmovies' && b.source !== 'nexmovies') return -1;
          if (b.source === 'nexmovies' && a.source !== 'nexmovies') return 1;
          return 0;
        });

        return new Response(JSON.stringify({ movies: combined }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }

      if (url.pathname === '/api/search/suggest') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) return new Response(JSON.stringify({ suggestions: [] }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });

        let suggestions = [];
        const seenWords = new Set();
        try {
          const r = await fetch(`https://moviebox-api-steel.vercel.app/search/suggest?q=${encodeURIComponent(q)}`).then(res => res.json());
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
        return new Response(JSON.stringify({ suggestions: suggestions.slice(0, 8) }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }

      if (url.pathname.startsWith('/api/home/categories')) {
        targetUrl = 'https://moviebox-api-steel.vercel.app/home/categories';
      } else if (url.pathname.startsWith('/api/home')) {
        targetUrl = 'https://moviebox-api-steel.vercel.app/home';
      } else if (url.pathname.startsWith('/api/recent-movies')) {
        targetUrl = 'https://moviebox-api-steel.vercel.app/movies?page=1';
      } else if (url.pathname.startsWith('/api/detail')) {
        const slug = url.searchParams.get('slug') || '';
        targetUrl = `https://moviebox-api-steel.vercel.app/detail/${encodeURIComponent(slug)}`;
      } else if (url.pathname.startsWith('/api/stream/')) {
        targetUrl = `https://moviebox-api-steel.vercel.app${url.pathname}${url.search}`;
      } else if (url.pathname.startsWith('/api/stream')) {
        const subjectId = url.searchParams.get('subject_id') || '';
        const slug = url.searchParams.get('slug') || '';
        const se = url.searchParams.get('se') || '0';
        const ep = url.searchParams.get('ep') || '0';
        const host = url.origin;

        async function fetchBackendStream(sVal, eVal) {
          try {
            const tUrl = `https://moviebox-api-steel.vercel.app/api/stream/${subjectId}?detail_path=${encodeURIComponent(slug)}&se=${sVal}&ep=${eVal}`;
            const res = await fetch(tUrl);
            return await res.json();
          } catch (e) { return null; }
        }

        let data = await fetchBackendStream(se, ep);
        let hasSources = Array.isArray(data?.sources) && data.sources.length > 0;
        let hasDash = Array.isArray(data?.dash) && data.dash.length > 0;
        let hasHls = Array.isArray(data?.hls) && data.hls.length > 0;

        if (!data || !data.has_resource || (!hasSources && !hasDash && !hasHls)) {
          const altS = String(se) === '0' ? '1' : '0';
          const altE = String(ep) === '0' ? '1' : '0';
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
          if (data.sources) data.sources.forEach(src => { if (src.url) src.url = `${host}/api/proxy?url=${encodeURIComponent(src.url)}`; });
          if (data.dash) data.dash.forEach(d => { if (d.url) d.url = `${host}/api/proxy?url=${encodeURIComponent(d.url)}`; });
          if (data.hls) data.hls.forEach(h => { if (h.url) h.url = `${host}/api/proxy?url=${encodeURIComponent(h.url)}`; });
          return new Response(JSON.stringify(data), {
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
          });
        }

        // Direct Fallback to netfilm
        try {
          const netfilmUrl = `https://netfilm.world/wefeed-h5api-bff/subject/play?subjectId=${subjectId}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(slug)}`;
          const netfilmRes = await fetch(netfilmUrl, {
            headers: {
              'User-Agent': 'OkHttp/4.9.0',
              'Origin': 'https://moviebox.ph',
              'Referer': 'https://moviebox.ph/'
            }
          }).then(r => r.json());
          const play = netfilmRes?.data;
          const hasStreams = Array.isArray(play?.streams) && play.streams.length > 0;
          const hasDash = Array.isArray(play?.dash) && play.dash.length > 0;
          if (netfilmRes && play && (hasStreams || hasDash)) {
            const sources = (play.streams || []).map(src => ({ ...src, url: `${host}/api/proxy?url=${encodeURIComponent(src.url)}`, resolution: (src.resolutions || '') + 'p' }));
            const dash = (play.dash || []).map(d => ({ ...d, url: `${host}/api/proxy?url=${encodeURIComponent(d.url)}` }));
            return new Response(JSON.stringify({ subject_id: subjectId, se, ep, has_resource: true, sources, dash, hls: play.hls || [] }), {
              headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
            });
          }
        } catch(e) {}

        // Fallback to detail postList extraction
        try {
          const detailRes = await fetch(`https://moviebox-api-steel.vercel.app/detail/${encodeURIComponent(slug)}`).then(r => r.json());
          const posts = detailRes?.data?.subject?.postList?.items || [];
          let fallbackVideoUrl = '';
          for (const p of posts) {
            if (p.media?.video?.[0]?.url && (p.media.video[0].duration || 0) > 900) {
              fallbackVideoUrl = p.media.video[0].url;
              break;
            }
          }
          if (fallbackVideoUrl) {
            const proxyUrl = `${host}/api/proxy?url=${encodeURIComponent(fallbackVideoUrl)}`;
            return new Response(JSON.stringify({
              subject_id: subjectId, se, ep, has_resource: true,
              sources: [{ url: proxyUrl, resolution: '480p', label: '480p (CAM)' }], dash: [], hls: []
            }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
          }
        } catch(e) {}

        return new Response(JSON.stringify({ error: 'Stream not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      } else if (url.pathname.startsWith('/api/proxy')) {
        const proxyUrl = url.searchParams.get('url');
        if (proxyUrl) targetUrl = proxyUrl;
      } else {
        targetUrl = `https://moviebox-api-steel.vercel.app${url.pathname.replace('/api', '')}${url.search}`;
      }

      if (!targetUrl) return new Response('Missing target URL', { status: 400 });

      try {
        const proxyHeaders = new Headers({
          'User-Agent': 'OkHttp/4.9.0',
          'Accept': '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          'Origin': 'https://movie-box.co',
          'Referer': 'https://movie-box.co/'
        });

        if (request.headers.get('range')) {
          proxyHeaders.set('Range', request.headers.get('range'));
        }

        let response = await fetch(targetUrl, {
          headers: proxyHeaders,
          redirect: 'follow'
        });

        if (response.status === 429 || response.status === 403) {
          const retryHeaders = new Headers({
            'User-Agent': 'OkHttp/4.9.0',
            'Accept': '*/*',
            'Origin': 'https://movie-box.co',
            'Referer': 'https://movie-box.co/'
          });
          if (request.headers.get('range')) retryHeaders.set('Range', request.headers.get('range'));
          response = await fetch(targetUrl, { headers: retryHeaders, redirect: 'follow' });
        }

        const newHeaders = new Headers(response.headers);
        newHeaders.set('Access-Control-Allow-Origin', '*');
        newHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
        newHeaders.set('Access-Control-Allow-Headers', '*');

        const isDownload = url.pathname.startsWith('/api/proxy') && url.searchParams.get('download') === '1';

        if (isDownload) {
          const rawTitle = url.searchParams.get('title') || 'video';
          const asciiTitle = rawTitle.replace(/[^\x20-\x7E]/g, '').trim() || 'video';
          newHeaders.set('Content-Type', 'application/octet-stream');
          newHeaders.set('Content-Disposition', `attachment; filename="${asciiTitle}.mp4"; filename*=UTF-8''${encodeURIComponent(rawTitle)}.mp4`);
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers: newHeaders });
        } else {
          newHeaders.delete('content-disposition');
          newHeaders.set('Content-Disposition', 'inline');
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const isMpd = contentType.includes('dash+xml') || targetUrl.includes('.mpd');
        const isM3u8 = contentType.includes('mpegurl') || targetUrl.includes('.m3u8');

        if (isMpd || isM3u8) {
          const rawText = await response.text();
          let rewritten = rawText;
          if (isMpd) {
            rewritten = rewriteMpdManifest(rawText, targetUrl, url.origin);
            newHeaders.set('Content-Type', 'application/dash+xml');
          } else if (isM3u8) {
            rewritten = rewriteM3u8Playlist(rawText, targetUrl, url.origin);
            newHeaders.set('Content-Type', 'application/x-mpegURL');
          }
          return new Response(rewritten, { status: response.status, statusText: response.statusText, headers: newHeaders });
        }

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: newHeaders
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: 'Proxy fetch failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
    }

    // Default: Serve static assets
    return env.ASSETS.fetch(request);
  }
};
