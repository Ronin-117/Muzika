import { Song, Artist, Album } from '../types/music';

export type SearchCacheType = 'song' | 'artist' | 'album';

interface CacheEntry<T> {
  q: string; // normalized query
  limit: number;
  ts: number;
  data: T[];
}

interface PersistedSearchStore {
  version: number;
  song: CacheEntry<Song>[];
  artist: CacheEntry<Artist>[];
  album: CacheEntry<Album>[];
}

const STORAGE_KEY = 'muzika_search_cache_v1';
const HISTORY_KEY = 'muzika_search_history_v1';
const STORE_VERSION = 1;

const MAX_ENTRIES: Record<SearchCacheType, number> = {
  song: 40,
  artist: 25,
  album: 25,
};

const FRESH_TTL_MS: Record<SearchCacheType, number> = {
  song: 15 * 60 * 1000, // 15 min fresh (zero network call)
  artist: 30 * 60 * 1000, // 30 min fresh
  album: 30 * 60 * 1000, // 30 min fresh
};

const STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours SWR / offline window
const DEFAULT_HISTORY = [
  'The Weeknd',
  'Coldplay',
  'Taylor Swift',
  'Billie Eilish',
  'Lofi Chill Beats',
];

export function normalizeQuery(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,!?;:'"]+|[\s.,!?;:'"]+$/g, '')
    .trim();
}

function slimSong(s: Song): Song {
  return {
    id: s.id,
    title: s.title,
    artist: s.artist,
    ...(s.artistId ? { artistId: s.artistId } : {}),
    ...(s.album ? { album: s.album } : {}),
    ...(s.albumId ? { albumId: s.albumId } : {}),
    duration: s.duration || 210,
    thumbnailUrl: s.thumbnailUrl,
    source: s.source,
    ...(s.youtubeId ? { youtubeId: s.youtubeId } : {}),
    ...(s.streamUrl ? { streamUrl: s.streamUrl } : {}),
    ...(s.year ? { year: s.year } : {}),
    ...(s.genre ? { genre: s.genre } : {}),
    playCount: s.playCount || 0,
  };
}

function slimArtist(a: Artist): Artist {
  return {
    id: a.id,
    name: a.name,
    thumbnailUrl: a.thumbnailUrl,
    ...(a.bannerUrl ? { bannerUrl: a.bannerUrl } : {}),
    ...(a.subscribers ? { subscribers: a.subscribers } : {}),
    topSongs: [],
  };
}

function slimAlbum(alb: Album): Album {
  return {
    id: alb.id,
    title: alb.title,
    artist: alb.artist,
    year: alb.year ?? '',
    coverUrl: alb.coverUrl,
    songs: [],
  };
}

class SearchCacheService {
  private memory: Record<SearchCacheType, Map<string, CacheEntry<any>>> = {
    song: new Map(),
    artist: new Map(),
    album: new Map(),
  };
  private hydrated = false;
  private persistTimer: number | null = null;

  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    if (typeof window === 'undefined' || !window.localStorage) return;

    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as PersistedSearchStore;
      if (!parsed || parsed.version !== STORE_VERSION) return;

