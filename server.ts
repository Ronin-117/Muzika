import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { Innertube, ClientType, UniversalCache } from 'youtubei.js';
import { Ytdl, chooseFormat } from '@distube/ytdl-core';
import { APP_VERSION, APP_BUILD, APP_RELEASE_NAME } from './src/version';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const isProd = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : (isProd ? 80 : 3000);

app.use(express.json());

// Request logger for container diagnostic transparency
app.use((req: Request, res: Response, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    // Don't flood healthchecks if healthy, but log all page views and API requests
    if (req.path !== '/api/health' || res.statusCode >= 400) {
      console.log(`[HTTP] ${req.method} ${req.originalUrl || req.url} ${res.statusCode} - ${duration}ms`);
    }
  });
  next();
});

// Silence verbose [YOUTUBEJS] internal parser warnings in production logs
const origWarn = console.warn;
console.warn = (...args: any[]) => {
  if (typeof args[0] === 'string' && args[0].includes('[YOUTUBEJS]')) return;
  origWarn(...args);
};

// Bounded LRU + TTL cache to protect container memory on single-instance PaaS deployments
class BoundedTTLCache<V> {
  private map = new Map<string, { value: V; timestamp: number; ttl: number; meta?: any }>();
  constructor(private maxEntries: number, private defaultTtlMs: number) {}

  get(key: string): { value: V; timestamp: number; fresh: boolean; meta?: any } | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    // Promote to most-recently-used
    this.map.delete(key);
    this.map.set(key, entry);
    const age = Date.now() - entry.timestamp;
    return {
      value: entry.value,
      timestamp: entry.timestamp,
      fresh: age < entry.ttl,
      meta: entry.meta,
    };
  }

  getFresh(key: string): V | null {
    const hit = this.get(key);
    return hit && hit.fresh ? hit.value : null;
  }

  getStale(key: string, maxStaleMs: number): V | null {
    const hit = this.get(key);
    if (!hit) return null;
    return Date.now() - hit.timestamp < maxStaleMs ? hit.value : null;
  }

  set(key: string, value: V, customTtlMs?: number, meta?: any): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, {
      value,
      timestamp: Date.now(),
      ttl: customTtlMs ?? this.defaultTtlMs,
      meta,
    });
  }

  entries(): IterableIterator<[string, { value: V; timestamp: number; ttl: number; meta?: any }]> {
    return this.map.entries();
  }
}

function normalizeSearchQuery(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,!?;:'"]+|[\s.,!?;:'"]+$/g, '')
    .trim();
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Bounded caches (safe for low-RAM Docker containers)
const SEARCH_CACHE_TTL = 60 * 60 * 1000; // 60 minutes for non-empty search results
const SEARCH_EMPTY_TTL = 2 * 60 * 1000; // 2 minutes for legitimate empty results
const SEARCH_STALE_FALLBACK_TTL = 24 * 60 * 60 * 1000; // 24h stale-if-error safety net
const DETAIL_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours for album/artist tracklists

const searchCache = new BoundedTTLCache<any[]>(400, SEARCH_CACHE_TTL);
const albumCache = new BoundedTTLCache<any>(150, DETAIL_CACHE_TTL);
const artistCache = new BoundedTTLCache<any>(150, DETAIL_CACHE_TTL);
const streamCache = new Map<string, { url: string; mimeType: string; timestamp: number }>();
const CACHE_TTL = 30 * 60 * 1000; // 30 minutes (for stream metadata)

// Single-flight request coalescing maps (prevents duplicate concurrent upstream hits)
const inFlightSearches = new Map<string, Promise<{ results: any[]; hadError: boolean }>>();
const inFlightAlbums = new Map<string, Promise<any>>();
const inFlightArtists = new Map<string, Promise<any>>();

let innertubeInstance: Innertube | null = null;
let innertubePromise: Promise<Innertube> | null = null;

async function getInnertube(): Promise<Innertube> {
  if (innertubeInstance) return innertubeInstance;
  if (!innertubePromise) {
    innertubePromise = withTimeout(
      Innertube.create({
        cache: new UniversalCache(false),
        generate_session_locally: true,
      }),
      8000,
      'Innertube init'
    )
      .then((yt) => {
        innertubeInstance = yt;
        return yt;
      })
      .catch((err) => {
        // Always reset on error/timeout so future requests can retry cleanly
        innertubePromise = null;
        throw err;
      });
  }
  return innertubePromise;
}

// 1. Healthcheck
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    app: 'Muzika',
    version: APP_VERSION,
    build: APP_BUILD,
    release: APP_RELEASE_NAME,
    uptime: Math.floor(process.uptime()),
    timestamp: Date.now(),
  });
});

