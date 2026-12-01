import { LyricsData, SyncedLyricLine } from '../types/music';

// Cache to prevent duplicate network calls
const lyricsCache = new Map<string, LyricsData>();

export function parseLrcString(lrcContent: string): SyncedLyricLine[] {
  if (!lrcContent) return [];
  const lines = lrcContent.split('\n');
  const result: SyncedLyricLine[] = [];

  const timeRegex = /\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\]/g;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    timeRegex.lastIndex = 0;
    const matches: number[] = [];
    let match;

    while ((match = timeRegex.exec(trimmed)) !== null) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const milliseconds = match[3] ? parseInt(match[3].padEnd(3, '0').slice(0, 3), 10) : 0;
      const totalSeconds = minutes * 60 + seconds + milliseconds / 1000;
      matches.push(totalSeconds);
    }

    const text = trimmed.replace(timeRegex, '').trim();

    for (const time of matches) {
      result.push({ time, text });
    }
  }

  // Sort chronologically
  return result.sort((a, b) => a.time - b.time);
}

export async function fetchLyricsFromLrcLib(
  title: string,
  artist: string,
  duration?: number
): Promise<LyricsData | null> {
  const cacheKey = `${artist.toLowerCase()}_${title.toLowerCase()}`;
  if (lyricsCache.has(cacheKey)) {
    return lyricsCache.get(cacheKey)!;
  }

  try {
    const params = new URLSearchParams({
      track_name: title,
      artist_name: artist,
    });

    const response = await fetch(`https://lrclib.net/api/search?${params.toString()}`);
    if (!response.ok) {
      return null;
    }

    const data = await response.json();
    if (!Array.isArray(data) || data.length === 0) {
      return null;
    }

    // Pick closest match by duration if provided, otherwise first result
    let best = data[0];
    if (duration && duration > 0) {
      const matches = [...data].sort((a, b) => {
        const diffA = Math.abs((a.duration || 0) - duration);
        const diffB = Math.abs((b.duration || 0) - duration);
        return diffA - diffB;
      });
      best = matches[0];
    }

    const parsedSynced = best.syncedLyrics ? parseLrcString(best.syncedLyrics) : undefined;

    const lyricsData: LyricsData = {
      trackName: best.trackName || title,
      artistName: best.artistName || artist,
      albumName: best.albumName,
      duration: best.duration,
      instrumental: best.instrumental || false,
      plainLyrics: best.plainLyrics,
      syncedLyrics: parsedSynced && parsedSynced.length > 0 ? parsedSynced : undefined,
    };

    lyricsCache.set(cacheKey, lyricsData);
    return lyricsData;
  } catch (err) {
    console.warn('LRCLIB fetch error:', err);
    return null;
  }
}

const translatedLyricsCache = new Map<string, string[]>();

export async function translateLyricsLines(lines: string[], cacheKey?: string): Promise<string[]> {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const memKey = cacheKey || lines.join('\n').slice(0, 1200);
  if (translatedLyricsCache.has(memKey)) {
    return translatedLyricsCache.get(memKey)!;
  }

  const nonEmptyIndices: number[] = [];
  const nonEmptyTexts: string[] = [];
  lines.forEach((l, i) => {
    const t = String(l || '').trim();
    if (t && !/^[\s♪♫•\-.,!?'"()[\]]+$/.test(t)) {
      nonEmptyIndices.push(i);
      nonEmptyTexts.push(t.replace(/\n+/g, ' '));
    }
  });

  if (nonEmptyTexts.length === 0) {
    return lines;
  }

  // 1. Try direct browser-side Google Translate first (runs from user's own IP, single request per chunk)
  try {
    const out = [...lines];
    const groups: { indices: number[]; texts: string[] }[] = [];
    let curIdx: number[] = [];
    let curTxt: string[] = [];
    let curLen = 0;

    for (let i = 0; i < nonEmptyTexts.length; i++) {
      const txt = nonEmptyTexts[i];
      if (curLen + txt.length + 1 > 1600 && curTxt.length > 0) {
        groups.push({ indices: curIdx, texts: curTxt });
        curIdx = [];
        curTxt = [];
        curLen = 0;
      }
      curIdx.push(nonEmptyIndices[i]);
      curTxt.push(txt);
      curLen += txt.length + 1;
    }
    if (curTxt.length > 0) groups.push({ indices: curIdx, texts: curTxt });

    let allOk = true;
    for (const grp of groups) {
      const signal =
        typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
          ? AbortSignal.timeout(4500)
          : undefined;
      const resp = await fetch(
        `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(grp.texts.join('\n'))}`,
        { signal }
      );
      if (!resp.ok) {
        allOk = false;
        break;
      }
      const data: any = await resp.json();
      const combined = Array.isArray(data?.[0])
        ? data[0].map((seg: any) => seg?.[0] || '').join('')
        : '';
      const splitLines = combined.split('\n');
      if (!combined || splitLines.length !== grp.texts.length) {
        allOk = false;
        break;
      }
      grp.indices.forEach((origIdx, j) => {
        out[origIdx] = splitLines[j]?.trim() || out[origIdx];
      });
    }

    if (allOk) {
      translatedLyricsCache.set(memKey, out);
      return out;
    }
  } catch {
    // Fall back to same-origin backend translation
  }

  // 2. Fallback to same-origin backend /api/translate (script auto-detect + MyMemory / Google)
  try {
    const resp = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lines }),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (Array.isArray(data.lines) && data.lines.length === lines.length) {
        translatedLyricsCache.set(memKey, data.lines);
        return data.lines;
      }
    }
  } catch (err) {
    console.warn('Backend lyrics translate error:', err);
  }

  return lines;
}