      const now = Date.now();
      (['song', 'artist', 'album'] as SearchCacheType[]).forEach((type) => {
        const list = Array.isArray(parsed[type]) ? parsed[type] : [];
        const map = this.memory[type];
        for (const entry of list) {
          if (!entry?.q || !Array.isArray(entry.data) || entry.data.length === 0) continue;
          // Drop entries older than 7 days on startup to stay fresh & compact
          if (now - (entry.ts || 0) > 7 * 24 * 60 * 60 * 1000) continue;
          map.set(entry.q, entry);
        }
      });
    } catch {
      // Corrupt cache — start clean without breaking app
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {}
    }
  }

  private schedulePersist(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (this.persistTimer !== null) return;
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, 350);
  }

  private persistNow(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const serialize = (scale = 1): string => {
      const take = <T,>(type: SearchCacheType): CacheEntry<T>[] => {
        const arr = Array.from(this.memory[type].values());
        const cap = Math.max(5, Math.floor(MAX_ENTRIES[type] * scale));
        return arr.slice(-cap);
      };
      const payload: PersistedSearchStore = {
        version: STORE_VERSION,
        song: take<Song>('song'),
        artist: take<Artist>('artist'),
        album: take<Album>('album'),
      };
      return JSON.stringify(payload);
    };

    try {
      window.localStorage.setItem(STORAGE_KEY, serialize(1));
    } catch {
      // Quota safety: retry with half cache, then quarter cache, so app storage is never broken
      try {
        window.localStorage.setItem(STORAGE_KEY, serialize(0.5));
      } catch {
        try {
          window.localStorage.setItem(STORAGE_KEY, serialize(0.25));
        } catch {
          try {
            window.localStorage.removeItem(STORAGE_KEY);
          } catch {}
        }
      }
    }
  }

  get<T>(
    type: SearchCacheType,
    rawQuery: string,
    limit: number,
    allowExpired = false
  ): { data: T[]; status: 'fresh' | 'stale' } | null {
    this.ensureHydrated();
    const q = normalizeQuery(rawQuery);
    if (!q) return null;

    const map = this.memory[type];
    const entry = map.get(q);
    if (!entry || !Array.isArray(entry.data) || entry.data.length === 0) return null;

    // Only reuse if cached limit satisfies caller, or cached array already has enough items
    if (entry.limit < limit && entry.data.length < limit) {
      return null;
    }

    // LRU promotion
    map.delete(q);
    map.set(q, entry);

    const age = Date.now() - entry.ts;
    const sliced = entry.data.slice(0, limit) as T[];
    if (age < FRESH_TTL_MS[type]) {
      return { data: sliced, status: 'fresh' };
    }
    if (age < STALE_TTL_MS || allowExpired) {
      return { data: sliced, status: 'stale' };
    }
    return null;
  }

  set<T>(type: SearchCacheType, rawQuery: string, limit: number, data: T[]): void {
    this.ensureHydrated();
    const q = normalizeQuery(rawQuery);
    if (!q || !Array.isArray(data) || data.length === 0) return;

    const map = this.memory[type];
    const slimmed =
      type === 'song'
        ? (data as Song[]).map(slimSong)
        : type === 'artist'
        ? (data as Artist[]).map(slimArtist)
        : (data as Album[]).map(slimAlbum);

    const existing = map.get(q);
    // Do not downgrade a rich 30-item cache entry with a smaller 12-item slice if existing is fresh
    if (
      existing &&
      existing.limit > limit &&
      Date.now() - existing.ts < FRESH_TTL_MS[type] &&
      existing.data.length >= slimmed.length
    ) {
      return;
    }

    map.delete(q);
    map.set(q, {
      q,
      limit: Math.max(limit, slimmed.length),
      ts: Date.now(),
      data: slimmed,
    });

    while (map.size > MAX_ENTRIES[type]) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }

    this.schedulePersist();
  }

  /**
   * Instant synchronous prefix/token preview built from previously cached searches.
   * Gives immediate results while a new uncached query is being fetched.
   */
  peekMatchingItems(
    rawQuery: string,
    songLimit = 20,
    artistLimit = 8,
    albumLimit = 8
  ): { songs: Song[]; artists: Artist[]; albums: Album[] } {
    this.ensureHydrated();
    const q = normalizeQuery(rawQuery);
    if (q.length < 2) return { songs: [], artists: [], albums: [] };

    const tokens = q.split(' ').filter((t) => t.length > 0);
    const matchesAll = (text: string) => {
      const lower = text.toLowerCase();
      return tokens.every((tok) => lower.includes(tok));
    };

    const songMap = new Map<string, Song>();
    const artistMap = new Map<string, Artist>();
    const albumMap = new Map<string, Album>();

    // Iterate newest entries first for best relevance
    const songEntries = Array.from(this.memory.song.values()).reverse();
    for (const entry of songEntries) {
      const queryRelated = entry.q.includes(q) || q.includes(entry.q);
      for (const s of entry.data as Song[]) {
        if (songMap.size >= songLimit) break;
        if (songMap.has(s.id)) continue;
        if (queryRelated || matchesAll(`${s.title || ''} ${s.artist || ''} ${s.album || ''}`)) {
          songMap.set(s.id, s);
        }
      }
      if (songMap.size >= songLimit) break;
    }

    const artistEntries = Array.from(this.memory.artist.values()).reverse();
    for (const entry of artistEntries) {
      for (const a of entry.data as Artist[]) {
        if (artistMap.size >= artistLimit) break;
        if (artistMap.has(a.id)) continue;
        if (matchesAll(a.name || '')) {
          artistMap.set(a.id, a);
        }
      }
      if (artistMap.size >= artistLimit) break;
    }

    const albumEntries = Array.from(this.memory.album.values()).reverse();
    for (const entry of albumEntries) {
      for (const alb of entry.data as Album[]) {
        if (albumMap.size >= albumLimit) break;
        if (albumMap.has(alb.id)) continue;
        if (matchesAll(`${alb.title || ''} ${alb.artist || ''}`)) {
          albumMap.set(alb.id, alb);
        }
      }
      if (albumMap.size >= albumLimit) break;
    }

    return {
      songs: Array.from(songMap.values()),
      artists: Array.from(artistMap.values()),
      albums: Array.from(albumMap.values()),
    };
  }

  getSearchHistory(): string[] {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_HISTORY;
    try {
      const raw = window.localStorage.getItem(HISTORY_KEY);
      if (!raw) return DEFAULT_HISTORY;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((x) => typeof x === 'string' && x.trim()).slice(0, 10);
      }
    } catch {}
    return DEFAULT_HISTORY;
  }

  saveSearchHistory(items: string[]): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const cleaned = Array.from(new Set(items.map((x) => x.trim()).filter(Boolean))).slice(0, 10);
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(cleaned));
    } catch {}
  }
}

export const searchCacheService = new SearchCacheService();