// 2. YouTube Music Search Endpoint (Supports songs, verified artists, and official albums)
// Includes bounded LRU cache, superset reuse, single-flight coalescing, and strict upstream timeouts
app.get('/api/search', async (req: Request, res: Response) => {
  const query = String(req.query.q || '').trim();
  const normalizedQuery = normalizeSearchQuery(query);
  const searchType = String(req.query.type || 'song').toLowerCase().trim();
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || '25'), 10)));

  if (!normalizedQuery) {
    return res.json([]);
  }

  const canonicalBaseKey = `${searchType}_${normalizedQuery}`;
  const exactKey = `${canonicalBaseKey}_${limit}`;

  // 1. Check exact cache hit or superset cache hit (e.g. cached limit=30 satisfies limit=12)
  const exactHit = searchCache.getFresh(exactKey);
  if (exactHit) {
    res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    res.set('X-Search-Cache', 'HIT');
    return res.json(exactHit);
  }

  const supersetPrefix = `${canonicalBaseKey}_`;
  for (const [k, entry] of searchCache.entries()) {
    if (!k.startsWith(supersetPrefix)) continue;
    const age = Date.now() - entry.timestamp;
    if (age >= entry.ttl) continue;
    const cachedLimit = Number(entry.meta?.limit || 0);
    if (cachedLimit >= limit && Array.isArray(entry.value) && entry.value.length > 0) {
      res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
      res.set('X-Search-Cache', 'HIT-SUPERSET');
      return res.json(entry.value.slice(0, limit));
    }
  }

  // 2. Single-flight coalescing so duplicate concurrent searches hit upstream only once
  let searchPromise = inFlightSearches.get(exactKey);
  if (!searchPromise) {
    searchPromise = (async (): Promise<{ results: any[]; hadError: boolean }> => {
      const results: any[] = [];
      const seen = new Set<string>();
      let hadError = false;

      const yt = await getInnertube();

      // A. Artists Search
      if (searchType === 'artist') {
        try {
          const artistRes = await withTimeout(
            yt.music.search(query, { type: 'artist' }),
            6500,
            'YT artist search'
          );
          const artists = (artistRes.artists as any)?.contents || [];
          for (const item of artists) {
            const aId = String(item.id || '');
            if (!aId || seen.has(aId)) continue;
            seen.add(aId);

            const name = String(item.name || item.title || 'Unknown Artist');
            const thumbs = item.thumbnails || [];
            const thumbnailUrl =
              thumbs[thumbs.length - 1]?.url ||
              thumbs[0]?.url ||
              `https://i.ytimg.com/i/${aId}/1.jpg`;

            const rawSub = item.subscribers || item.subtitle;
            let subscribers = 'Verified Artist';
            if (typeof rawSub === 'string') {
              subscribers = rawSub;
            } else if (rawSub && typeof rawSub === 'object') {
              if (typeof rawSub.text === 'string') {
                subscribers = rawSub.text;
              } else if (Array.isArray(rawSub.runs)) {
                subscribers = rawSub.runs.map((r: any) => r.text || '').join('');
              }
            }

            results.push({
              id: aId,
              name,
              thumbnailUrl,
              subscribers,
              topSongs: [],
            });

            if (results.length >= limit) break;
          }
        } catch (aErr: any) {
          hadError = true;
          console.warn('YouTube Music artist search error:', aErr?.message || aErr);
        }
        return { results, hadError };
      }

      // B. Albums Search
      if (searchType === 'album') {
        try {
          const albumRes = await withTimeout(
            yt.music.search(query, { type: 'album' }),
            6500,
            'YT album search'
          );
          const albums = (albumRes.albums as any)?.contents || [];
          for (const item of albums) {
            const albId = String(item.id || '');
            if (!albId || seen.has(albId)) continue;
            seen.add(albId);

            const title = String(item.title || 'Untitled Album');
            const artist = String(item.author?.name || item.artists?.[0]?.name || 'Unknown Artist');
            const year = item.year ? String(item.year) : undefined;
            const thumbs = item.thumbnails || [];
            const coverUrl =
              thumbs[thumbs.length - 1]?.url ||
              thumbs[0]?.url ||
              'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=500&q=80';

            results.push({
              id: albId,
              title,
              artist,
              year,
              coverUrl,
              songs: [],
            });

            if (results.length >= limit) break;
          }
        } catch (albErr: any) {
          hadError = true;
          console.warn('YouTube Music album search error:', albErr?.message || albErr);
        }
        return { results, hadError };
      }

      // C. Songs Search
      // 1. Primary search: YouTube Music dedicated songs catalog (bounded timeout)
      try {
        const songRes = await withTimeout(
          yt.music.search(query, { type: 'song' }),
          6500,
          'YT song search'
        );
        const songs = (songRes.songs as any)?.contents || [];
        for (const item of songs) {
          const vidId = String(item.id || '');
          if (!vidId || seen.has(vidId)) continue;
          seen.add(vidId);

          const artist = Array.isArray(item.artists)
            ? item.artists.map((a: any) => a.name).filter(Boolean).join(', ')
            : (item.artist?.name || 'Unknown Artist');
          const durationSeconds = item.duration?.seconds || 210;
          const title = item.title || 'Untitled Song';
          const thumbnailUrl =
            item.thumbnails?.[item.thumbnails.length - 1]?.url ||
            `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`;

          results.push({
            id: `yt-${vidId}`,
            title,
            artist,
            album: item.album?.name || undefined,
            duration: durationSeconds,
            thumbnailUrl,
            source: 'youtube',
            youtubeId: vidId,
            playCount: 0,
          });

          if (results.length >= limit) break;
        }
      } catch (songErr: any) {
        hadError = true;
        console.warn('YouTube Music songs search notice:', songErr?.message || songErr);
      }

      // 2. Secondary search: only fetch videos when songs returned too few matches
      // (YT Music typically returns ~20 official songs; calling video on every limit=30 doubled latency)
      if (results.length < Math.min(limit, 15)) {
        try {
          const vidRes = await withTimeout(
            yt.music.search(query, { type: 'video' }),
            5000,
            'YT video search'
          );
          const videos = (vidRes.videos as any)?.contents || [];
          for (const item of videos) {
            const vidId = String(item.id || '');
            if (!vidId || seen.has(vidId)) continue;
            seen.add(vidId);

            const artist = Array.isArray(item.artists)
              ? item.artists.map((a: any) => a.name).filter(Boolean).join(', ')
              : (item.author?.name || 'Unknown Artist');
            const durationSeconds = item.duration?.seconds || 210;
            const title = item.title || 'Untitled Song';
            const thumbnailUrl =
              item.thumbnails?.[item.thumbnails.length - 1]?.url ||
              `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`;

            results.push({
              id: `yt-${vidId}`,
              title,
              artist,
              duration: durationSeconds,
              thumbnailUrl,
              source: 'youtube',
              youtubeId: vidId,
              playCount: 0,
            });

            if (results.length >= limit) break;
          }
        } catch (vidErr: any) {
          hadError = true;
          console.warn('YouTube Music videos search notice:', vidErr?.message || vidErr);
        }
      }

      // 3. Fallback: General YouTube search only if YouTube Music returned 0 tracks
      if (results.length === 0) {
        try {
          const searchRes = await withTimeout(yt.search(query), 5000, 'YT general search');
          const items = (searchRes.videos || []).slice(0, limit);
          for (const item of items) {
            const v = item as any;
            const vidId = String(v.id || '');
            if (!vidId || seen.has(vidId)) continue;
            seen.add(vidId);

            results.push({
              id: `yt-${vidId}`,
              title: v.title?.text || v.title || 'Untitled Song',
              artist: v.author?.name || v.author || 'Unknown Artist',
              duration: v.duration?.seconds || 210,
              thumbnailUrl:
                v.thumbnails?.[v.thumbnails.length - 1]?.url ||
                `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`,
              source: 'youtube',
              youtubeId: vidId,
              playCount: 0,
            });
          }
          if (results.length > 0) hadError = false;
        } catch (genErr: any) {
          hadError = true;
          console.warn('YouTube general search notice:', genErr?.message || genErr);
        }
      }

      return { results, hadError };
    })().finally(() => {
      inFlightSearches.delete(exactKey);
    });

    inFlightSearches.set(exactKey, searchPromise);
  }

  try {
    const { results, hadError } = await searchPromise;

    if (results.length > 0) {
      searchCache.set(exactKey, results, SEARCH_CACHE_TTL, { limit });
      console.log(`[Search] Query: "${query}" (${searchType}) -> ${results.length} items found`);
      res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
      res.set('X-Search-Cache', 'MISS');
      return res.json(results);
    }

    // Upstream returned 0 results: serve stale cache if available (stale-if-error)
    const stale = searchCache.getStale(exactKey, SEARCH_STALE_FALLBACK_TTL);
    if (stale && stale.length > 0) {
      res.set('Cache-Control', 'public, max-age=60');
      res.set('X-Search-Cache', 'STALE');
      return res.json(stale);
    }

    // Only cache genuinely empty results briefly; NEVER poison cache with transient upstream errors
    if (!hadError) {
      searchCache.set(exactKey, [], SEARCH_EMPTY_TTL, { limit });
    }
    return res.json([]);
  } catch (err: any) {
    console.error('Error during /api/search:', err?.message || err);
    const stale = searchCache.getStale(exactKey, SEARCH_STALE_FALLBACK_TTL);
    if (stale && stale.length > 0) {
      res.set('X-Search-Cache', 'STALE-ERR');
      return res.json(stale);
    }
    return res.json([]);
  }
});

