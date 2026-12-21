import { Album, Song } from '../types/music';
import {
  createLocalAlbumSvgCover,
  isAudioFileName,
  isCoverImageFileName,
  parseAudioMetadata,
  readAudioFileDuration,
} from '../utils/audioMetadataParser';

const LOCAL_DB_NAME = 'muzika_local_folders_db';
const LOCAL_DB_VERSION = 1;
const STORE_FOLDERS = 'folders';
const STORE_FILE_HANDLES = 'file_handles';
const STORE_FILE_BLOBS = 'file_blobs';
const STORE_COVERS = 'covers';

interface StoredLocalFolder {
  id: string;
  name: string;
  artistLabel: string;
  year: number | string;
  addedAt: number;
  lastScannedAt: number;
  sourceMode: 'handle' | 'stored';
  dirHandle?: any;
  coverKey?: string;
  songs: Song[];
}

interface StoredFileHandleRecord {
  songId: string;
  folderId: string;
  relativePath: string;
  fileHandle: any;
}

interface StoredFileBlobRecord {
  songId: string;
  folderId: string;
  fileName: string;
  mimeType: string;
  blob: Blob;
}

interface StoredCoverRecord {
  key: string;
  blob: Blob;
}

export interface LocalFolderScanResult {
  album: Album;
  addedCount: number;
  skippedCount?: number;
  isDuplicateUpdated?: boolean;
}

