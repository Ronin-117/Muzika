import React, { useState, useRef, useMemo } from 'react';
import { useMusic, useBackHandler } from '../../context/MusicContext';
import {
  FolderHeart,
  ListPlus,
  History,
  HardDrive,
  Ban,
  Play,
  Trash2,
  Plus,
  Upload,
  CheckCircle2,
  DownloadCloud,
  Database,
  Users,
  Disc,
  Bookmark,
  Check,
  UserPlus,
  UserCheck,
  FileDown,
  FolderPlus,
  RefreshCw,
  FolderOpen,
  Loader2,
  AlertCircle,
} from 'lucide-react';
import { Song, Artist, Album } from '../../types/music';
import { localFolderService } from '../../services/localFolderService';
import { SwipeableSongRow } from '../common/SwipeableSongRow';
import { PlayingBars, isSameSong } from '../common/PlayingBars';

export const LibraryScreen: React.FC = () => {
  const {
    currentSong,
    isPlaying,
    likedSongs,
    playlists,
    history,
    blacklist,
    removeFromBlacklist,
    clearHistory,
    createPlaylist,
    deletePlaylist,
    setSelectedPlaylist,
    setSelectedArtistId,
    setSelectedArtist,
    setSelectedAlbum,
    playSong,
    addLocalSongs,
    themeColors,
    hapticFeedback,
    cachedTracks,
    removeCachedSong,
    clearOfflineCache,
    storageEstimate,
    setIsRiplayImportOpen,
    importedArtists,
    importedAlbums,
    savedArtists,
    toggleFollowArtist,
    isArtistFollowed,
    savedAlbums,
    toggleSaveAlbum,
    isAlbumSaved,
    addPlaylistToQueue,
    getSongCoverUrl,
    localFoldersEnabled,
    setLocalFoldersEnabled,
    localFolderAlbums,
    isScanningLocalFolders,
    localFolderScanMessage,
    addLocalFolderViaPicker,
    importLocalFilesAsFolder,
    rescanLocalFolder,
    removeLocalFolder,
  } = useMusic();

  const [activeSubTab, setActiveSubTab] = useState<
    'playlists' | 'cached' | 'artists' | 'albums' | 'history' | 'local' | 'blacklist'
  >('playlists');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [showFallbackImportBanner, setShowFallbackImportBanner] = useState(false);
  const [confirmRemoveFolderId, setConfirmRemoveFolderId] = useState<string | null>(null);

  useBackHandler(showCreateModal, () => setShowCreateModal(false));

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const multiFilesAsAlbumInputRef = useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, [activeSubTab, localFoldersEnabled]);

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    createPlaylist(newTitle.trim(), newDesc.trim());
    setNewTitle('');
    setNewDesc('');
    setShowCreateModal(false);
  };

  // Combine Saved + Imported Artists (prefer non-empty tracklists when both exist)
  const allArtists = useMemo(() => {
    const map = new Map<string, Artist>();
    const absorb = (a: Artist) => {
      const prev = map.get(a.id);
      if (!prev) {
        map.set(a.id, a);
        return;
      }
      map.set(a.id, {
        ...prev,
        ...a,
        topSongs: a.topSongs && a.topSongs.length > 0 ? a.topSongs : prev.topSongs,
      });
    };
    savedArtists.forEach(absorb);
    importedArtists.forEach(absorb);
    return Array.from(map.values());
  }, [savedArtists, importedArtists]);

  // Combine Saved + Imported Albums (prefer non-empty tracklists when both exist)
  const allAlbums = useMemo(() => {
    const map = new Map<string, Album>();
    const absorb = (a: Album) => {
      const prev = map.get(a.id);
      if (!prev) {
        map.set(a.id, a);
        return;
      }
      map.set(a.id, {
        ...prev,
        ...a,
        songs: a.songs && a.songs.length > 0 ? a.songs : prev.songs,
      });
    };
    savedAlbums.forEach(absorb);
    importedAlbums.forEach(absorb);
    return Array.from(map.values());
  }, [savedAlbums, importedAlbums]);

  // Handle local MP3 file import from Android device storage
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const importedSongs: Song[] = [];

    Array.from(files).forEach((file, index) => {
      const url = URL.createObjectURL(file);
      const cleanName = file.name.replace(/\.[^/.]+$/, '');
      const parts = cleanName.split(' - ');
      const artist = parts.length > 1 ? parts[0].trim() : 'Local Audio';
      const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : cleanName;

      importedSongs.push({
        id: `local-${Date.now()}-${index}`,
        title,
        artist,
        duration: 180,
        thumbnailUrl: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=600&auto=format&fit=crop&q=80',
        source: 'local',
        streamUrl: url,
        year: new Date().getFullYear(),
        genre: 'Device Audio',
      });
    });

    addLocalSongs(importedSongs);
    if (importedSongs.length > 0) {
      playSong(importedSongs[0], importedSongs);
    }
    e.target.value = '';
  };

  const handleFolderFallbackChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      setShowFallbackImportBanner(false);
      await importLocalFilesAsFolder(files);
    }
    e.target.value = '';
  };

  const handleAddFolderAction = async () => {
    hapticFeedback();
    setShowFallbackImportBanner(false);
    if (localFolderService.isDirectoryPickerSupported()) {
      const outcome = await addLocalFolderViaPicker();
      if (outcome === 'unsupported' || outcome === 'restricted') {
        setShowFallbackImportBanner(true);
      }
    } else {
      folderInputRef.current?.click();
    }
  };

  const handleToggleLocalFolders = async () => {
    const next = !localFoldersEnabled;
    setLocalFoldersEnabled(next);
    setConfirmRemoveFolderId(null);
    if (next && localFolderAlbums.length === 0) {
      if (localFolderService.isDirectoryPickerSupported()) {
        const outcome = await addLocalFolderViaPicker();
        if (outcome === 'unsupported' || outcome === 'restricted') {
          setShowFallbackImportBanner(true);
        }
      } else {
        setTimeout(() => {
          folderInputRef.current?.click();
        }, 0);
      }
    }
  };

  const handleExportSingleTrack = (record: any) => {
    hapticFeedback();
    if (!record.audioBlob || record.audioBlob.size < 1000) {
      alert('Audio file is still buffering or not yet saved. Play the song while online to cache its full audio.');
      return;
    }
    const url = URL.createObjectURL(record.audioBlob);
    const a = document.createElement('a');
    a.href = url;
    const cleanName = `${record.song.artist} - ${record.song.title}`.replace(/[/\\?%*:|"<>]/g, '_');
    a.download = `${cleanName}.mp3`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="pb-36 pt-2 px-4 max-w-md mx-auto space-y-5">
      {/* Sub-tab navigation */}
      <div className="flex gap-2 overflow-x-auto pb-1 no-scrollbar">
        {[
          { id: 'playlists', label: 'Playlists', icon: ListPlus },
          { id: 'cached', label: `Cached (${cachedTracks.length})`, icon: DownloadCloud },
          { id: 'artists', label: `Artists (${allArtists.length})`, icon: Users },
          { id: 'albums', label: `Albums (${allAlbums.length})`, icon: Disc },
          { id: 'history', label: 'History', icon: History },
          {
            id: 'local',
            label:
              localFoldersEnabled && localFolderAlbums.length > 0
                ? `Local Files (${localFolderAlbums.length})`
                : 'Local Files',
            icon: HardDrive,
          },
          { id: 'blacklist', label: 'Blacklist', icon: Ban },
        ].map(({ id, label, icon: Icon }) => {
          const isActive = activeSubTab === id;
          return (
            <button
              key={id}
              onClick={() => {
                hapticFeedback();
                setActiveSubTab(id as any);
              }}
              className={`flex items-center gap-1.5 px-3.5 py-2 rounded-2xl text-xs font-semibold whitespace-nowrap transition ${
                isActive ? 'text-white shadow-md' : 'bg-white/5 text-white/60 hover:bg-white/10'
              }`}
              style={{ backgroundColor: isActive ? themeColors.accent : undefined }}
            >
              <Icon className="w-3.5 h-3.5" />
              {label}
            </button>
          );
        })}
      </div>

      {/* 1. PLAYLISTS SUBTAB */}
      {activeSubTab === 'playlists' && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold">Your Playlists</h2>
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  hapticFeedback();
                  setIsRiplayImportOpen(true);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-white/10 hover:bg-white/15 text-white transition active:scale-95 border border-white/5"
              >
                <Database className="w-3.5 h-3.5 text-emerald-400" />
                <span>Import .db</span>
              </button>

              <button
                onClick={() => {
                  hapticFeedback();
                  setShowCreateModal(true);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold text-white shadow-md transition active:scale-95"
                style={{ backgroundColor: themeColors.accent }}
              >
                <Plus className="w-4 h-4" /> New
              </button>
            </div>
          </div>

          <div className="space-y-2.5">
            {/* Pinned Liked Songs Card */}
            <div
              onClick={() => {
                hapticFeedback();
                setSelectedPlaylist({
                  id: 'pl-liked-songs',
                  title: 'Liked Songs',
                  description: 'Your favorite tracks',
                  coverUrl: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=600&auto=format&fit=crop&q=80',
                  color: themeColors.accent,
                  songs: likedSongs,
                  createdAt: Date.now(),
                });
              }}
              className="flex items-center justify-between p-3.5 rounded-2xl bg-gradient-to-r from-rose-500/20 via-rose-500/10 to-transparent border border-rose-500/30 hover:bg-rose-500/25 transition cursor-pointer group shadow-md"
            >
              <div className="flex items-center gap-3.5 min-w-0 flex-1">
                <div
                  className="w-12 h-12 rounded-xl flex items-center justify-center text-white shrink-0 shadow-lg"
                  style={{ backgroundColor: themeColors.accent }}
                >
                  <FolderHeart className="w-6 h-6 fill-white" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-sm font-extrabold text-white">❤️ Liked Songs</span>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-rose-300 bg-rose-500/20 px-2 py-0.5 rounded-full">
                      Pinned
                    </span>
                  </div>
                  <div className="text-xs opacity-60 truncate mt-0.5">
                    {likedSongs.length} favorite tracks
                  </div>
                </div>
              </div>
              <Play className="w-5 h-5 opacity-60 group-hover:opacity-100 group-hover:scale-110 transition text-white shrink-0" />
            </div>

            {/* Custom & SQLite Imported Playlists */}
            {playlists.map((pl) => (
              <div
                key={pl.id}
                onClick={() => {
                  hapticFeedback();
                  setSelectedPlaylist(pl);
                }}
                className="flex items-center justify-between p-3 rounded-2xl bg-white/5 hover:bg-white/10 transition border border-white/5 cursor-pointer group"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div className="w-12 h-12 rounded-xl overflow-hidden shrink-0 shadow-md">
                    <img src={pl.coverUrl} alt={pl.title} className="w-full h-full object-cover" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-bold truncate">{pl.title}</div>
                    <div className="text-xs opacity-50 truncate mt-0.5">
                      {pl.songs.length} tracks • {pl.description || 'Playlist'}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                  <button
                    onClick={() => {
                      hapticFeedback();
                      addPlaylistToQueue(pl, 'append');
                    }}
                    className="p-2 opacity-50 hover:opacity-100 hover:text-emerald-400 hover:bg-white/10 transition rounded-xl"
                    title="Add playlist to queue"
                  >
                    <ListPlus className="w-4 h-4 text-emerald-400" />
                  </button>

                  <button
                    onClick={() => {
                      if (confirm(`Delete playlist "${pl.title}"?`)) {
                        deletePlaylist(pl.id);
                      }
                    }}
                    className="p-2 opacity-30 hover:opacity-100 hover:text-red-400 transition"
                    title="Delete playlist"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 2. CACHED OFFLINE SONGS SUBTAB */}
      {activeSubTab === 'cached' && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-bold flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                Offline Available Songs ({cachedTracks.length})
              </h2>
              <p className="text-xs opacity-50 mt-0.5">
                Saved on this device (IndexedDB) • {(storageEstimate.totalBytes / (1024 * 1024)).toFixed(1)} MB used
              </p>
            </div>
            {cachedTracks.length > 0 && (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => playSong(cachedTracks[0].song, cachedTracks.map((c) => c.song))}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-bold text-white shadow-md transition active:scale-95"
                  style={{ backgroundColor: themeColors.accent }}
                >
                  <Play className="w-3.5 h-3.5 fill-white" /> Play Offline
                </button>
              </div>
            )}
          </div>

          {cachedTracks.length === 0 ? (
            <div className="p-8 text-center text-xs opacity-50 bg-white/5 rounded-2xl space-y-2">
              <DownloadCloud className="w-10 h-10 mx-auto opacity-30 text-emerald-400" />
              <div className="font-bold text-white">No cached tracks yet</div>
              <p>Songs you listen to are automatically saved here for offline playback. You can also tap the download icon on any song to save it instantly.</p>
            </div>
          ) : (
            <div className="space-y-2">
              {cachedTracks.map((record) => {
                const song = record.song;
                const sizeMb = (record.sizeBytes / (1024 * 1024)).toFixed(1);
                const hasValidAudio = !!(record.audioBlob && record.audioBlob.size > 1000);
                const isCurrent = isSameSong(currentSong, song);
                return (
                  <SwipeableSongRow key={song.id} song={song}>
                    <div
                      onClick={() => playSong(song, cachedTracks.map((c) => c.song))}
                      className={`flex items-center justify-between p-2.5 rounded-2xl transition border cursor-pointer group ${
                        isCurrent
                          ? 'bg-white/10 border-white/15'
                          : 'bg-white/5 hover:bg-white/10 border-emerald-500/10'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="relative w-11 h-11 rounded-xl overflow-hidden shrink-0 shadow-md">
                          <img src={getSongCoverUrl(song)} alt={song.title} className="w-full h-full object-cover" />
                          <div
                            className={`absolute inset-0 flex items-center justify-center transition ${
                              isCurrent ? 'bg-black/55 opacity-100' : 'bg-black/40 opacity-0 group-hover:opacity-100'
                            }`}
                          >
                            {isCurrent ? (
                              <PlayingBars accentColor={themeColors.accent} isPlaying={isPlaying} size="md" />
                            ) : (
                              <Play className="w-4 h-4 fill-white text-white" />
                            )}
                          </div>
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <div
                              className={`text-sm truncate leading-tight ${
                                isCurrent ? 'font-bold' : 'font-semibold'
                              }`}
                              style={{ color: isCurrent ? themeColors.accent : undefined }}
                            >
                              {song.title}
                            </div>
                            {hasValidAudio ? (
                              <span className="shrink-0 flex items-center gap-0.5 text-[9px] font-bold text-emerald-400 bg-emerald-500/10 px-1.5 py-0.5 rounded">
                                <CheckCircle2 className="w-2.5 h-2.5" /> Offline
                              </span>
                            ) : (
                              <span className="shrink-0 flex items-center gap-0.5 text-[9px] font-bold text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded">
                                Syncing Audio...
                              </span>
                            )}
                          </div>
                          <div className="text-xs opacity-60 truncate mt-0.5">
                            {song.artist} • {sizeMb} MB
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                        <button
                          onClick={() => handleExportSingleTrack(record)}
                          className="p-2 opacity-50 hover:opacity-100 hover:text-emerald-400 transition"
                          title="Download MP3 file to device / SD card"
                        >
                          <FileDown className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => removeCachedSong(song.id)}
                          className="p-2 opacity-40 hover:opacity-100 hover:text-red-400 transition"
                          title="Delete from offline storage"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </SwipeableSongRow>
                );
              })}
            </div>
          )}

          {cachedTracks.length > 0 && (
            <div className="pt-2 flex justify-end">
              <button
                onClick={() => {
                  if (confirm('Clear all cached songs from device storage?')) {
                    clearOfflineCache();
                  }
                }}
                className="text-xs text-red-400 hover:text-red-300 font-semibold flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" /> Clear All Cached Music
              </button>
            </div>
          )}
        </section>
      )}

      {/* 3. ARTISTS SUBTAB */}
      {activeSubTab === 'artists' && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold flex items-center gap-2">
              <Users className="w-4 h-4 text-purple-400" />
              <span>Artists ({allArtists.length})</span>
            </h2>
            {savedArtists.length > 0 && (
              <span className="text-xs text-purple-300 font-semibold bg-purple-500/10 px-2.5 py-0.5 rounded-full border border-purple-500/20">
                {savedArtists.length} Followed
              </span>
            )}
          </div>

          {allArtists.length === 0 ? (
            <div className="p-8 text-center text-xs opacity-50 bg-white/5 rounded-2xl">
              No artists found. Search for artists and tap "Follow" to save them to your library for fast access.
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2.5">
              {allArtists.map((artist) => {
                const followed = isArtistFollowed(artist.id);
                return (
                  <div
                    key={artist.id}
                    onClick={() => {
                      hapticFeedback();
                      setSelectedArtist(artist);
                      setSelectedArtistId(artist.id);
                    }}
                    className="flex items-center justify-between p-3 rounded-2xl bg-white/5 hover:bg-white/10 transition cursor-pointer border border-white/5 group"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="w-11 h-11 rounded-full overflow-hidden shrink-0 shadow-md border border-white/10 group-hover:scale-105 transition">
                        <img src={artist.thumbnailUrl} alt={artist.name} className="w-full h-full object-cover" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-bold truncate text-white leading-tight">{artist.name}</div>
                        <div className="text-[10px] opacity-50 truncate mt-0.5">
                          {typeof artist.subscribers === 'string'
                            ? artist.subscribers
                            : (artist.subscribers as any)?.text || 'Artist'}
                        </div>
                      </div>
                    </div>

                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFollowArtist(artist);
                      }}
                      className={`p-1.5 rounded-full transition shrink-0 ml-1 ${
                        followed
                          ? 'text-emerald-400 bg-emerald-500/10 hover:text-red-400 hover:bg-red-500/10'
                          : 'text-white/40 hover:text-white hover:bg-white/10'
                      }`}
                      title={followed ? 'Unfollow artist' : 'Follow artist'}
                    >
                      {followed ? <Check className="w-4 h-4 text-emerald-400" /> : <UserPlus className="w-4 h-4" />}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 4. ALBUMS SUBTAB */}
      {activeSubTab === 'albums' && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold flex items-center gap-2">
              <Disc className="w-4 h-4 text-cyan-400" />
              <span>Albums ({allAlbums.length})</span>
            </h2>
            {savedAlbums.length > 0 && (
              <span className="text-xs text-cyan-300 font-semibold bg-cyan-500/10 px-2.5 py-0.5 rounded-full border border-cyan-500/20">
                {savedAlbums.length} Saved
              </span>
            )}
          </div>

          {allAlbums.length === 0 ? (
            <div className="p-8 text-center text-xs opacity-50 bg-white/5 rounded-2xl">
              No saved albums yet. Search for albums and tap "Save" to keep them in your library.
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              {allAlbums.map((album) => {
                const saved = isAlbumSaved(album.id);
                return (
                  <div
                    key={album.id}
                    onClick={() => {
                      hapticFeedback();
                      setSelectedAlbum(album);
                    }}
                    className="p-3 rounded-2xl bg-white/5 hover:bg-white/10 transition cursor-pointer border border-white/5 space-y-2 group relative"
                  >
                    <div className="relative w-full aspect-square rounded-xl overflow-hidden shadow-lg">
                      <img src={album.coverUrl} alt={album.title} className="w-full h-full object-cover group-hover:scale-105 transition" />
                      <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 flex items-center justify-center transition">
                        <Play className="w-6 h-6 fill-white text-white" />
                      </div>

                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSaveAlbum(album);
                        }}
                        className={`absolute top-2 right-2 p-1.5 rounded-full backdrop-blur-md transition ${
                          saved
                            ? 'bg-emerald-500 text-white shadow-md'
                            : 'bg-black/40 text-white/70 hover:text-white hover:bg-black/60'
                        }`}
                        title={saved ? 'Remove album from Library' : 'Save album to Library'}
                      >
                        {saved ? <Check className="w-3.5 h-3.5" /> : <Bookmark className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                    <div>
                      <div className="text-xs font-bold truncate text-white leading-tight">{album.title}</div>
                      <div className="text-[10px] opacity-60 truncate mt-0.5">{album.artist} • {album.year || 'Album'}</div>
                      <div className="text-[9px] opacity-40">{album.songs.length} tracks</div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 5. HISTORY SUBTAB */}
      {activeSubTab === 'history' && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold">Recently Played ({history.length})</h2>
            {history.length > 0 && (
              <button
                onClick={clearHistory}
                className="text-xs text-red-400 hover:text-red-300 font-semibold"
              >
                Clear History
              </button>
            )}
          </div>

          <div className="space-y-1.5">
            {history.map((song, i) => {
              const isCurrent = isSameSong(currentSong, song);
              return (
                <SwipeableSongRow key={`${song.id}-${i}`} song={song}>
                  <div
                    onClick={() => playSong(song, history)}
                    className={`flex items-center justify-between p-2.5 rounded-2xl transition cursor-pointer ${
                      isCurrent ? 'bg-white/10' : 'bg-white/5 hover:bg-white/10'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="relative w-10 h-10 rounded-lg overflow-hidden shrink-0">
                        <img src={getSongCoverUrl(song)} alt={song.title} className="w-full h-full object-cover" />
                        {isCurrent && (
                          <div className="absolute inset-0 bg-black/55 flex items-center justify-center">
                            <PlayingBars accentColor={themeColors.accent} isPlaying={isPlaying} size="sm" />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-sm truncate ${isCurrent ? 'font-bold' : 'font-semibold'}`}
                          style={{ color: isCurrent ? themeColors.accent : undefined }}
                        >
                          {song.title}
                        </div>
                        <div className="text-xs opacity-60 truncate">{song.artist}</div>
                      </div>
                    </div>
                    {isCurrent ? (
                      <PlayingBars accentColor={themeColors.accent} isPlaying={isPlaying} size="sm" />
                    ) : (
                      <Play className="w-4 h-4 opacity-40 shrink-0" />
                    )}
                  </div>
                </SwipeableSongRow>
              );
            })}
          </div>
        </section>
      )}

      {/* 6. LOCAL FILES SUBTAB */}
      {activeSubTab === 'local' && (
        <section className="space-y-4">
          {/* Hidden Pickers */}
          <input
            ref={folderInputRef}
            type="file"
            multiple
            onChange={handleFolderFallbackChange}
            className="hidden"
          />
          <input
            ref={multiFilesAsAlbumInputRef}
            type="file"
            multiple
            accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg,.opus,.aac"
            onChange={handleFolderFallbackChange}
            className="hidden"
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg,.opus,.aac"
            onChange={handleFileChange}
            className="hidden"
          />

          {/* Device Music Folders Master Toggle Card */}
          <div className="p-4 rounded-3xl bg-white/5 border border-white/10 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className="w-11 h-11 rounded-2xl flex items-center justify-center text-white shadow-lg shrink-0"
                  style={{ backgroundColor: localFoldersEnabled ? themeColors.accent : 'rgba(255,255,255,0.08)' }}
                >
                  <FolderOpen className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-white leading-tight">Device Music Folders</h3>
                  <p className="text-[11px] opacity-60 mt-0.5 leading-snug">
                    {localFoldersEnabled
                      ? 'Select folders from your phone or SD card — saved here like albums.'
                      : 'Turn on to add folders from your phone or SD card and play them anytime.'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={localFoldersEnabled}
                onClick={handleToggleLocalFolders}
                className={`relative w-12 h-7 rounded-full transition-colors shrink-0 p-1 ${
                  localFoldersEnabled ? '' : 'bg-white/15'
                }`}
                style={{ backgroundColor: localFoldersEnabled ? themeColors.accent : undefined }}
                title={localFoldersEnabled ? 'Disable Device Music Folders' : 'Enable Device Music Folders'}
              >
                <span
                  className={`block w-5 h-5 rounded-full bg-white shadow-md transition-transform ${
                    localFoldersEnabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {localFoldersEnabled && (
              <div className="flex items-center gap-2 pt-1">
                <button
                  onClick={handleAddFolderAction}
                  disabled={isScanningLocalFolders}
                  className="flex-1 py-2.5 px-3.5 rounded-xl text-white font-bold text-xs flex items-center justify-center gap-2 shadow-md transition active:scale-95 disabled:opacity-50"
                  style={{ backgroundColor: themeColors.accent }}
                >
                  {isScanningLocalFolders ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <FolderPlus className="w-4 h-4" />
                  )}
                  <span>{localFolderAlbums.length > 0 ? 'Add Another Folder' : 'Select Music Folder'}</span>
                </button>

                <button
                  onClick={() => {
                    hapticFeedback();
                    multiFilesAsAlbumInputRef.current?.click();
                  }}
                  disabled={isScanningLocalFolders}
                  className="py-2.5 px-3 rounded-xl bg-white/10 hover:bg-white/15 text-white/90 font-semibold text-xs flex items-center gap-1.5 transition active:scale-95 border border-white/10 disabled:opacity-50"
                  title="Pick multiple audio files as a saved folder album"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Files</span>
                </button>
              </div>
            )}
          </div>

          {/* Live Scanning Status */}
          {isScanningLocalFolders && (
            <div className="px-3.5 py-2.5 rounded-2xl bg-cyan-500/10 border border-cyan-500/25 flex items-center gap-2.5 text-xs text-cyan-200">
              <Loader2 className="w-4 h-4 animate-spin text-cyan-400 shrink-0" />
              <span className="truncate font-medium">
                {localFolderScanMessage || 'Scanning audio files & metadata...'}
              </span>
            </div>
          )}

          {/* Restricted / Fallback Picker Helper for Android Scoped Storage */}
          {localFoldersEnabled && showFallbackImportBanner && (
            <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/25 space-y-2.5">
              <div className="flex items-start gap-2 text-xs text-amber-200">
                <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div className="leading-snug">
                  Android blocked direct access to that system folder. Use the standard picker below to save the folder into Muzika cleanly:
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    hapticFeedback();
                    setShowFallbackImportBanner(false);
                    folderInputRef.current?.click();
                  }}
                  className="flex-1 py-2 px-3 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-100 font-bold text-xs transition"
                >
                  Standard Folder Picker
                </button>
                <button
                  onClick={() => {
                    hapticFeedback();
                    setShowFallbackImportBanner(false);
                    multiFilesAsAlbumInputRef.current?.click();
                  }}
                  className="py-2 px-3 rounded-xl bg-white/10 hover:bg-white/15 text-white font-semibold text-xs transition"
                >
                  Pick Audio Files
                </button>
              </div>
            </div>
          )}

          {/* Saved Folder Albums Grid */}
          {localFoldersEnabled && (
            <div className="space-y-3">
              <div className="flex items-center justify-between px-0.5">
                <h2 className="text-sm font-bold flex items-center gap-2">
                  <Disc className="w-4 h-4 text-emerald-400" />
                  <span>Saved Folders ({localFolderAlbums.length})</span>
                </h2>
                {localFolderAlbums.length > 0 && (
                  <span className="text-[10px] opacity-50">Works offline like albums</span>
                )}
              </div>

              {localFolderAlbums.length === 0 ? (
                <div className="p-7 text-center text-xs opacity-55 bg-white/5 rounded-2xl border border-white/5 space-y-1.5">
                  <FolderOpen className="w-8 h-8 mx-auto opacity-35" />
                  <div className="font-semibold text-white/80">No folders added yet</div>
                  <p className="opacity-70">
                    Tap "Select Music Folder" above to pick a folder from your phone storage or SD card.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  {localFolderAlbums.map((album) => {
                    const isConfirmingRemove = confirmRemoveFolderId === album.id;
                    return (
                      <div
                        key={album.id}
                        onClick={() => {
                          hapticFeedback();
                          setConfirmRemoveFolderId(null);
                          setSelectedAlbum(album);
                        }}
                        className="p-3 rounded-2xl bg-white/5 hover:bg-white/10 transition cursor-pointer border border-white/5 space-y-2 group relative"
                      >
                        <div className="relative w-full aspect-square rounded-xl overflow-hidden shadow-lg bg-black/30">
                          <img
                            src={album.coverUrl}
                            alt={album.title}
                            className="w-full h-full object-cover group-hover:scale-105 transition"
                          />
                          <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 flex items-center justify-center transition">
                            <Play className="w-6 h-6 fill-white text-white" />
                          </div>

                          <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-black/65 backdrop-blur-md text-[9px] font-bold text-white/85 flex items-center gap-1">
                            <HardDrive className="w-2.5 h-2.5 text-emerald-400" />
                            {album.localSourceMode === 'handle' ? 'Device' : 'Saved'}
                          </span>

                          <div
                            className="absolute top-1.5 right-1.5 flex items-center gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {album.localSourceMode === 'handle' && (
                              <button
                                onClick={() => rescanLocalFolder(album.id)}
                                disabled={isScanningLocalFolders}
                                className="p-1.5 rounded-full bg-black/55 backdrop-blur-md text-white/80 hover:text-cyan-300 hover:bg-black/75 transition"
                                title="Rescan folder for changes"
                              >
                                <RefreshCw className="w-3 h-3" />
                              </button>
                            )}
                            <button
                              onClick={() => {
                                if (isConfirmingRemove) {
                                  setConfirmRemoveFolderId(null);
                                  removeLocalFolder(album.id);
                                } else {
                                  hapticFeedback();
                                  setConfirmRemoveFolderId(album.id);
                                }
                              }}
                              className={`p-1.5 rounded-full backdrop-blur-md transition ${
                                isConfirmingRemove
                                  ? 'bg-red-500 text-white'
                                  : 'bg-black/55 text-white/75 hover:text-red-400 hover:bg-black/75'
                              }`}
                              title={isConfirmingRemove ? 'Tap again to remove folder' : 'Remove folder'}
                            >
                              {isConfirmingRemove ? (
                                <Check className="w-3 h-3" />
                              ) : (
                                <Trash2 className="w-3 h-3" />
                              )}
                            </button>
                          </div>
                        </div>
                        <div>
                          <div className="text-xs font-bold truncate text-white leading-tight">{album.title}</div>
                          <div className="text-[10px] opacity-60 truncate mt-0.5">
                            {album.artist} • {album.year || 'Folder'}
                          </div>
                          <div className="text-[9px] opacity-45">
                            {isConfirmingRemove ? (
                              <span className="text-red-400 font-semibold">Tap ✓ to remove</span>
                            ) : (
                              `${album.songs.length} tracks`
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Quick Single-File Playback (transient session play) */}
          <div className="p-3.5 rounded-2xl bg-white/[0.03] border border-white/5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-white/85">Quick Single-Track Play</div>
              <div className="text-[11px] opacity-50 truncate">
                Play individual MP3, FLAC, M4A, or WAV files right into queue
              </div>
            </div>
            <button
              onClick={() => {
                hapticFeedback();
                fileInputRef.current?.click();
              }}
              className="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white font-semibold text-xs flex items-center gap-1.5 shrink-0 transition active:scale-95"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Play Files</span>
            </button>
          </div>
        </section>
      )}

      {/* 7. BLACKLIST SUBTAB */}
      {activeSubTab === 'blacklist' && (
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-bold">Blacklist Manager</h2>
              <p className="text-xs opacity-50">Blacklisted songs and artists are automatically skipped.</p>
            </div>
          </div>

          {blacklist.length === 0 ? (
            <div className="p-8 text-center text-xs opacity-50 bg-white/5 rounded-2xl">
              No blacklisted items. You can blacklist any song from the player options menu.
            </div>
          ) : (
            <div className="space-y-2">
              {blacklist.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between p-3 rounded-2xl bg-white/5 border border-white/5"
                >
                  <div className="flex items-center gap-2.5">
                    <Ban className="w-4 h-4 text-red-400" />
                    <div>
                      <div className="text-xs font-bold">{item.name}</div>
                      <div className="text-[10px] opacity-50 uppercase">{item.type}</div>
                    </div>
                  </div>
                  <button
                    onClick={() => removeFromBlacklist(item.id)}
                    className="text-xs px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/15 text-white/80"
                  >
                    Unblock
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Create Playlist Modal */}
      {showCreateModal && (
        <div
          onClick={() => setShowCreateModal(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreate}
            className="w-full max-w-sm rounded-3xl p-6 shadow-2xl space-y-4 border border-white/10"
            style={{ backgroundColor: themeColors.background1 }}
          >
            <h3 className="text-base font-bold">New Playlist</h3>
            <div>
              <label className="text-xs opacity-60 block mb-1">Title</label>
              <input
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="My Favorites 2024"
                className="w-full px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-sm focus:outline-none"
              />
            </div>
            <div>
              <label className="text-xs opacity-60 block mb-1">Description (Optional)</label>
              <input
                type="text"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Late night driving tunes..."
                className="w-full px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-sm focus:outline-none"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-semibold hover:bg-white/10"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 rounded-xl text-xs font-bold text-white shadow-md"
                style={{ backgroundColor: themeColors.accent }}
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