// 2b. YouTube Music Album Tracks Endpoint (with bounded cache & single-flight)
app.get('/api/album', async (req: Request, res: Response) => {
  const id = String(req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Album ID required' });

  const cached = albumCache.getFresh(id);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=1800, stale-while-revalidate=86400');
    return res.json(cached);
  }

  let promise = inFlightAlbums.get(id);
  if (!promise) {
    promise = (async () => {
      const yt = await getInnertube();
      const alb = await withTimeout(yt.music.getAlbum(id), 8000, 'YT album fetch');
      const header = alb.header as any;
      const title = header?.title?.text || header?.title || 'Album';
      const artist =
        header?.strapline_text_one?.text ||
        header?.author?.name ||
        header?.artists?.[0]?.name ||
        'Artist';
      const coverUrl =
        header?.thumbnail?.contents?.[0]?.url ||
        (alb as any).thumbnails?.[0]?.url ||
        'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=500&q=80';
      const year = header?.subtitle?.text ? header.subtitle.text.replace(/[^0-9]/g, '') : undefined;

      const songs: any[] = [];
      for (const item of (alb.contents || [])) {
        const track = item as any;
        const vidId = track.id;
        if (!vidId) continue;

        songs.push({
          id: `yt-${vidId}`,
          title: track.title || 'Untitled Track',
          artist: track.author?.name || track.artists?.[0]?.name || artist,
          album: title,
          duration: track.duration?.seconds || 210,
          thumbnailUrl: coverUrl,
          source: 'youtube',
          youtubeId: vidId,
          playCount: 0,
        });
      }

      const payload = { id, title, artist, coverUrl, year, songs };
      if (songs.length > 0) albumCache.set(id, payload);
      return payload;
    })().finally(() => {
      inFlightAlbums.delete(id);
    });
    inFlightAlbums.set(id, promise);
  }

  try {
    const payload = await promise;
    res.set('Cache-Control', 'public, max-age=1800, stale-while-revalidate=86400');
    return res.json(payload);
  } catch (err: any) {
    console.error('Error in /api/album:', err?.message || err);
    const stale = albumCache.getStale(id, SEARCH_STALE_FALLBACK_TTL);
    if (stale) return res.json(stale);
    return res.status(500).json({ error: 'Failed to fetch album tracks' });
  }
});

// 2c. YouTube Music Artist Top Songs & Info Endpoint (with bounded cache & single-flight)
app.get('/api/artist', async (req: Request, res: Response) => {
  const id = String(req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Artist ID required' });

  const cached = artistCache.getFresh(id);
  if (cached) {
    res.set('Cache-Control', 'public, max-age=1800, stale-while-revalidate=86400');
    return res.json(cached);
  }

  let promise = inFlightArtists.get(id);
  if (!promise) {
    promise = (async () => {
      const yt = await getInnertube();
      const art = await withTimeout(yt.music.getArtist(id), 8000, 'YT artist fetch');
      const header = art.header as any;
      const name = header?.title?.text || header?.title || 'Artist';
      const subscribers = header?.subscribers?.text || header?.subscribers || 'Verified Artist';
      const bannerUrl = header?.thumbnails?.[header.thumbnails.length - 1]?.url;

      const topSongsSection = art.sections.find(
        (s: any) =>
          (s.title?.text || '').toLowerCase().includes('top') ||
          (s.title?.text || '').toLowerCase().includes('song')
      );

      const topSongs: any[] = [];
      if (topSongsSection && topSongsSection.contents) {
        for (const item of (topSongsSection.contents as any[])) {
          const vidId = item.id;
          if (!vidId) continue;

          topSongs.push({
            id: `yt-${vidId}`,
            title: item.title || 'Untitled Song',
            artist: item.artists?.[0]?.name || name,
            album: item.album?.name || undefined,
            duration: item.duration?.seconds || 210,
            thumbnailUrl:
              item.thumbnails?.[item.thumbnails.length - 1]?.url ||
              `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`,
            source: 'youtube',
            youtubeId: vidId,
            playCount: 0,
          });
        }
      }

      const payload = { id, name, subscribers, bannerUrl, topSongs };
      if (topSongs.length > 0) artistCache.set(id, payload);
      return payload;
    })().finally(() => {
      inFlightArtists.delete(id);
    });
    inFlightArtists.set(id, promise);
  }

  try {
    const payload = await promise;
    res.set('Cache-Control', 'public, max-age=1800, stale-while-revalidate=86400');
    return res.json(payload);
  } catch (err: any) {
    console.error('Error in /api/artist:', err?.message || err);
    const stale = artistCache.getStale(id, SEARCH_STALE_FALLBACK_TTL);
    if (stale) return res.json(stale);
    return res.status(500).json({ error: 'Failed to fetch artist info' });
  }
});

function decodeHtmlEntities(str: string): string {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function normalizeMatchText(str: string): string {
  return decodeHtmlEntities(str)
    .toLowerCase()
    .replace(/\(feat\.?[^)]*\)|\(ft\.?[^)]*\)|\[[^\]]*\]/gi, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(official|music video|lyric video|audio|hd|4k|topic|vevo)\b/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTokens(str: string): string[] {
  const stop = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'feat', 'ft', 'by', 'with', 'in', 'on']);
  return normalizeMatchText(str)
    .split(' ')
    .filter((t) => t.length > 0 && !stop.has(t));
}

function tokenOverlap(queryStr: string, targetStr: string): number {
  const qTokens = getTokens(queryStr);
  const tTokens = new Set(getTokens(targetStr));
  if (qTokens.length === 0 || tTokens.size === 0) return 0;
  let hits = 0;
  for (const t of qTokens) {
    if (tTokens.has(t)) hits++;
  }
  return hits / qTokens.length;
}

function extractSaavnArtistText(hit: any): string {
  if (typeof hit.primaryArtists === 'string' && hit.primaryArtists.trim()) {
    return decodeHtmlEntities(hit.primaryArtists);
  }
  if (Array.isArray(hit.artists?.primary)) {
    return decodeHtmlEntities(hit.artists.primary.map((a: any) => a.name).filter(Boolean).join(', '));
  }
  if (typeof hit.featuredArtists === 'string' && hit.featuredArtists.trim()) {
    return decodeHtmlEntities(hit.featuredArtists);
  }
  return '';
}