function stableHash(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

class LocalFolderService {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private coverUrlMap: Map<string, string> = new Map();
  private coverBlobMap: Map<string, Blob> = new Map();
  private songCoverKeyMap: Map<string, string> = new Map();
  private folderCoverKeyMap: Map<string, string> = new Map();
  private dirHandleMap: Map<string, any> = new Map();
  private folderSourceModeMap: Map<string, 'handle' | 'stored'> = new Map();
  private folderNameMap: Map<string, string> = new Map();

  private openDB(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }

      const req = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_FOLDERS)) {
          db.createObjectStore(STORE_FOLDERS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_FILE_HANDLES)) {
          const store = db.createObjectStore(STORE_FILE_HANDLES, { keyPath: 'songId' });
          store.createIndex('folderId', 'folderId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_FILE_BLOBS)) {
          const store = db.createObjectStore(STORE_FILE_BLOBS, { keyPath: 'songId' });
          store.createIndex('folderId', 'folderId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_COVERS)) {
          db.createObjectStore(STORE_COVERS, { keyPath: 'key' });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          this.dbPromise = null;
        };
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error);
      };
    });

    return this.dbPromise;
  }

  private cacheCoverInMemory(key: string, blob: Blob): string {
    this.coverBlobMap.set(key, blob);
    const existing = this.coverUrlMap.get(key);
    if (existing) return existing;
    const url = URL.createObjectURL(blob);
    this.coverUrlMap.set(key, url);
    return url;
  }

  private async hydrateCoverCache(): Promise<void> {
    try {
      const db = await this.openDB();
      const covers = await new Promise<StoredCoverRecord[]>((resolve) => {
        const tx = db.transaction(STORE_COVERS, 'readonly');
        const req = tx.objectStore(STORE_COVERS).getAll();
        req.onsuccess = () => resolve((req.result as StoredCoverRecord[]) || []);
        req.onerror = () => resolve([]);
      });
      for (const rec of covers) {
        if (rec?.key && rec?.blob && rec.blob.size > 100) {
          this.cacheCoverInMemory(rec.key, rec.blob);
        }
      }
    } catch {}
  }

  getCoverUrlSync(songId?: string, folderOrAlbumId?: string): string {
    if (songId) {
      const songCoverKey = this.songCoverKeyMap.get(songId);
      if (songCoverKey && this.coverUrlMap.has(songCoverKey)) {
        return this.coverUrlMap.get(songCoverKey)!;
      }
    }
    if (folderOrAlbumId) {
      const folderCoverKey = this.folderCoverKeyMap.get(folderOrAlbumId) || folderOrAlbumId;
      if (this.coverUrlMap.has(folderCoverKey)) {
        return this.coverUrlMap.get(folderCoverKey)!;
      }
    }
    return '';
  }

  async getCoverBlob(song: Song): Promise<Blob | null> {
    const key =
      (song.id && this.songCoverKeyMap.get(song.id)) ||
      (song.localFolderId && this.folderCoverKeyMap.get(song.localFolderId)) ||
      (song.albumId && this.folderCoverKeyMap.get(song.albumId));

    if (key && this.coverBlobMap.has(key)) {
      return this.coverBlobMap.get(key)!;
    }

    if (key) {
      try {
        const db = await this.openDB();
        const rec = await new Promise<StoredCoverRecord | undefined>((resolve) => {
          const tx = db.transaction(STORE_COVERS, 'readonly');
          const req = tx.objectStore(STORE_COVERS).get(key);
          req.onsuccess = () => resolve(req.result as StoredCoverRecord | undefined);
          req.onerror = () => resolve(undefined);
        });
        if (rec?.blob && rec.blob.size > 100) {
          this.cacheCoverInMemory(key, rec.blob);
          return rec.blob;
        }
      } catch {}
    }

    return null;
  }

  private toAlbum(folder: StoredLocalFolder): Album {
    const fallbackSvg = createLocalAlbumSvgCover(folder.name);
    const liveCoverUrl =
      (folder.coverKey && this.coverUrlMap.get(folder.coverKey)) || fallbackSvg;

    this.folderCoverKeyMap.set(folder.id, folder.coverKey || folder.id);
    if (folder.coverKey) {
      this.folderCoverKeyMap.set(folder.coverKey, folder.coverKey);
    }
    this.folderSourceModeMap.set(folder.id, folder.sourceMode);
    this.folderNameMap.set(folder.id, folder.name);
    if (folder.sourceMode === 'handle' && folder.dirHandle) {
      this.dirHandleMap.set(folder.id, folder.dirHandle);
    } else {
      this.dirHandleMap.delete(folder.id);
    }

    const hydratedSongs = (folder.songs || []).map((s) => {
      if (folder.coverKey) {
        this.songCoverKeyMap.set(s.id, folder.coverKey);
      }
      return {
        ...s,
        source: 'local' as const,
        album: folder.name,
        albumId: folder.id,
        localFolderId: folder.id,
        thumbnailUrl: liveCoverUrl,
      };
    });

    return {
      id: folder.id,
      title: folder.name,
      artist: folder.artistLabel || 'Local Folder',
      year: folder.year || new Date(folder.addedAt || Date.now()).getFullYear(),
      coverUrl: liveCoverUrl,
      songs: hydratedSongs,
      timestamp: folder.addedAt,
      isLocalFolder: true,
      localFolderId: folder.id,
      localSourceMode: folder.sourceMode,
    };
  }

  async getFolderAlbums(): Promise<Album[]> {
    try {
      const db = await this.openDB();
      await this.hydrateCoverCache();
      const folders = await new Promise<StoredLocalFolder[]>((resolve) => {
        const tx = db.transaction(STORE_FOLDERS, 'readonly');
        const req = tx.objectStore(STORE_FOLDERS).getAll();
        req.onsuccess = () => resolve((req.result as StoredLocalFolder[]) || []);
        req.onerror = () => resolve([]);
      });
      folders.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      return folders.map((f) => this.toAlbum(f));
    } catch {
      return [];
    }
  }

  isDirectoryPickerSupported(): boolean {
    return typeof window !== 'undefined' && typeof (window as any).showDirectoryPicker === 'function';
  }

  private async collectEntriesFromDirHandle(
    dirHandle: any,
    prefix = '',
    depth = 0
  ): Promise<{
    audioFiles: { relativePath: string; fileHandle: any }[];
    coverCandidates: { relativePath: string; fileHandle: any }[];
  }> {
    const audioFiles: { relativePath: string; fileHandle: any }[] = [];
    const coverCandidates: { relativePath: string; fileHandle: any }[] = [];
    if (depth > 8) return { audioFiles, coverCandidates };

    for await (const [name, handle] of dirHandle.entries()) {
      if (!name || name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${name}` : name;

      if (handle.kind === 'file') {
        if (isAudioFileName(name)) {
          audioFiles.push({ relativePath: rel, fileHandle: handle });
        } else if (isCoverImageFileName(name)) {
          coverCandidates.push({ relativePath: rel, fileHandle: handle });
        }
      } else if (handle.kind === 'directory') {
        const sub = await this.collectEntriesFromDirHandle(handle, rel, depth + 1);
        audioFiles.push(...sub.audioFiles);
        coverCandidates.push(...sub.coverCandidates);
      }
    }

    return { audioFiles, coverCandidates };
  }

  private sortSongsNaturally(songs: Song[]): Song[] {
    return [...songs].sort((a, b) => {
      if (a.trackNumber && b.trackNumber && a.trackNumber !== b.trackNumber) {
        return a.trackNumber - b.trackNumber;
      }
      const pathA = a.localRelativePath || a.title || '';
      const pathB = b.localRelativePath || b.title || '';
      return pathA.localeCompare(pathB, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  private async buildFolderDataFromFileEntries(
    folderId: string,
    folderName: string,
    entries: { relativePath: string; file: File; fileHandle?: any }[],
    explicitCoverFile?: File,
    onProgress?: (msg: string) => void
  ): Promise<{
    songs: Song[];
    artistLabel: string;
    year: number | string;
    coverBlob?: Blob;
  }> {
    const songs: Song[] = [];
    let embeddedCover: Blob | undefined = explicitCoverFile;
    const artistCounts = new Map<string, number>();
    let detectedYear: string | undefined;

    for (let i = 0; i < entries.length; i++) {
      const { relativePath, file } = entries[i];
      if (onProgress && i % 8 === 0) {
        onProgress(`Scanning ${folderName} (${i + 1}/${entries.length})...`);
      }

      const needArt = !embeddedCover && i < 6;
      const meta = await parseAudioMetadata(file, folderName, needArt);
      if (!embeddedCover && meta.coverBlob) {
        embeddedCover = meta.coverBlob;
      }
      if (!detectedYear && meta.year) {
        detectedYear = meta.year;
      }

      const artist = meta.artist || folderName || 'Local Audio';
      artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);

      const songId = `local-${folderId}-${stableHash(relativePath || `${file.name}-${file.size}`)}`;
      songs.push({
        id: songId,
        title: meta.title,
        artist,
        album: folderName,
        albumId: folderId,
        duration: 180,
        thumbnailUrl: '',
        source: 'local',
        year: meta.year || new Date(file.lastModified || Date.now()).getFullYear(),
        genre: 'Device Folder',
        addedAt: Date.now(),
        localFolderId: folderId,
        localRelativePath: relativePath || file.name,
        trackNumber: meta.trackNumber,
      });

      if (i % 10 === 9) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    // Read real audio durations quickly in batches of 4 (for responsive seekbar & MediaSession)
    const maxDurationRead = Math.min(entries.length, 60);
    for (let i = 0; i < maxDurationRead; i += 4) {
      const slice = entries.slice(i, Math.min(maxDurationRead, i + 4));
      const durations = await Promise.all(slice.map((item) => readAudioFileDuration(item.file)));
      durations.forEach((dur, idx) => {
        if (songs[i + idx] && dur > 1) {
          songs[i + idx].duration = dur;
        }
      });
    }

    const sortedSongs = this.sortSongsNaturally(songs);

    let dominantArtist = 'Local Folder';
    let topCount = 0;
    for (const [name, cnt] of artistCounts.entries()) {
      if (name && name !== 'Local Audio' && cnt > topCount) {
        topCount = cnt;
        dominantArtist = name;
      }
    }
    if (artistCounts.size > 4 && topCount < songs.length * 0.4) {
      dominantArtist = `Various Artists (${folderName})`;
    }

    return {
      songs: sortedSongs,
      artistLabel: dominantArtist,
      year: detectedYear || new Date().getFullYear(),
      coverBlob: embeddedCover,
    };
  }

  async addFolderViaDirectoryPicker(onProgress?: (msg: string) => void): Promise<LocalFolderScanResult | null> {
    if (!this.isDirectoryPickerSupported()) {
      throw new Error('DIRECTORY_PICKER_UNSUPPORTED');
    }

    const dirHandle = await (window as any).showDirectoryPicker({ mode: 'read' });
    const db = await this.openDB();

    // Check if user selected an already-added folder
    const existingFolders = await new Promise<StoredLocalFolder[]>((resolve) => {
      const tx = db.transaction(STORE_FOLDERS, 'readonly');
      const req = tx.objectStore(STORE_FOLDERS).getAll();
      req.onsuccess = () => resolve((req.result as StoredLocalFolder[]) || []);
      req.onerror = () => resolve([]);
    });

    let matchedExisting: StoredLocalFolder | undefined;
    for (const existing of existingFolders) {
      if (existing.sourceMode === 'handle' && existing.dirHandle?.isSameEntry) {
        try {
          if (await existing.dirHandle.isSameEntry(dirHandle)) {
            matchedExisting = existing;
            break;
          }
        } catch {}
      }
    }

    const folderId = matchedExisting?.id || `local-folder-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const folderName = matchedExisting?.name || dirHandle.name || 'Music Folder';

    onProgress?.(`Reading folder "${folderName}"...`);
    const { audioFiles, coverCandidates } = await this.collectEntriesFromDirHandle(dirHandle);
    if (audioFiles.length === 0) {
      throw new Error(`No audio files found inside "${folderName}"`);
    }

    let explicitCoverFile: File | undefined;
    if (coverCandidates.length > 0) {
      try {
        explicitCoverFile = await coverCandidates[0].fileHandle.getFile();
      } catch {}
    }

    const resolvedEntries: { relativePath: string; file: File; fileHandle: any }[] = [];
    for (let i = 0; i < audioFiles.length; i++) {
      try {
        const f = await audioFiles[i].fileHandle.getFile();
        resolvedEntries.push({
          relativePath: audioFiles[i].relativePath,
          file: f,
          fileHandle: audioFiles[i].fileHandle,
        });
      } catch {}
    }

    if (resolvedEntries.length === 0) {
      throw new Error(`Could not read audio files in "${folderName}"`);
    }

    const built = await this.buildFolderDataFromFileEntries(
      folderId,
      folderName,
      resolvedEntries,
      explicitCoverFile,
      onProgress
    );

    const coverKey = built.coverBlob ? folderId : undefined;
    if (coverKey && built.coverBlob) {
      this.cacheCoverInMemory(coverKey, built.coverBlob);
    }

    const folderRecord: StoredLocalFolder = {
      id: folderId,
      name: folderName,
      artistLabel: built.artistLabel,
      year: built.year,
      addedAt: matchedExisting?.addedAt || Date.now(),
      lastScannedAt: Date.now(),
      sourceMode: 'handle',
      dirHandle,
      coverKey,
      songs: built.songs,
    };

    // Persist folder + file handles + optional cover atomically
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_FOLDERS, STORE_FILE_HANDLES, STORE_COVERS], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);

      const handleStore = tx.objectStore(STORE_FILE_HANDLES);
      // Clear stale handles for this folder if rescanning
      const idx = handleStore.index('folderId');
      const cursorReq = idx.openCursor(IDBKeyRange.only(folderId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        } else {
          resolvedEntries.forEach((entry) => {
            const songId = `local-${folderId}-${stableHash(entry.relativePath || `${entry.file.name}-${entry.file.size}`)}`;
            handleStore.put({
              songId,
              folderId,
              relativePath: entry.relativePath,
              fileHandle: entry.fileHandle,
            } satisfies StoredFileHandleRecord);
          });
        }
      };

      tx.objectStore(STORE_FOLDERS).put(folderRecord);
      if (coverKey && built.coverBlob) {
        tx.objectStore(STORE_COVERS).put({ key: coverKey, blob: built.coverBlob } satisfies StoredCoverRecord);
      }
    });

    return {
      album: this.toAlbum(folderRecord),
      addedCount: built.songs.length,
      isDuplicateUpdated: !!matchedExisting,
    };
  }

  async importFilesAsFolder(
    fileList: FileList | File[],
    folderNameOverride?: string,
    onProgress?: (msg: string) => void
  ): Promise<LocalFolderScanResult | null> {
    const rawFiles = Array.from(fileList || []);
    if (rawFiles.length === 0) return null;

    const audioEntries: { relativePath: string; file: File }[] = [];
    let explicitCoverFile: File | undefined;
    const rootFolderCounts = new Map<string, number>();

    for (const f of rawFiles) {
      const rel = ((f as any).webkitRelativePath as string) || f.name;
      if (isAudioFileName(f.name, f.type)) {
        audioEntries.push({ relativePath: rel, file: f });
        if (rel.includes('/')) {
          const rootSeg = rel.split('/')[0].trim();
          if (rootSeg) rootFolderCounts.set(rootSeg, (rootFolderCounts.get(rootSeg) || 0) + 1);
        }
      } else if (!explicitCoverFile && isCoverImageFileName(f.name)) {
        explicitCoverFile = f;
      }
    }

    if (audioEntries.length === 0) {
      throw new Error('No supported audio files found in selection');
    }

    let derivedFolderName = folderNameOverride?.trim() || '';
    if (!derivedFolderName && rootFolderCounts.size > 0) {
      let best = '';
      let max = 0;
      for (const [k, v] of rootFolderCounts.entries()) {
        if (v > max) {
          max = v;
          best = k;
        }
      }
      derivedFolderName = best;
    }

    // If picked flat files without webkitRelativePath, peek first track's album tag
    if (!derivedFolderName) {
      const firstMeta = await parseAudioMetadata(audioEntries[0].file, '', false);
      derivedFolderName = firstMeta.album && firstMeta.album !== 'Local Folder'
        ? firstMeta.album
        : `Device Music (${new Date().toLocaleDateString()})`;
    }

    const folderId = `local-folder-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const built = await this.buildFolderDataFromFileEntries(
      folderId,
      derivedFolderName,
      audioEntries,
      explicitCoverFile,
      onProgress
    );

    const coverKey = built.coverBlob ? folderId : undefined;
    if (coverKey && built.coverBlob) {
      this.cacheCoverInMemory(coverKey, built.coverBlob);
    }

    const db = await this.openDB();

    // Persist file blobs safely one batch at a time to guard againstQuotaExceededError
    const savedSongs: Song[] = [];
    let skippedCount = 0;

    for (let i = 0; i < audioEntries.length; i++) {
      const entry = audioEntries[i];
      const song = built.songs.find(
        (s) => s.localRelativePath === entry.relativePath
      ) || built.songs[i];
      if (!song) continue;

      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_FILE_BLOBS, 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
          tx.objectStore(STORE_FILE_BLOBS).put({
            songId: song.id,
            folderId,
            fileName: entry.file.name,
            mimeType: entry.file.type || 'audio/mpeg',
            blob: entry.file,
          } satisfies StoredFileBlobRecord);
        });
        savedSongs.push(song);
      } catch {
        skippedCount++;
      }
    }

    if (savedSongs.length === 0) {
      throw new Error('Device browser storage quota reached — clear cache or pick a smaller folder');
    }

    const folderRecord: StoredLocalFolder = {
      id: folderId,
      name: derivedFolderName,
      artistLabel: built.artistLabel,
      year: built.year,
      addedAt: Date.now(),
      lastScannedAt: Date.now(),
      sourceMode: 'stored',
      coverKey,
      songs: savedSongs,
    };

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_FOLDERS, STORE_COVERS], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore(STORE_FOLDERS).put(folderRecord);
      if (coverKey && built.coverBlob) {
        tx.objectStore(STORE_COVERS).put({ key: coverKey, blob: built.coverBlob } satisfies StoredCoverRecord);
      }
    });

    return {
      album: this.toAlbum(folderRecord),
      addedCount: savedSongs.length,
      skippedCount,
    };
  }

  async rescanFolder(folderId: string, interactivePermission = true): Promise<Album | null> {
    const db = await this.openDB();
    const folder = await new Promise<StoredLocalFolder | undefined>((resolve) => {
      const tx = db.transaction(STORE_FOLDERS, 'readonly');
      const req = tx.objectStore(STORE_FOLDERS).get(folderId);
      req.onsuccess = () => resolve(req.result as StoredLocalFolder | undefined);
      req.onerror = () => resolve(undefined);
    });

    if (!folder || folder.sourceMode !== 'handle' || !folder.dirHandle) {
      return folder ? this.toAlbum(folder) : null;
    }

    const dirHandle = folder.dirHandle;
    try {
      let perm = await dirHandle.queryPermission({ mode: 'read' });
      if (perm !== 'granted') {
        if (!interactivePermission) return this.toAlbum(folder);
        perm = await dirHandle.requestPermission({ mode: 'read' });
      }
      if (perm !== 'granted') {
        throw new Error('PERMISSION_DENIED');
      }
    } catch (err: any) {
      if (err?.message === 'PERMISSION_DENIED') throw err;
      throw new Error('PERMISSION_DENIED');
    }

    const { audioFiles, coverCandidates } = await this.collectEntriesFromDirHandle(dirHandle);
    let explicitCoverFile: File | undefined;
    if (coverCandidates.length > 0) {
      try {
        explicitCoverFile = await coverCandidates[0].fileHandle.getFile();
      } catch {}
    }

    const resolvedEntries: { relativePath: string; file: File; fileHandle: any }[] = [];
    for (const item of audioFiles) {
      try {
        const f = await item.fileHandle.getFile();
        resolvedEntries.push({ relativePath: item.relativePath, file: f, fileHandle: item.fileHandle });
      } catch {}
    }

    const built = await this.buildFolderDataFromFileEntries(
      folder.id,
      folder.name,
      resolvedEntries,
      explicitCoverFile
    );

    const coverKey = built.coverBlob ? folder.id : folder.coverKey;
    if (coverKey && built.coverBlob) {
      this.cacheCoverInMemory(coverKey, built.coverBlob);
    }

    const updatedFolder: StoredLocalFolder = {
      ...folder,
      artistLabel: built.artistLabel,
      year: built.year,
      lastScannedAt: Date.now(),
      coverKey,
      songs: built.songs,
    };

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_FOLDERS, STORE_FILE_HANDLES, STORE_COVERS], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);

      const handleStore = tx.objectStore(STORE_FILE_HANDLES);
      const idx = handleStore.index('folderId');
      const cursorReq = idx.openCursor(IDBKeyRange.only(folder.id));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        } else {
          resolvedEntries.forEach((entry) => {
            const songId = `local-${folder.id}-${stableHash(entry.relativePath || `${entry.file.name}-${entry.file.size}`)}`;
            handleStore.put({
              songId,
              folderId: folder.id,
              relativePath: entry.relativePath,
              fileHandle: entry.fileHandle,
            } satisfies StoredFileHandleRecord);
          });
        }
      };

      tx.objectStore(STORE_FOLDERS).put(updatedFolder);
      if (coverKey && built.coverBlob) {
        tx.objectStore(STORE_COVERS).put({ key: coverKey, blob: built.coverBlob } satisfies StoredCoverRecord);
      }
    });

    return this.toAlbum(updatedFolder);
  }

  async renameFolder(folderId: string, newName: string): Promise<Album | null> {
    const trimmed = newName.trim();
    if (!trimmed) return null;
    const db = await this.openDB();
    const folder = await new Promise<StoredLocalFolder | undefined>((resolve) => {
      const tx = db.transaction(STORE_FOLDERS, 'readonly');
      const req = tx.objectStore(STORE_FOLDERS).get(folderId);
      req.onsuccess = () => resolve(req.result as StoredLocalFolder | undefined);
      req.onerror = () => resolve(undefined);
    });
    if (!folder) return null;

    const updated: StoredLocalFolder = {
      ...folder,
      name: trimmed,
      songs: (folder.songs || []).map((s) => ({ ...s, album: trimmed })),
    };

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_FOLDERS, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore(STORE_FOLDERS).put(updated);
    });

    return this.toAlbum(updated);
  }

  async removeFolder(folderId: string): Promise<void> {
    const db = await this.openDB();

    const oldCoverUrl = this.coverUrlMap.get(folderId);
    if (oldCoverUrl && oldCoverUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(oldCoverUrl);
      } catch {}
    }
    this.coverUrlMap.delete(folderId);
    this.coverBlobMap.delete(folderId);
    this.folderCoverKeyMap.delete(folderId);
    this.dirHandleMap.delete(folderId);
    this.folderSourceModeMap.delete(folderId);
    this.folderNameMap.delete(folderId);

    for (const [sId, cKey] of Array.from(this.songCoverKeyMap.entries())) {
      if (cKey === folderId) {
        this.songCoverKeyMap.delete(sId);
      }
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        [STORE_FOLDERS, STORE_FILE_HANDLES, STORE_FILE_BLOBS, STORE_COVERS],
        'readwrite'
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);

      tx.objectStore(STORE_FOLDERS).delete(folderId);
      tx.objectStore(STORE_COVERS).delete(folderId);

      const handleCursor = tx.objectStore(STORE_FILE_HANDLES).index('folderId').openCursor(IDBKeyRange.only(folderId));
      handleCursor.onsuccess = () => {
        const cursor = handleCursor.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };

      const blobCursor = tx.objectStore(STORE_FILE_BLOBS).index('folderId').openCursor(IDBKeyRange.only(folderId));
      blobCursor.onsuccess = () => {
        const cursor = blobCursor.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
    });
  }

  private async getHandleByRelativePath(dirHandle: any, relativePath: string): Promise<any | null> {
    const parts = relativePath.split('/').filter(Boolean);
    if (parts.length === 0) return null;
    let cur = dirHandle;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = await cur.getDirectoryHandle(parts[i]);
    }
    return cur.getFileHandle(parts[parts.length - 1]);
  }

  private async getStoredFolderRecord(folderId: string): Promise<StoredLocalFolder | undefined> {
    const db = await this.openDB();
    return new Promise<StoredLocalFolder | undefined>((resolve) => {
      const tx = db.transaction(STORE_FOLDERS, 'readonly');
      const req = tx.objectStore(STORE_FOLDERS).get(folderId);
      req.onsuccess = () => resolve(req.result as StoredLocalFolder | undefined);
      req.onerror = () => resolve(undefined);
    });
  }

  async getFolderPermissionState(
    folderId: string
  ): Promise<'granted' | 'prompt' | 'denied' | 'stored' | 'missing'> {
    if (!folderId) return 'missing';
    const cachedMode = this.folderSourceModeMap.get(folderId);
    if (cachedMode === 'stored') return 'stored';

    let dirHandle = this.dirHandleMap.get(folderId);
    if (!dirHandle) {
      try {
        const folder = await this.getStoredFolderRecord(folderId);
        if (!folder) return 'missing';
        this.folderSourceModeMap.set(folder.id, folder.sourceMode);
        this.folderNameMap.set(folder.id, folder.name);
        if (folder.sourceMode === 'stored') return 'stored';
        if (!folder.dirHandle) return 'missing';
        dirHandle = folder.dirHandle;
        this.dirHandleMap.set(folder.id, dirHandle);
      } catch {
        return 'missing';
      }
    }

    if (typeof dirHandle.queryPermission !== 'function') return 'granted';
    try {
      const state = await dirHandle.queryPermission({ mode: 'read' });
      if (state === 'granted' || state === 'denied') return state;
      return 'prompt';
    } catch {
      return 'prompt';
    }
  }

  /**
   * Must be called directly from a user tap/gesture.
   * Requests read permission ONCE on the parent folder handle so every song
   * inside the folder is unlocked for the session (never prompts per song).
   */
  async requestFolderPermission(folderId: string): Promise<boolean> {
    if (!folderId) return false;
    if (this.folderSourceModeMap.get(folderId) === 'stored') return true;

    let dirHandle = this.dirHandleMap.get(folderId);
    if (dirHandle) {
      try {
        if (typeof dirHandle.queryPermission === 'function') {
          const cur = await dirHandle.queryPermission({ mode: 'read' });
          if (cur === 'granted') return true;
        } else {
          return true;
        }
        if (typeof dirHandle.requestPermission === 'function') {
          const next = await dirHandle.requestPermission({ mode: 'read' });
          return next === 'granted';
        }
        return true;
      } catch {
        return false;
      }
    }

    // Fallback if handle wasn't preloaded yet
    try {
      const folder = await this.getStoredFolderRecord(folderId);
      if (!folder) return false;
      if (folder.sourceMode === 'stored') {
        this.folderSourceModeMap.set(folder.id, 'stored');
        return true;
      }
      if (!folder.dirHandle) return false;
      dirHandle = folder.dirHandle;
      this.dirHandleMap.set(folder.id, dirHandle);
      this.folderSourceModeMap.set(folder.id, 'handle');
      this.folderNameMap.set(folder.id, folder.name);

      if (typeof dirHandle.queryPermission === 'function') {
        const cur = await dirHandle.queryPermission({ mode: 'read' });
        if (cur === 'granted') return true;
      }
      if (typeof dirHandle.requestPermission === 'function') {
        const next = await dirHandle.requestPermission({ mode: 'read' });
        return next === 'granted';
      }
      return true;
    } catch {
      return false;
    }
  }

  async resolveLocalSongAudioUrl(
    song: Song
  ): Promise<{
    audioUrl?: string;
    coverUrl?: string;
    needsPermission?: boolean;
    folderId?: string;
    folderName?: string;
  }> {
    if (!song?.id) return {};

    try {
      const folderId = song.localFolderId || song.albumId;
      const coverUrl = this.getCoverUrlSync(song.id, folderId);

      // 1. Fast path: if folder is a linked handle AND already preloaded in memory,
      // check/use ONLY the parent dirHandle (never touch child file handle permissions).
      if (folderId && this.folderSourceModeMap.get(folderId) === 'handle') {
        const dirHandle = this.dirHandleMap.get(folderId);
        const folderName = this.folderNameMap.get(folderId) || song.album || 'Local Folder';
        if (dirHandle) {
          let perm = 'granted';
          if (typeof dirHandle.queryPermission === 'function') {
            try {
              perm = await dirHandle.queryPermission({ mode: 'read' });
            } catch {
              perm = 'prompt';
            }
          }
          if (perm !== 'granted') {
            try {
              if (typeof dirHandle.requestPermission === 'function') {
                perm = await dirHandle.requestPermission({ mode: 'read' });
              }
            } catch {
              return { needsPermission: true, folderId, folderName };
            }
          }
          if (perm !== 'granted') {
            return { needsPermission: true, folderId, folderName };
          }

          let relPath = song.localRelativePath;
          if (!relPath) {
            const db = await this.openDB();
            const handleRec = await new Promise<StoredFileHandleRecord | undefined>((resolve) => {
              const tx = db.transaction(STORE_FILE_HANDLES, 'readonly');
              const req = tx.objectStore(STORE_FILE_HANDLES).get(song.id);
              req.onsuccess = () => resolve(req.result as StoredFileHandleRecord | undefined);
              req.onerror = () => resolve(undefined);
            });
            relPath = handleRec?.relativePath;
          }

          if (relPath) {
            const fh = await this.getHandleByRelativePath(dirHandle, relPath);
            if (fh) {
              const file = await fh.getFile();
              return {
                audioUrl: URL.createObjectURL(file),
                coverUrl: coverUrl || undefined,
              };
            }
          }
          return {};
        }
      }

      const db = await this.openDB();

      // 2. Check persisted File/Blob storage (webkitdirectory / file fallback imports — zero permissions ever!)
      const blobRec = await new Promise<StoredFileBlobRecord | undefined>((resolve) => {
        const tx = db.transaction(STORE_FILE_BLOBS, 'readonly');
        const req = tx.objectStore(STORE_FILE_BLOBS).get(song.id);
        req.onsuccess = () => resolve(req.result as StoredFileBlobRecord | undefined);
        req.onerror = () => resolve(undefined);
      });

      if (blobRec?.blob && blobRec.blob.size > 0) {
        return {
          audioUrl: URL.createObjectURL(blobRec.blob),
          coverUrl: coverUrl || undefined,
        };
      }

      // 3. Cold-start fallback for linked folder: load parent dirHandle from IDB (still folder-level only!)
      let resolvedFolderId = folderId;
      let relPath = song.localRelativePath;
      if (!resolvedFolderId || !relPath) {
        const handleRec = await new Promise<StoredFileHandleRecord | undefined>((resolve) => {
          const tx = db.transaction(STORE_FILE_HANDLES, 'readonly');
          const req = tx.objectStore(STORE_FILE_HANDLES).get(song.id);
          req.onsuccess = () => resolve(req.result as StoredFileHandleRecord | undefined);
          req.onerror = () => resolve(undefined);
        });
        if (handleRec) {
          resolvedFolderId = resolvedFolderId || handleRec.folderId;
          relPath = relPath || handleRec.relativePath;
        }
      }

      if (resolvedFolderId) {
        const folder = await this.getStoredFolderRecord(resolvedFolderId);
        if (folder?.sourceMode === 'handle' && folder.dirHandle) {
          const dirHandle = folder.dirHandle;
          this.dirHandleMap.set(folder.id, dirHandle);
          this.folderSourceModeMap.set(folder.id, 'handle');
          this.folderNameMap.set(folder.id, folder.name);

          let perm = 'granted';
          if (typeof dirHandle.queryPermission === 'function') {
            try {
              perm = await dirHandle.queryPermission({ mode: 'read' });
            } catch {
              perm = 'prompt';
            }
          }
          if (perm !== 'granted') {
            try {
              if (typeof dirHandle.requestPermission === 'function') {
                perm = await dirHandle.requestPermission({ mode: 'read' });
              }
            } catch {
              return { needsPermission: true, folderId: folder.id, folderName: folder.name };
            }
          }
          if (perm !== 'granted') {
            return { needsPermission: true, folderId: folder.id, folderName: folder.name };
          }

          if (relPath) {
            const fh = await this.getHandleByRelativePath(dirHandle, relPath);
            if (fh) {
              const file = await fh.getFile();
              return {
                audioUrl: URL.createObjectURL(file),
                coverUrl: coverUrl || undefined,
              };
            }
          }
        }
      }
    } catch {
      // Fall through cleanly
    }

    return {};
  }
}

export const localFolderService = new LocalFolderService();
