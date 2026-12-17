export interface ParsedAudioMeta {
  title: string;
  artist: string;
  album?: string;
  year?: string;
  trackNumber?: number;
  coverBlob?: Blob;
}

const AUDIO_EXT_RE = /\.(mp3|m4a|aac|flac|wav|ogg|opus|wma|alac|webm|3gp)$/i;
const IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp)$/i;

export function isAudioFileName(name: string, mimeType?: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith('audio/')) return true;
  return AUDIO_EXT_RE.test(name || '');
}

export function isCoverImageFileName(name: string): boolean {
  if (!IMAGE_EXT_RE.test(name || '')) return false;
  const base = (name || '').replace(/\.[^/.]+$/, '').toLowerCase();
  return /^(cover|folder|album|front|artwork|albumartsmall|albumart)/.test(base);
}

export function parseFileNameFallback(fileName: string, folderName?: string): ParsedAudioMeta {
  const base = (fileName || 'Unknown Track').replace(/\.[^/.]+$/, '').trim();

  // Extract optional leading track number: "01 - Title", "01. Title", "01 Title"
  let trackNumber: number | undefined;
  let cleaned = base;
  const trkMatch = cleaned.match(/^(\d{1,3})\s*(?:[.\-_]+|\s+)\s*(.+)$/);
  if (trkMatch) {
    const num = parseInt(trkMatch[1], 10);
    if (!Number.isNaN(num) && num > 0 && num < 500 && trkMatch[2].trim().length > 1) {
      trackNumber = num;
      cleaned = trkMatch[2].trim();
    }
  }

  const dashParts = cleaned.split(/\s+[-–—]\s+/);
  if (dashParts.length >= 2) {
    const first = dashParts[0].trim();
    const rest = dashParts.slice(1).join(' - ').trim();
    if (first && rest) {
      return {
        artist: first,
        title: rest,
        album: folderName || 'Local Folder',
        trackNumber,
      };
    }
  }

  return {
    artist: folderName || 'Local Audio',
    title: cleaned || base || 'Unknown Track',
    album: folderName || 'Local Folder',
    trackNumber,
  };
}