function isStrictTrackMatch(
  hit: any,
  reqTitle: string,
  reqArtist: string,
  reqDurationSec?: number
): boolean {
  const hitTitle = decodeHtmlEntities(hit.name || hit.title || '');
  const hitArtists = extractSaavnArtistText(hit);
  const hitAlbum = decodeHtmlEntities(hit.album?.name || '');

  const normReqTitle = normalizeMatchText(reqTitle);
  const normHitTitle = normalizeMatchText(hitTitle);

  if (!normReqTitle || !normHitTitle) return false;

  // 1. Title similarity check
  const titleExactOrContains =
    normHitTitle === normReqTitle ||
    normHitTitle.includes(normReqTitle) ||
    normReqTitle.includes(normHitTitle);
  const titleOverlap = tokenOverlap(normReqTitle, normHitTitle);
  const reverseTitleOverlap = tokenOverlap(normHitTitle, normReqTitle);

  if (!titleExactOrContains && (titleOverlap < 0.7 || reverseTitleOverlap < 0.5)) {
    return false;
  }

  // Prevent accidentally matching karaoke/instrumental/cover/slowed versions unless requested
  const modifierWords = ['instrumental', 'karaoke', 'lofi', 'slowed', 'reverb', 'remix', '8d', 'sped up', 'nightcore'];
  for (const mod of modifierWords) {
    if (normHitTitle.includes(mod) && !normReqTitle.includes(mod)) {
      return false;
    }
  }

  // 2. Artist verification (CRITICAL so covers like KHS never resolve to Ed Sheeran original)
  const cleanArtist = normalizeMatchText(reqArtist);
  const isUnknownArtist =
    !cleanArtist ||
    cleanArtist === 'unknown artist' ||
    cleanArtist === 'unknown' ||
    cleanArtist === 'various artists';

  if (!isUnknownArtist) {
    const combinedHitMeta = `${hitArtists} ${hitTitle} ${hitAlbum}`;
    const artistOverlap = tokenOverlap(cleanArtist, combinedHitMeta);
    const reverseArtistOverlap = tokenOverlap(hitArtists, cleanArtist);
    const directSub =
      normalizeMatchText(hitArtists).includes(cleanArtist) ||
      cleanArtist.includes(normalizeMatchText(hitArtists));

    if (!directSub && artistOverlap < 0.5 && reverseArtistOverlap < 0.5) {
      return false;
    }
  }

  // 3. Duration similarity check (allow 45s variance when artist matched strictly so MV intros don't reject studio audio)
  const hitDur = Number(hit.duration || 0);
  if (reqDurationSec && reqDurationSec > 30 && hitDur > 30) {
    const maxDiff = isUnknownArtist ? 25 : 45;
    if (Math.abs(hitDur - reqDurationSec) > maxDiff) {
      return false;
    }
  }

  return true;
}

let ytdlInstance: Ytdl | null = null;
function getYtdl(): Ytdl {
  if (!ytdlInstance) {
    ytdlInstance = new Ytdl();
  }
  return ytdlInstance;
}

function buildStreamSearchQueries(rawTitle: string, rawArtist: string): string[] {
  const queries: string[] = [];
  const pushUnique = (q: string) => {
    const clean = q.replace(/\s+/g, ' ').trim();
    if (clean && !queries.includes(clean)) queries.push(clean);
  };

  // Extract featured artist names from "(feat. X)" / "[ft. X]" before stripping brackets
  const featMatches = Array.from(
    rawTitle.matchAll(/[\(\[]\s*(?:feat\.?|ft\.?|with)\s+([^\)\]]+)[\)\]]/gi)
  )
    .map((m) => m[1].replace(/[&,]/g, ' ').trim())
    .filter(Boolean);

  const baseTitle = rawTitle
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(official\s*(?:music\s*)?video|lyric\s*video|lyrics|audio|hd|4k)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const primaryArtist = rawArtist
    .split(/,|&|\bfeat\.?\b|\bft\.?\b|\bx\b/i)[0]
    ?.trim() || rawArtist;

  if (featMatches.length > 0 && baseTitle) {
    pushUnique(`${baseTitle} ${featMatches.join(' ')} ${primaryArtist}`.trim());
  }
  if (baseTitle && rawArtist) {
    pushUnique(`${baseTitle} ${rawArtist}`.trim());
  }
  if (baseTitle && primaryArtist && primaryArtist !== rawArtist) {
    pushUnique(`${baseTitle} ${primaryArtist}`.trim());
  }
  if (rawTitle && rawArtist) {
    pushUnique(`${rawTitle} ${rawArtist}`.trim());
  }
  if (!rawArtist && baseTitle) {
    pushUnique(baseTitle);
  }

  return queries.slice(0, 3);
}

async function fetchYouTubeOembedMeta(vidId: string): Promise<{ title: string; artist: string; thumbnailUrl: string } | null> {
  if (!vidId || vidId.length < 6) return null;
  try {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(vidId)}&format=json`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) return null;
    const data: any = await resp.json();
    if (!data?.title) return null;

    let parsedTitle = String(data.title).trim();
    let parsedArtist = String(data.author_name || '')
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/VEVO$/i, '')
      .trim();

    // Parse "Artist - Song Title" format common on YouTube official & label uploads
    const dashParts = parsedTitle.split(/\s+[-–—]\s+/);
    if (dashParts.length >= 2 && dashParts[0].length >= 2 && dashParts[0].length <= 45) {
      const candidateArtist = dashParts[0].trim();
      const candidateTitle = dashParts.slice(1).join(' - ').trim();
      const isGenericChannel =
        !parsedArtist ||
        /records|music|t-series|sony|zee|warner|atlantic|universal|official|lyrics|nation|channel|topic/i.test(
          parsedArtist
        );
      if (isGenericChannel || candidateArtist.toLowerCase().includes(parsedArtist.toLowerCase().slice(0, 4))) {
        parsedArtist = candidateArtist;
        parsedTitle = candidateTitle;
      }
    }

    return {
      title: parsedTitle,
      artist: parsedArtist || 'Unknown Artist',
      thumbnailUrl: String(data.thumbnail_url || `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`),
    };
  } catch {
    return null;
  }
}

// 3. High-Fidelity Audio Stream Resolution & Proxying Endpoint (320kbps AAC/MP4 full-length streams)
app.get('/api/stream', async (req: Request, res: Response) => {
  let title = String(req.query.title || '').trim();
  let artist = String(req.query.artist || '').trim();
  const rawId = String(req.query.id || '').trim();
  const vidId = rawId.replace(/^yt-/, '');
  const reqDuration = parseInt(String(req.query.duration || '0'), 10) || 0;
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const strictVid = req.query.strictVid === '1' || req.query.strictVid === 'true';

  // Set permissive CORS headers for media streaming & range scrubbing
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');

  const isArtistUnknown =
    !artist ||
    artist.toLowerCase() === 'unknown artist' ||
    artist.toLowerCase() === 'unknown' ||
    artist.toLowerCase() === 'various artists';

  // If artist is missing (e.g. .db import) and we have a YouTube video ID, enrich metadata via oEmbed first!
  if (isArtistUnknown && vidId && !vidId.startsWith('online-') && !vidId.startsWith('local-')) {
    const meta = await fetchYouTubeOembedMeta(vidId);
    if (meta) {
      if (!title || title === 'Untitled Song') title = meta.title;
      if (meta.artist && meta.artist !== 'Unknown Artist') {
        artist = meta.artist;
      }
    }
  }

  const effectiveArtist =
    artist &&
    artist.toLowerCase() !== 'unknown artist' &&
    artist.toLowerCase() !== 'unknown'
      ? artist
      : '';
  const searchQuery = `${title} ${effectiveArtist}`.trim();
  const cacheKey = `${vidId || 'noid'}::${strictVid ? 'strict' : 'norm'}::${searchQuery.toLowerCase()}::${reqDuration}`;

  if (!searchQuery && !vidId) {
    return res.status(400).json({ error: 'Missing stream parameters (title, artist, or id required)' });
  }

  try {
    const requestedDirectUrl = String(req.query.directUrl || '').trim();
    const isTrustedDirectUrl = (candidate: string): boolean => {
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol !== 'https:') return false;
        const host = parsed.hostname.toLowerCase();
        return (
          host.endsWith('saavncdn.com') ||
          host.endsWith('googlevideo.com') ||
          host.endsWith('itunes.apple.com') ||
          host.endsWith('mzstatic.com')
        );
      } catch {
        return false;
      }
    };

    let streamInfo = forceRefresh ? undefined : streamCache.get(cacheKey);

    if (!streamInfo && !forceRefresh && requestedDirectUrl && isTrustedDirectUrl(requestedDirectUrl)) {
      streamInfo = { url: requestedDirectUrl, mimeType: 'audio/mp4', timestamp: Date.now() };
      streamCache.set(cacheKey, streamInfo);
    }

    if (!streamInfo || Date.now() - streamInfo.timestamp > CACHE_TTL) {
      let resolvedUrl: string | null = null;
      let mimeType = 'audio/mp4';

      // 1. Strict 320kbps JioSaavn lookup (skip when strictVid=1 targets an explicitly synced YouTube video ID)
      if (title && !(strictVid && vidId)) {
        const queryVariants = buildStreamSearchQueries(title, effectiveArtist);
        const allowLooseWithoutArtist = !effectiveArtist && !vidId;

        for (const queryTerm of queryVariants) {
          if (resolvedUrl) break;
          try {
            const endpoint = `https://saavn-api-one.vercel.app/search/songs?query=${encodeURIComponent(queryTerm)}`;
            const resp = await fetch(endpoint, { signal: AbortSignal.timeout(4000) });
            if (resp.ok) {
              const data: any = await resp.json();
              const results = data.data?.results || data.results;
              if (Array.isArray(results)) {
                const matchedHit = results.slice(0, 8).find((hit: any) => {
                  if (!hit || !hit.downloadUrl) return false;
                  if (!effectiveArtist && !allowLooseWithoutArtist) {
                    return false;
                  }
                  return isStrictTrackMatch(hit, title, effectiveArtist, reqDuration);
                });

                if (matchedHit && matchedHit.downloadUrl) {
                  const downloadObj =
                    matchedHit.downloadUrl.find((d: any) => d.quality === '320kbps') ||
                    matchedHit.downloadUrl[matchedHit.downloadUrl.length - 1];
                  const directLink = downloadObj?.link || downloadObj?.url;
                  if (directLink) {
                    resolvedUrl = directLink;
                    mimeType = 'audio/mp4';
                    break;
                  }
                }
              }
            }
          } catch {
            // continue next query variant
          }
        }
      }

      // 2. Direct YouTube Music stream resolution via InnerTube if vidId exists (6s fast timeout)
      if (!resolvedUrl && vidId && !vidId.startsWith('online-') && !vidId.startsWith('local-')) {
        try {
          const yt = await Promise.race([
            getInnertube(),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Innertube timeout')), 4500)),
          ]);
          for (const client of ['IOS', 'ANDROID', 'WEB'] as const) {
            try {
              const info = await Promise.race([
                yt.getBasicInfo(vidId, { client }),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('getBasicInfo timeout')), 3500)),
              ]);
              const format = info.chooseFormat({ quality: 'best', type: 'audio' });
              if (format) {
                const deciphered = format.url || (await format.decipher(yt.session.player));
                if (deciphered) {
                  resolvedUrl = deciphered;
                  mimeType = format.mime_type || 'audio/mp4';
                  break;
                }
              }
            } catch {
              // try next client
            }
          }
        } catch (ytErr: any) {
          console.warn('YouTube Music decipher notice:', ytErr?.message || ytErr);
        }
      }

      // 3. Fallback: @distube/ytdl-core extraction (works cleanly on residential/self-hosted IPs, 5s timeout)
      if (!resolvedUrl && vidId && !vidId.startsWith('online-') && !vidId.startsWith('local-')) {
        try {
          const ytdl = getYtdl();
          const info = await Promise.race([
            ytdl.getInfo(vidId),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('ytdl timeout')), 5000)),
          ]);
          const format = chooseFormat(info.formats, {
            quality: 'highestaudio',
            filter: (f) => f.hasAudio && !f.hasVideo,
          });
          if (format?.url) {
            resolvedUrl = format.url;
            mimeType = format.mimeType?.split(';')[0] || 'audio/mp4';
          }
        } catch {
          // ignore if YouTube blocks datacenter IP or times out
        }
      }

      const requestedDirectUrl = String(req.query.directUrl || '').trim();
      const isTrustedDirectUrl = (candidate: string): boolean => {
        try {
          const parsed = new URL(candidate);
          if (parsed.protocol !== 'https:') return false;
          const host = parsed.hostname.toLowerCase();
          return (
            host.endsWith('saavncdn.com') ||
            host.endsWith('googlevideo.com') ||
            host.endsWith('itunes.apple.com') ||
            host.endsWith('mzstatic.com')
          );
        } catch {
          return false;
        }
      };

      if (!resolvedUrl && requestedDirectUrl && isTrustedDirectUrl(requestedDirectUrl)) {
        resolvedUrl = requestedDirectUrl;
      }

      if (resolvedUrl) {
        streamInfo = { url: resolvedUrl, mimeType, timestamp: Date.now() };
        streamCache.set(cacheKey, streamInfo);
      }
    }

    if (streamInfo && streamInfo.url) {
      // If client requests JSON payload with resolved stream URL
      if (req.query.json === 'true') {
        return res.json({ streamUrl: streamInfo.url, mimeType: streamInfo.mimeType });
      }

      // Proxy remote stream with HTTP Range support for HTML5 <audio> tag & offline caching
      const range = req.headers.range;
      const fetchHeaders: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      };
      if (range) {
        fetchHeaders['Range'] = range;
      }

      // Timeout ONLY the upstream header handshake (12s), NOT the entire file transfer!
      const headerCtrl = new AbortController();
      const headerTimer = setTimeout(() => headerCtrl.abort(), 12000);
      let streamResp: globalThis.Response;
      try {
        streamResp = await fetch(streamInfo.url, {
          headers: fetchHeaders,
          signal: headerCtrl.signal,
        });
      } finally {
        clearTimeout(headerTimer);
      }

      const respContentType = (streamResp.headers.get('content-type') || '').toLowerCase();
      const isValidMediaResp =
        (streamResp.ok || streamResp.status === 206) &&
        !respContentType.includes('text/html') &&
        !respContentType.includes('application/xml') &&
        !respContentType.includes('application/json');

      if (isValidMediaResp) {
        const statusCode = range || streamResp.status === 206 ? 206 : streamResp.status;
        res.status(statusCode);
        res.setHeader('Content-Type', streamInfo.mimeType || 'audio/mp4');
        res.setHeader('Accept-Ranges', 'bytes');
        const isDownload = req.query.download === '1' || req.query.refresh === '1';
        res.setHeader('Cache-Control', isDownload ? 'no-store' : 'public, max-age=3600');

        const contentRange = streamResp.headers.get('content-range');
        if (contentRange) res.setHeader('Content-Range', contentRange);

        const contentLength = streamResp.headers.get('content-length');
        if (contentLength) res.setHeader('Content-Length', contentLength);

        if (streamResp.body) {
          const reader = streamResp.body.getReader();
          req.on('close', () => {
            reader.cancel().catch(() => {});
          });
          const pump = async () => {
            while (true) {
              // 20s per-chunk idle timeout prevents hung sockets without killing slow valid transfers
              const chunk = await Promise.race([
                reader.read(),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Upstream chunk timeout')), 20000)),
              ]);
              if (chunk.done) break;
              if (res.writableEnded) {
                reader.cancel().catch(() => {});
                break;
              }
              const ok = res.write(chunk.value);
              if (!ok && !res.writableEnded) {
                await new Promise<void>((resolve) => res.once('drain', resolve));
              }
            }
            if (!res.writableEnded) res.end();
          };
          pump().catch(() => {
            reader.cancel().catch(() => {});
            if (!res.writableEnded) res.end();
          });
          return;
        }
      } else {
        // Evict stale upstream URL from cache if CDN rejected it
        streamCache.delete(cacheKey);
      }
    }

    return res.status(404).json({ error: 'Direct audio stream not available' });
  } catch (err: any) {
    console.error('Error in /api/stream:', err?.message || err);
    return res.status(500).json({ error: 'Stream resolution failed' });
  }
});