function decodeTextFrame(bytes: Uint8Array): string {
  if (!bytes || bytes.length === 0) return '';
  const encoding = bytes[0];
  const payload = bytes.slice(1);

  try {
    if (encoding === 0) {
      // ISO-8859-1 / Latin1
      let str = new TextDecoder('latin1').decode(payload);
      return str.replace(/\0+$/, '').trim();
    }
    if (encoding === 1) {
      // UTF-16 with BOM
      if (payload.length >= 2 && payload[0] === 0xfe && payload[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(payload.slice(2)).replace(/\0+$/, '').trim();
      }
      return new TextDecoder('utf-16le').decode(payload).replace(/\0+$/, '').trim();
    }
    if (encoding === 2) {
      // UTF-16BE without BOM
      return new TextDecoder('utf-16be').decode(payload).replace(/\0+$/, '').trim();
    }
    // UTF-8 (encoding === 3)
    return new TextDecoder('utf-8').decode(payload).replace(/\0+$/, '').trim();
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(payload).replace(/\0+$/, '').trim();
  }
}

function parseApicFrame(bytes: Uint8Array): Blob | undefined {
  if (!bytes || bytes.length < 6) return undefined;
  const encoding = bytes[0];
  let idx = 1;

  // Null-terminated MIME string
  let mimeEnd = idx;
  while (mimeEnd < bytes.length && bytes[mimeEnd] !== 0) mimeEnd++;
  let mime = new TextDecoder('latin1').decode(bytes.slice(idx, mimeEnd)).trim().toLowerCase();
  if (!mime || mime === 'jpg') mime = 'image/jpeg';
  else if (mime === 'png') mime = 'image/png';
  else if (!mime.startsWith('image/')) mime = 'image/jpeg';

  idx = mimeEnd + 1;
  if (idx >= bytes.length) return undefined;

  // Skip picture type byte
  idx += 1;
  if (idx >= bytes.length) return undefined;

  // Skip null-terminated description (1 byte null for encoding 0/3, 2-byte double-null for UTF-16)
  if (encoding === 1 || encoding === 2) {
    while (idx + 1 < bytes.length && !(bytes[idx] === 0 && bytes[idx + 1] === 0)) {
      idx += 2;
    }
    idx += 2;
  } else {
    while (idx < bytes.length && bytes[idx] !== 0) idx++;
    idx += 1;
  }

  if (idx >= bytes.length) return undefined;
  const imgSlice = bytes.slice(idx);
  if (imgSlice.byteLength < 128) return undefined;
  return new Blob([imgSlice], { type: mime });
}

export async function parseAudioMetadata(
  file: File,
  folderName?: string,
  includeArtwork = true
): Promise<ParsedAudioMeta> {
  const fallback = parseFileNameFallback(file.name, folderName);

  try {
    // Check ID3v2 header in first 10 bytes
    const headerBuf = await file.slice(0, 10).arrayBuffer();
    if (headerBuf.byteLength < 10) return fallback;
    const hdr = new Uint8Array(headerBuf);

    // "ID3" signature
    if (hdr[0] === 0x49 && hdr[1] === 0x44 && hdr[2] === 0x33) {
      const majorVer = hdr[3]; // 2, 3, or 4
      const flags = hdr[5];
      const tagSize =
        ((hdr[6] & 0x7f) << 21) |
        ((hdr[7] & 0x7f) << 14) |
        ((hdr[8] & 0x7f) << 7) |
        (hdr[9] & 0x7f);

      if (tagSize > 0) {
        const readLen = Math.min(tagSize + 10, 2 * 1024 * 1024); // cap read at 2MB for embedded covers
        const tagBuf = await file.slice(0, readLen).arrayBuffer();
        const view = new DataView(tagBuf);
        const bytes = new Uint8Array(tagBuf);

        let offset = 10;
        // Skip ID3v2.3/v2.4 extended header if present (bit 6)
        if (majorVer >= 3 && (flags & 0x40) !== 0 && offset + 4 <= bytes.length) {
          const extSize =
            majorVer === 4
              ? ((bytes[offset] & 0x7f) << 21) |
                ((bytes[offset + 1] & 0x7f) << 14) |
                ((bytes[offset + 2] & 0x7f) << 7) |
                (bytes[offset + 3] & 0x7f)
              : view.getUint32(offset);
          offset += majorVer === 4 ? extSize : extSize + 4;
        }

        const out: ParsedAudioMeta = { ...fallback };
        const endOffset = Math.min(bytes.length, tagSize + 10);

        if (majorVer >= 3) {
          while (offset + 10 <= endOffset) {
            const frameId = String.fromCharCode(
              bytes[offset],
              bytes[offset + 1],
              bytes[offset + 2],
              bytes[offset + 3]
            );
            if (!/^[A-Z0-9]{4}$/.test(frameId)) break;

            const frameSize =
              majorVer === 4
                ? ((bytes[offset + 4] & 0x7f) << 21) |
                  ((bytes[offset + 5] & 0x7f) << 14) |
                  ((bytes[offset + 6] & 0x7f) << 7) |
                  (bytes[offset + 7] & 0x7f)
                : view.getUint32(offset + 4);

            offset += 10;
            if (frameSize <= 0 || offset + frameSize > bytes.length) break;

            const frameBytes = bytes.slice(offset, offset + frameSize);
            if (frameId === 'TIT2') {
              const v = decodeTextFrame(frameBytes);
              if (v) out.title = v;
            } else if (frameId === 'TPE1') {
              const v = decodeTextFrame(frameBytes);
              if (v) out.artist = v;
            } else if (frameId === 'TALB') {
              const v = decodeTextFrame(frameBytes);
              if (v) out.album = v;
            } else if (frameId === 'TYER' || frameId === 'TDRC') {
              const v = decodeTextFrame(frameBytes).slice(0, 4);
              if (/^\d{4}$/.test(v)) out.year = v;
            } else if (frameId === 'TRCK') {
              const v = decodeTextFrame(frameBytes).split('/')[0];
              const n = parseInt(v, 10);
              if (!Number.isNaN(n) && n > 0) out.trackNumber = n;
            } else if (frameId === 'APIC' && includeArtwork && !out.coverBlob) {
              out.coverBlob = parseApicFrame(frameBytes);
            }

            offset += frameSize;
          }
        }
        return out;
      }
    }
  } catch {
    // fallback cleanly
  }

  return fallback;
}

export async function readAudioFileDuration(file: File): Promise<number> {
  if (typeof document === 'undefined') return 180;
  return new Promise((resolve) => {
    let settled = false;
    const url = URL.createObjectURL(file);
    const audio = document.createElement('audio');
    audio.preload = 'metadata';

    const cleanup = (dur: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      try {
        audio.removeAttribute('src');
        audio.load();
      } catch {}
      try {
        URL.revokeObjectURL(url);
      } catch {}
      resolve(dur > 1 && Number.isFinite(dur) ? Math.round(dur) : 180);
    };

    const timer = window.setTimeout(() => cleanup(180), 1600);
    audio.onloadedmetadata = () => cleanup(audio.duration);
    audio.onerror = () => cleanup(180);
    audio.src = url;
  });
}

const PALETTES: [string, string][] = [
  ['#DE6433', '#7c2d12'],
  ['#0891b2', '#164e63'],
  ['#7c3aed', '#3b0764'],
  ['#059669', '#064e3b'],
  ['#db2777', '#500724'],
  ['#d97706', '#451a03'],
];

export function createLocalAlbumSvgCover(folderName: string): string {
  const clean = (folderName || 'Local Music').trim();
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) | 0;
  }
  const [c1, c2] = PALETTES[Math.abs(hash) % PALETTES.length];
  const initial = clean.slice(0, 2).toUpperCase().replace(/[<>&"']/g, '');
  const escapedLabel = clean.slice(0, 22).replace(/[<>&"']/g, '');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400">
    <defs>
      <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${c1}" />
        <stop offset="100%" stop-color="${c2}" />
      </linearGradient>
    </defs>
    <rect width="400" height="400" rx="48" fill="url(#g)" />
    <circle cx="200" cy="175" r="78" fill="rgba(255,255,255,0.14)" />
    <text x="200" y="198" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="68" font-weight="900" fill="rgba(255,255,255,0.92)">${initial || '♪'}</text>
    <text x="200" y="330" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="24" font-weight="700" fill="rgba(255,255,255,0.82)">${escapedLabel}</text>
  </svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