// 3b. Sync Song Candidates Endpoint (Resolves metadata + potential YouTube & 320kbps direct matches)
app.get('/api/sync-candidates', async (req: Request, res: Response) => {
  const customQuery = String(req.query.q || '').trim();
  const title = String(req.query.title || '').trim();
  const artist = String(req.query.artist || '').trim();
  const rawId = String(req.query.vidId || '').trim();
  const vidId = rawId.replace(/^yt-/, '');
  const limit = Math.min(30, Math.max(5, parseInt(String(req.query.limit || '18'), 10)));

  try {
    let resolvedMeta: { title: string; artist: string; thumbnailUrl: string } | null = null;
    if (vidId && !vidId.startsWith('online-') && !vidId.startsWith('local-')) {
      resolvedMeta = await fetchYouTubeOembedMeta(vidId);
    }

    const isArtistUnknown =
      !artist ||
      artist.toLowerCase() === 'unknown artist' ||
      artist.toLowerCase() === 'unknown' ||
      artist.toLowerCase() === 'various artists';

    let searchQuery = customQuery;
    if (!searchQuery) {
      if (!isArtistUnknown && title) {
        searchQuery = `${title} ${artist}`.trim();
      } else if (resolvedMeta) {
        const cleanMetaArtist =
          resolvedMeta.artist && resolvedMeta.artist !== 'Unknown Artist' ? resolvedMeta.artist : '';
        searchQuery = `${resolvedMeta.title || title} ${cleanMetaArtist}`.trim();
      } else {
        searchQuery = title;
      }
    }

    if (!searchQuery) {
      return res.json({ resolvedMeta, candidates: [] });
    }

    // Build prioritized JioSaavn search queries (supports cleaner title+artist variants alongside raw query)
    const cleanResolvedArtist =
      resolvedMeta?.artist && resolvedMeta.artist !== 'Unknown Artist' ? resolvedMeta.artist : '';
    const effectiveTitle = title || resolvedMeta?.title || '';
    const effectiveArtist = !isArtistUnknown ? artist : cleanResolvedArtist;
    const saavnQueryList: string[] = [];
    const pushSaavnQ = (q: string) => {
      const cleaned = q.replace(/\s+/g, ' ').trim();
      if (cleaned && !saavnQueryList.some((existing) => existing.toLowerCase() === cleaned.toLowerCase())) {
        saavnQueryList.push(cleaned);
      }
    };
    if (customQuery) {
      pushSaavnQ(customQuery);
      const strippedCustom = customQuery.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
      pushSaavnQ(strippedCustom);
    } else {
      pushSaavnQ(searchQuery);
      if (effectiveTitle) {
        for (const variant of buildStreamSearchQueries(effectiveTitle, effectiveArtist)) {
          pushSaavnQ(variant);
        }
      }
    }

    // Search JioSaavn 320kbps (BG & offline playable) and YouTube Music songs + videos in parallel
    const [saavnResults, ytResults] = await Promise.all([
      (async () => {
        const list: any[] = [];
        const seenSaavnIds = new Set<string>();
        for (const qVariant of saavnQueryList.slice(0, 2)) {
          if (list.length >= 10) break;
          try {
            const resp = await fetch(
              `https://saavn-api-one.vercel.app/search/songs?query=${encodeURIComponent(qVariant)}`,
              { signal: AbortSignal.timeout(3500) }
            );
            if (resp.ok) {
              const data: any = await resp.json();
              const hits = data.data?.results || data.results || [];
              for (const hit of hits.slice(0, 10)) {
                if (!hit?.downloadUrl || !hit?.id || seenSaavnIds.has(String(hit.id))) continue;
                const downloadObj =
                  hit.downloadUrl.find((d: any) => d.quality === '320kbps') ||
                  hit.downloadUrl[hit.downloadUrl.length - 1];
                const directLink = downloadObj?.link || downloadObj?.url;
                if (!directLink) continue;

                seenSaavnIds.add(String(hit.id));
                const imgObj =
                  hit.image?.[hit.image.length - 1] || hit.image?.[0];
                const thumbUrl = imgObj?.link || imgObj?.url || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=400&q=80';
                list.push({
                  id: `saavn-${hit.id}`,
                  title: decodeHtmlEntities(hit.name || 'Untitled Song'),
                  artist: extractSaavnArtistText(hit) || 'Unknown Artist',
                  album: hit.album?.name ? decodeHtmlEntities(hit.album.name) : undefined,
                  duration: Number(hit.duration) || 210,
                  thumbnailUrl: thumbUrl,
                  source: 'stream',
                  streamUrl: directLink,
                  year: hit.year || undefined,
                  playCount: 0,
                });
                if (list.length >= 10) break;
              }
            }
          } catch {
            // ignore and try next query variant
          }
        }
        return list;
      })(),
      (async () => {
        const list: any[] = [];
        // Include enriched oEmbed track as a YouTube candidate when vidId exists & not searching custom text
        if (resolvedMeta && vidId && !customQuery) {
          list.push({
            id: `yt-${vidId}`,
            title: resolvedMeta.title || title,
            artist: resolvedMeta.artist,
            duration: 210,
            thumbnailUrl: resolvedMeta.thumbnailUrl,
            source: 'youtube',
            youtubeId: vidId,
            playCount: 0,
          });
        }
        try {
          const yt = await getInnertube();
          const songRes = await yt.music.search(searchQuery, { type: 'song' });
          const songs = (songRes.songs as any)?.contents || [];
          for (const item of songs.slice(0, 10)) {
            const yId = String(item.id || '');
            if (!yId) continue;
            const art = Array.isArray(item.artists)
              ? item.artists.map((a: any) => a.name).filter(Boolean).join(', ')
              : (item.artist?.name || 'Unknown Artist');
            list.push({
              id: `yt-${yId}`,
              title: item.title || 'Untitled Song',
              artist: art,
              album: item.album?.name || undefined,
              duration: item.duration?.seconds || 210,
              thumbnailUrl:
                item.thumbnails?.[item.thumbnails.length - 1]?.url ||
                `https://i.ytimg.com/vi/${yId}/hqdefault.jpg`,
              source: 'youtube',
              youtubeId: yId,
              playCount: 0,
            });
          }

          // Also check official videos / covers (important for e.g. KHS, acoustic covers, remixes)
          const vidRes = await yt.music.search(searchQuery, { type: 'video' });
          const videos = (vidRes.videos as any)?.contents || [];
          for (const item of videos.slice(0, 8)) {
            const yId = String(item.id || '');
            if (!yId) continue;
            const art = Array.isArray(item.artists)
              ? item.artists.map((a: any) => a.name).filter(Boolean).join(', ')
              : (item.author?.name || 'Unknown Artist');
            list.push({
              id: `yt-${yId}`,
              title: item.title || 'Untitled Song',
              artist: art,
              duration: item.duration?.seconds || 210,
              thumbnailUrl:
                item.thumbnails?.[item.thumbnails.length - 1]?.url ||
                `https://i.ytimg.com/vi/${yId}/hqdefault.jpg`,
              source: 'youtube',
              youtubeId: yId,
              playCount: 0,
            });
          }
        } catch (err) {
          console.warn('Sync candidates YT search error:', err);
        }
        return list;
      })(),
    ]);

    // Always place BG & offline playable JioSaavn 320kbps matches first, then YouTube results
    const maxSaavnSlots = ytResults.length > 0 ? Math.min(10, Math.max(6, limit - 4)) : limit;
    const candidates: any[] = [];
    const seenKeys = new Set<string>();

    for (const item of saavnResults.slice(0, maxSaavnSlots)) {
      if (!seenKeys.has(item.id)) {
        seenKeys.add(item.id);
        candidates.push(item);
      }
    }

    for (const item of ytResults) {
      if (candidates.length >= limit) break;
      if (!seenKeys.has(item.id)) {
        seenKeys.add(item.id);
        candidates.push(item);
      }
    }

    return res.json({
      resolvedMeta,
      queryUsed: searchQuery,
      candidates,
    });
  } catch (err: any) {
    console.error('Error in /api/sync-candidates:', err?.message || err);
    return res.json({ resolvedMeta: null, candidates: [] });
  }
});

// 3c. Lightweight allowlisted Cover Art CORS Proxy for MediaSession notification artwork
app.get('/api/cover-proxy', async (req: Request, res: Response) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl) return res.status(400).end();

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return res.status(400).end();
    const host = parsed.hostname.toLowerCase();
    const allowed =
      host === 'i.ytimg.com' ||
      host.endsWith('.ytimg.com') ||
      host.endsWith('.ggpht.com') ||
      host.endsWith('.googleusercontent.com') ||
      host.endsWith('.saavncdn.com') ||
      host.endsWith('.mzstatic.com') ||
      host === 'images.unsplash.com' ||
      host.endsWith('.youtube.com');
    if (!allowed) return res.status(403).end();

    const imgResp = await fetch(parsed.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!imgResp.ok) return res.status(imgResp.status).end();

    const contentType = imgResp.headers.get('content-type') || 'image/jpeg';
    if (!contentType.toLowerCase().startsWith('image/')) return res.status(415).end();

    const buf = Buffer.from(await imgResp.arrayBuffer());
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(buf);
  } catch {
    return res.status(502).end();
  }
});

// 4. Synchronized LRC Lyrics Endpoint via LRCLIB (Free, Open, Millions of synced songs)
app.get('/api/lyrics', async (req: Request, res: Response) => {
  const title = String(req.query.title || '').trim();
  const artist = String(req.query.artist || '').trim();
  const duration = parseInt(String(req.query.duration || '0'), 10);

  if (!title) {
    return res.json({ syncedLyrics: null, plainLyrics: null });
  }

  try {
    const cleanTitle = title.replace(/\([^)]*\)|\[[^\]]*\]/g, '').trim();
    let url = `https://lrclib.net/api/get?track_name=${encodeURIComponent(cleanTitle)}`;
    if (artist && artist !== 'Unknown Artist') {
      url += `&artist_name=${encodeURIComponent(artist)}`;
    }
    if (duration > 0) {
      url += `&duration=${duration}`;
    }

    const resp = await fetch(url, {
      headers: { 'User-Agent': 'MuzikaApp/2.5.0 (https://github.com)' },
      signal: AbortSignal.timeout(4000),
    });

    if (resp.ok) {
      const data: any = await resp.json();
      return res.json({
        syncedLyrics: data.syncedLyrics || null,
        plainLyrics: data.plainLyrics || null,
      });
    }
  } catch {
    // ignore
  }

  return res.json({ syncedLyrics: null, plainLyrics: null });
});

// 4b. Lyrics Translation Endpoint (Tamil, Malayalam, Hindi, etc. -> English, line-aligned for LRC)
const translateCache = new Map<string, { lines: string[]; timestamp: number }>();
const TRANSLATE_CACHE_TTL = 24 * 60 * 60 * 1000;

function detectLyricsLangCode(sample: string): string {
  if (/[\u0B80-\u0BFF]/.test(sample)) return 'ta'; // Tamil
  if (/[\u0D00-\u0D7F]/.test(sample)) return 'ml'; // Malayalam
  if (/[\u0900-\u097F]/.test(sample)) return 'hi'; // Hindi / Devanagari
  if (/[\u0C00-\u0C7F]/.test(sample)) return 'te'; // Telugu
  if (/[\u0C80-\u0CFF]/.test(sample)) return 'kn'; // Kannada
  if (/[\u0980-\u09FF]/.test(sample)) return 'bn'; // Bengali
  if (/[\u0A00-\u0A7F]/.test(sample)) return 'pa'; // Punjabi
  if (/[\u0A80-\u0AFF]/.test(sample)) return 'gu'; // Gujarati
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(sample)) return 'ko'; // Korean
  if (/[\u3040-\u30FF]/.test(sample)) return 'ja'; // Japanese
  if (/[\u4E00-\u9FFF]/.test(sample)) return 'zh-CN'; // Chinese
  if (/[\u0600-\u06FF]/.test(sample)) return 'ar'; // Arabic
  if (/[\u0400-\u04FF]/.test(sample)) return 'ru'; // Cyrillic
  if (/[\u0E00-\u0E7F]/.test(sample)) return 'th'; // Thai
  return 'Autodetect';
}

function isSimpleAsciiSymbolOrBlank(line: string): boolean {
  const t = line.trim();
  return !t || /^[\s♪♫•\-.,!?'"()[\]]+$/.test(t);
}

app.post('/api/translate', async (req: Request, res: Response) => {
  const rawLines = req.body?.lines;
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    return res.status(400).json({ error: 'lines array required' });
  }

  const lines: string[] = rawLines.slice(0, 350).map((l: any) => String(l ?? ''));
  const cacheKey = lines.join('\n');
  const cached = translateCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < TRANSLATE_CACHE_TTL) {
    return res.json({ lines: cached.lines });
  }

  try {
    // 1. Try Google Translate single-shot endpoint (fast on residential / self-hosted servers)
    const nonEmptyIndices: number[] = [];
    const nonEmptyTexts: string[] = [];
    lines.forEach((l, i) => {
      if (!isSimpleAsciiSymbolOrBlank(l)) {
        nonEmptyIndices.push(i);
        nonEmptyTexts.push(l.trim());
      }
    });

    if (nonEmptyTexts.length === 0) {
      return res.json({ lines });
    }

    let googleTranslated: string[] | null = null;
    try {
      // Translate in <=1600-char chunks using newline alignment
      const chunkGroups: { indices: number[]; texts: string[] }[] = [];
      let curIdx: number[] = [];
      let curTxt: string[] = [];
      let curLen = 0;

      for (let i = 0; i < nonEmptyTexts.length; i++) {
        const lineText = nonEmptyTexts[i].replace(/\n+/g, ' ');
        if (curLen + lineText.length + 1 > 1600 && curTxt.length > 0) {
          chunkGroups.push({ indices: curIdx, texts: curTxt });
          curIdx = [];
          curTxt = [];
          curLen = 0;
        }
        curIdx.push(nonEmptyIndices[i]);
        curTxt.push(lineText);
        curLen += lineText.length + 1;
      }
      if (curTxt.length > 0) chunkGroups.push({ indices: curIdx, texts: curTxt });

      const out = [...lines];
      let gFailed = false;
      for (const grp of chunkGroups) {
        const qText = grp.texts.join('\n');
        const gUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(qText)}`;
        const gResp = await fetch(gUrl, { signal: AbortSignal.timeout(4500) });
        if (!gResp.ok) {
          gFailed = true;
          break;
        }
        const gData: any = await gResp.json();
        const combined = Array.isArray(gData?.[0])
          ? gData[0].map((seg: any) => seg?.[0] || '').join('')
          : '';
        const splitLines = combined.split('\n');
        if (!combined || splitLines.length !== grp.texts.length) {
          gFailed = true;
          break;
        }
        grp.indices.forEach((origIdx, j) => {
          out[origIdx] = splitLines[j]?.trim() || out[origIdx];
        });
      }
      if (!gFailed) {
        googleTranslated = out;
      }
    } catch {
      // Fall back to MyMemory below
    }

    if (googleTranslated) {
      if (translateCache.size >= 200) {
        const firstKey = translateCache.keys().next().value;
        if (firstKey) translateCache.delete(firstKey);
      }
      translateCache.set(cacheKey, { lines: googleTranslated, timestamp: Date.now() });
      return res.json({ lines: googleTranslated });
    }

    // 2. Fallback: MyMemory API with script auto-detection & line-aligned chunking
    const detectedLang = detectLyricsLangCode(nonEmptyTexts.join(' '));
    const chunks: { indices: number[]; texts: string[] }[] = [];
    let curIndices: number[] = [];
    let curTexts: string[] = [];
    let curChars = 0;

    for (let i = 0; i < nonEmptyTexts.length; i++) {
      const cleanLine = nonEmptyTexts[i].replace(/\n+/g, ' ');
      if (curChars + cleanLine.length + 1 > 400 && curTexts.length > 0) {
        chunks.push({ indices: curIndices, texts: curTexts });
        curIndices = [];
        curTexts = [];
        curChars = 0;
      }
      curIndices.push(nonEmptyIndices[i]);
      curTexts.push(cleanLine);
      curChars += cleanLine.length + 1;
    }
    if (curTexts.length > 0) {
      chunks.push({ indices: curIndices, texts: curTexts });
    }

    const resultLines = [...lines];
    const translateSingle = async (text: string, lang: string): Promise<string> => {
      try {
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 450))}&langpair=${encodeURIComponent(lang)}|en`;
        const resp = await fetch(mmUrl, { signal: AbortSignal.timeout(5000) });
        if (resp.ok) {
          const d: any = await resp.json();
          const t = String(d?.responseData?.translatedText || '').trim();
          if (t && !t.toUpperCase().startsWith('MYMEMORY WARNING')) {
            return t;
          }
        }
      } catch {}
      return text;
    };

    // Process up to 4 chunks at a time
    for (let cStart = 0; cStart < chunks.length; cStart += 4) {
      const batch = chunks.slice(cStart, cStart + 4);
      await Promise.all(
        batch.map(async (chunk) => {
          const chunkLang = detectLyricsLangCode(chunk.texts.join(' '));
          const langToUse = chunkLang !== 'Autodetect' ? chunkLang : detectedLang;
          const joined = chunk.texts.join('\n');
          try {
            const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(joined)}&langpair=${encodeURIComponent(langToUse)}|en`;
            const resp = await fetch(mmUrl, { signal: AbortSignal.timeout(5500) });
            if (resp.ok) {
              const d: any = await resp.json();
              const translated = String(d?.responseData?.translatedText || '');
              const parts = translated.split('\n');
              if (
                translated &&
                !translated.toUpperCase().startsWith('MYMEMORY WARNING') &&
                parts.length === chunk.texts.length
              ) {
                chunk.indices.forEach((origIdx, j) => {
                  resultLines[origIdx] = parts[j].trim() || resultLines[origIdx];
                });
                return;
              }
            }
          } catch {}

          // Line-by-line fallback if batch split mismatched
          for (let j = 0; j < chunk.texts.length; j++) {
            const lineLang = detectLyricsLangCode(chunk.texts[j]);
            resultLines[chunk.indices[j]] = await translateSingle(
              chunk.texts[j],
              lineLang !== 'Autodetect' ? lineLang : langToUse
            );
          }
        })
      );
    }

    if (translateCache.size >= 200) {
      const firstKey = translateCache.keys().next().value;
      if (firstKey) translateCache.delete(firstKey);
    }
    translateCache.set(cacheKey, { lines: resultLines, timestamp: Date.now() });
    return res.json({ lines: resultLines });
  } catch (err: any) {
    console.warn('Error in /api/translate:', err?.message || err);
    return res.status(502).json({ error: 'Translation failed', lines });
  }
});

// Start Server: In development mode, mount Vite middleware; in production, serve built dist/
async function startServer() {
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    console.log('[Server] Vite middleware mounted in dev mode');
  } else {
    const distPath = path.basename(__dirname) === 'dist' ? __dirname : path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
    console.log(`[Server] Serving static production bundle from ${distPath}`);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Muzika Server v${APP_VERSION} (${APP_BUILD})] Running on http://0.0.0.0:${PORT} (ENV: ${process.env.NODE_ENV || 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('[Server Error] Failed to start:', err);
  process.exit(1);
});
