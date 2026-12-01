import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMusic, usePlaybackTime } from '../../context/MusicContext';
import {
  Mic2,
  Loader2,
  Music,
  ExternalLink,
  Languages,
  Sparkles,
  AlignCenter,
  ChevronUp,
  ChevronDown,
} from 'lucide-react';
import { translateLyricsLines } from '../../services/lyricsService';
import { StorageService } from '../../services/storageService';

interface CameraPreset {
  containerAlign: string;
  cameraTransform: string;
  prevAlign: string;
  nextAlign: string;
  glowLeft: string;
  glowTop: string;
}

const CAMERA_PRESETS: CameraPreset[] = [
  {
    containerAlign: 'items-start text-left pl-1 pr-8 -translate-y-2',
    cameraTransform: 'translate3d(-6px, -4px, 24px) rotateX(6deg) rotateY(9deg) rotateZ(-1.4deg) scale(1.02)',
    prevAlign: 'self-end text-right pr-2',
    nextAlign: 'self-center text-center',
    glowLeft: '18%',
    glowTop: '38%',
  },
  {
    containerAlign: 'items-end text-right pr-1 pl-8 translate-y-2',
    cameraTransform: 'translate3d(6px, 6px, 28px) rotateX(-6deg) rotateY(-9deg) rotateZ(1.3deg) scale(1.03)',
    prevAlign: 'self-start text-left pl-2',
    nextAlign: 'self-start text-left pl-6',
    glowLeft: '78%',
    glowTop: '56%',
  },
  {
    containerAlign: 'items-start text-left pl-5 pr-4 translate-y-1',
    cameraTransform: 'translate3d(-3px, 4px, 18px) rotateX(8deg) rotateY(5deg) rotateZ(-0.9deg) scale(1.01)',
    prevAlign: 'self-center text-center',
    nextAlign: 'self-end text-right pr-3',
    glowLeft: '28%',
    glowTop: '52%',
  },
  {
    containerAlign: 'items-end text-right pr-5 pl-4 -translate-y-1',
    cameraTransform: 'translate3d(4px, -6px, 22px) rotateX(-5deg) rotateY(-7deg) rotateZ(1.5deg) scale(1.02)',
    prevAlign: 'self-start text-left pl-3',
    nextAlign: 'self-center text-center',
    glowLeft: '70%',
    glowTop: '42%',
  },
];

const tailWordsSnippet = (text: string, maxWords = 5): string => {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return `...${words.slice(-maxWords).join(' ')}`;
};

const headWordsSnippet = (text: string, maxWords = 5): string => {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return `${words.slice(0, maxWords).join(' ')}...`;
};

const getKineticFontClass = (text: string): string => {
  const len = text.trim().length;
  if (len <= 18) return 'text-3xl sm:text-4xl leading-[1.08]';
  if (len <= 36) return 'text-2xl sm:text-3xl leading-[1.12]';
  if (len <= 64) return 'text-xl sm:text-2xl leading-[1.18]';
  return 'text-lg sm:text-xl leading-[1.22]';
};

export const LyricsView: React.FC = () => {
  const { currentSong, currentLyrics, isLoadingLyrics, seekTo, themeColors, hapticFeedback } = useMusic();
  const { currentTime } = usePlaybackTime();
  const activeLineRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [translateToEn, setTranslateToEn] = useState<boolean>(() => StorageService.getLyricsTranslateEn());
  const [lyricsStyle, setLyricsStyle] = useState<'standard' | 'kinetic'>(() => StorageService.getLyricsStyle());
  const [translatedSyncedMap, setTranslatedSyncedMap] = useState<Record<string, string[]>>({});
  const [translatedPlainMap, setTranslatedPlainMap] = useState<Record<string, string[]>>({});
  const [isTranslating, setIsTranslating] = useState<boolean>(false);
  const [plainKineticIdx, setPlainKineticIdx] = useState<number>(0);

  const lyricsKey = useMemo(() => {
    const firstSynced = currentLyrics?.syncedLyrics?.[0]?.text || '';
    const firstPlain = (currentLyrics?.plainLyrics || '').slice(0, 40);
    return `${currentSong?.id || 'none'}:${currentLyrics?.trackName || ''}:${currentLyrics?.syncedLyrics?.length || 0}:${firstSynced}:${firstPlain}`;
  }, [currentSong?.id, currentLyrics]);

  useEffect(() => {
    setPlainKineticIdx(0);
  }, [lyricsKey]);

  const rawPlainLines = useMemo(() => {
    if (!currentLyrics?.plainLyrics) return [];
    return currentLyrics.plainLyrics
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  }, [currentLyrics?.plainLyrics]);

  // Translate active lyrics lines lazily when English translation toggle is enabled
  useEffect(() => {
    if (!translateToEn || !currentLyrics || currentLyrics.instrumental) {
      setIsTranslating(false);
      return;
    }

    let cancelled = false;
    const hasSynced = !!(currentLyrics.syncedLyrics && currentLyrics.syncedLyrics.length > 0);

    if (hasSynced) {
      if (translatedSyncedMap[lyricsKey]) {
        setIsTranslating(false);
        return;
      }
      setIsTranslating(true);
      const srcLines = currentLyrics.syncedLyrics!.map((l) => l.text);
      translateLyricsLines(srcLines, `${lyricsKey}:synced`)
        .then((translated) => {
          if (!cancelled) {
            setTranslatedSyncedMap((prev) => ({ ...prev, [lyricsKey]: translated }));
            setIsTranslating(false);
          }
        })
        .catch(() => {
          if (!cancelled) setIsTranslating(false);
        });
    } else if (rawPlainLines.length > 0) {
      if (translatedPlainMap[lyricsKey]) {
        setIsTranslating(false);
        return;
      }
      setIsTranslating(true);
      translateLyricsLines(rawPlainLines, `${lyricsKey}:plain`)
        .then((translated) => {
          if (!cancelled) {
            setTranslatedPlainMap((prev) => ({ ...prev, [lyricsKey]: translated }));
            setIsTranslating(false);
          }
        })
        .catch(() => {
          if (!cancelled) setIsTranslating(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [translateToEn, currentLyrics, lyricsKey, rawPlainLines, translatedSyncedMap, translatedPlainMap]);

  const displayedSyncedLyrics = useMemo(() => {
    if (!currentLyrics?.syncedLyrics) return undefined;
    if (!translateToEn) return currentLyrics.syncedLyrics;
    const tr = translatedSyncedMap[lyricsKey];
    if (!tr || tr.length !== currentLyrics.syncedLyrics.length) return currentLyrics.syncedLyrics;
    return currentLyrics.syncedLyrics.map((line, i) => ({
      ...line,
      text: tr[i] || line.text,
    }));
  }, [currentLyrics?.syncedLyrics, translateToEn, translatedSyncedMap, lyricsKey]);

  const displayedPlainLines = useMemo(() => {
    if (!translateToEn) return rawPlainLines;
    const tr = translatedPlainMap[lyricsKey];
    if (!tr || tr.length !== rawPlainLines.length) return rawPlainLines;
    return tr;
  }, [rawPlainLines, translateToEn, translatedPlainMap, lyricsKey]);

  // Find active synchronized line based on currentTime
  const activeIndex = useMemo(() => {
    if (!displayedSyncedLyrics || displayedSyncedLyrics.length === 0) return -1;
    let idx = -1;
    for (let i = 0; i < displayedSyncedLyrics.length; i++) {
      if (displayedSyncedLyrics[i].time <= currentTime + 0.25) {
        idx = i;
      } else {
        break;
      }
    }
    return idx;
  }, [displayedSyncedLyrics, currentTime]);

  // Smooth scroll active line into view in classic mode
  useEffect(() => {
    if (lyricsStyle === 'standard' && activeLineRef.current && containerRef.current) {
      activeLineRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }
  }, [activeIndex, lyricsStyle]);

  const handleToggleTranslate = () => {
    hapticFeedback();
    setTranslateToEn((prev) => {
      const next = !prev;
      StorageService.saveLyricsTranslateEn(next);
      return next;
    });
  };

  const handleToggleStyle = () => {
    hapticFeedback();
    setLyricsStyle((prev) => {
      const next = prev === 'standard' ? 'kinetic' : 'standard';
      StorageService.saveLyricsStyle(next);
      return next;
    });
  };

  if (isLoadingLyrics) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <Loader2 className="w-8 h-8 animate-spin mb-3" style={{ color: themeColors.accent }} />
        <p className="text-sm opacity-60">Fetching synchronized lyrics from LRCLIB...</p>
      </div>
    );
  }

  if (currentLyrics?.instrumental) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <Music className="w-12 h-12 mb-3 opacity-40" />
        <h3 className="text-lg font-bold">Instrumental Track</h3>
        <p className="text-xs opacity-60 mt-1">This song does not contain vocal lyrics.</p>
      </div>
    );
  }

  if (!currentLyrics || (!currentLyrics.syncedLyrics && !currentLyrics.plainLyrics)) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <Mic2 className="w-10 h-10 mb-3 opacity-30" />
        <h3 className="text-base font-bold">No lyrics available</h3>
        <p className="text-xs opacity-50 mt-1">We couldn&apos;t find synchronized lyrics for this track on LRCLIB.</p>
      </div>
    );
  }

  // Build focused kinetic view data (works for both synced and plain lyrics)
  const hasSynced = !!(displayedSyncedLyrics && displayedSyncedLyrics.length > 0);
  const kineticLines = hasSynced
    ? displayedSyncedLyrics!.map((l) => l.text || '♪')
    : displayedPlainLines;
  const effectiveIdx = hasSynced
    ? Math.max(0, activeIndex)
    : Math.max(0, Math.min(plainKineticIdx, Math.max(0, kineticLines.length - 1)));

  const activeText = kineticLines[effectiveIdx] || '♪';
  const prevText = effectiveIdx > 0 ? kineticLines[effectiveIdx - 1] : '';
  const nextText = effectiveIdx < kineticLines.length - 1 ? kineticLines[effectiveIdx + 1] : '';
  const preset = CAMERA_PRESETS[effectiveIdx % CAMERA_PRESETS.length];

  // Compute word-by-word illumination progress within active synced cue
  let wordProgress = 1;
  if (hasSynced && displayedSyncedLyrics && activeIndex >= 0) {
    const curLine = displayedSyncedLyrics[activeIndex];
    const nextLine = displayedSyncedLyrics[activeIndex + 1];
    const span = nextLine ? Math.max(0.8, Math.min(8, nextLine.time - curLine.time)) : 4;
    wordProgress = Math.max(0, Math.min(1, (currentTime - curLine.time + 0.15) / span));
  }
  const activeWords = activeText.trim().split(/\s+/).filter(Boolean);
  const litWordIndex = Math.min(activeWords.length - 1, Math.floor(wordProgress * activeWords.length));

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      {/* Compact Lyrics Control Strip: English Translation & Display Style */}
      <div className="px-4 pt-2 pb-1 flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={handleToggleTranslate}
          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-bold transition border ${
            translateToEn
              ? 'text-white border-white/25 bg-white/15'
              : 'text-white/65 border-white/10 bg-white/5 hover:bg-white/10'
          }`}
          style={translateToEn ? { borderColor: `${themeColors.accent}88` } : undefined}
        >
          {isTranslating ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: themeColors.accent }} />
          ) : (
            <Languages className="w-3.5 h-3.5" style={{ color: translateToEn ? themeColors.accent : undefined }} />
          )}
          <span>{isTranslating ? 'Translating...' : translateToEn ? 'English' : 'Original'}</span>
        </button>

        <button
          type="button"
          onClick={handleToggleStyle}
          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-bold transition border ${
            lyricsStyle === 'kinetic'
              ? 'text-white border-white/25 bg-white/15'
              : 'text-white/65 border-white/10 bg-white/5 hover:bg-white/10'
          }`}
          style={lyricsStyle === 'kinetic' ? { borderColor: `${themeColors.accent}88` } : undefined}
        >
          {lyricsStyle === 'kinetic' ? (
            <Sparkles className="w-3.5 h-3.5" style={{ color: themeColors.accent }} />
          ) : (
            <AlignCenter className="w-3.5 h-3.5" />
          )}
          <span>{lyricsStyle === 'kinetic' ? '3D Stage' : 'Classic'}</span>
        </button>
      </div>

      {lyricsStyle === 'kinetic' ? (
        /* 3D Asymmetric Music-Video Kinetic Stage */
        <div className="muzika-3d-stage relative flex-1 overflow-hidden flex flex-col justify-between px-4 py-3 select-none">
          {/* Drifting Ambient Accent Light */}
          <div
            className="pointer-events-none absolute w-56 h-56 rounded-full blur-3xl opacity-25 transition-all duration-700 ease-out"
            style={{
              backgroundColor: themeColors.accent,
              left: preset.glowLeft,
              top: preset.glowTop,
              transform: 'translate(-50%, -50%)',
            }}
          />

          {/* Previous Few Words Cue */}
          <div className="min-h-[3.25rem] flex flex-col justify-end relative z-10">
            {prevText ? (
              <button
                type="button"
                onClick={() => {
                  hapticFeedback();
                  if (hasSynced && displayedSyncedLyrics) {
                    seekTo(displayedSyncedLyrics[effectiveIdx - 1].time);
                  } else {
                    setPlainKineticIdx((i) => Math.max(0, i - 1));
                  }
                }}
                className={`${preset.prevAlign} max-w-[78%] text-xs sm:text-sm font-semibold text-white/40 hover:text-white/65 transition-all duration-500 leading-snug tracking-tight`}
                style={{
                  transform: 'translate3d(0, 0, -24px) scale(0.95)',
                }}
              >
                {tailWordsSnippet(prevText, 5)}
              </button>
            ) : (
              <div className="h-6" />
            )}
          </div>

          {/* Enlarged Asymmetric Active Cue with 3D Camera Pan & Tilt */}
          <div className="relative z-20 flex-1 flex flex-col justify-center overflow-hidden my-1">
            <div
              onClick={() => {
                if (hasSynced && displayedSyncedLyrics) {
                  hapticFeedback();
                  seekTo(displayedSyncedLyrics[effectiveIdx].time);
                }
              }}
              className={`flex flex-col w-full transition-transform duration-700 ease-out cursor-pointer ${preset.containerAlign}`}
              style={{
                transformStyle: 'preserve-3d',
                transform: preset.cameraTransform,
              }}
            >
              <div
                key={`${lyricsKey}-${effectiveIdx}-${translateToEn ? 'en' : 'orig'}`}
                className="muzika-3d-cue-enter flex flex-col w-full"
                style={{ alignItems: 'inherit' }}
              >
                <div
                  className={`font-black tracking-tight break-words max-w-full max-h-[44vh] overflow-hidden ${getKineticFontClass(
                    activeText
                  )}`}
                  style={{
                    textShadow: `0 10px 30px ${themeColors.accent}44`,
                  }}
                >
                  {activeWords.length > 0 ? (
                    activeWords.map((word, wIdx) => {
                      const isLit = !hasSynced || activeIndex === -1 || wIdx <= litWordIndex;
                      const isCurrentWord = hasSynced && activeIndex >= 0 && wIdx === litWordIndex;
                      return (
                        <React.Fragment key={`${wIdx}-${word}`}>
                          <span
                            className="inline-block transition-all duration-200"
                            style={{
                              color: isCurrentWord
                                ? '#ffffff'
                                : isLit
                                ? 'rgba(255,255,255,0.95)'
                                : 'rgba(255,255,255,0.42)',
                              transform: isCurrentWord
                                ? 'translate3d(0, -1px, 12px) scale(1.06)'
                                : 'translate3d(0, 0, 0) scale(1)',
                              textShadow: isCurrentWord
                                ? `0 0 22px ${themeColors.accent}cc, 0 2px 10px rgba(0,0,0,0.6)`
                                : isLit
                                ? `0 0 12px ${themeColors.accent}40`
                                : 'none',
                            }}
                          >
                            {word}
                          </span>
                          {wIdx < activeWords.length - 1 ? ' ' : ''}
                        </React.Fragment>
                      );
                    })
                  ) : (
                    <span>♪</span>
                  )}
                </div>
                <div
                  className="mt-2.5 h-1 rounded-full transition-all duration-500"
                  style={{
                    width: `${Math.max(24, Math.round(wordProgress * 72))}px`,
                    backgroundColor: themeColors.accent,
                    boxShadow: `0 0 14px ${themeColors.accent}`,
                  }}
                />
              </div>
            </div>
          </div>

          {/* Upcoming Few Words Cue */}
          <div className="min-h-[3.25rem] flex flex-col justify-start relative z-10">
            {nextText ? (
              <button
                type="button"
                onClick={() => {
                  hapticFeedback();
                  if (hasSynced && displayedSyncedLyrics) {
                    seekTo(displayedSyncedLyrics[effectiveIdx + 1].time);
                  } else {
                    setPlainKineticIdx((i) => Math.min(kineticLines.length - 1, i + 1));
                  }
                }}
                className={`${preset.nextAlign} max-w-[80%] text-xs sm:text-sm font-bold text-white/45 hover:text-white/75 transition-all duration-500 leading-snug tracking-tight`}
                style={{
                  transform: 'translate3d(0, 0, -18px) scale(0.96)',
                }}
              >
                {headWordsSnippet(nextText, 5)}
              </button>
            ) : (
              <div className="h-6" />
            )}

            {/* Plain-lyrics step controls when track has no LRC timestamps */}
            {!hasSynced && kineticLines.length > 1 && (
              <div className="mt-1 flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    hapticFeedback();
                    setPlainKineticIdx((i) => Math.max(0, i - 1));
                  }}
                  disabled={effectiveIdx === 0}
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-25 transition"
                  aria-label="Previous line"
                >
                  <ChevronUp className="w-3.5 h-3.5" />
                </button>
                <span className="text-[10px] font-mono opacity-45">
                  {effectiveIdx + 1} / {kineticLines.length}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    hapticFeedback();
                    setPlainKineticIdx((i) => Math.min(kineticLines.length - 1, i + 1));
                  }}
                  disabled={effectiveIdx >= kineticLines.length - 1}
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-25 transition"
                  aria-label="Next line"
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Classic Scrollable Lyrics Container */
        <div
          ref={containerRef}
          className="flex-1 overflow-y-auto px-6 py-8 space-y-6 text-center select-none no-scrollbar"
        >
          {displayedSyncedLyrics && displayedSyncedLyrics.length > 0 ? (
            displayedSyncedLyrics.map((line, index) => {
              const isActive = index === activeIndex;
              const isPast = index < activeIndex;

              return (
                <div
                  key={`${line.time}-${index}`}
                  ref={isActive ? activeLineRef : null}
                  onClick={() => {
                    hapticFeedback();
                    seekTo(line.time);
                  }}
                  className={`cursor-pointer transition-all duration-300 py-1.5 px-3 rounded-xl ${
                    isActive
                      ? 'text-xl sm:text-2xl font-black scale-105 opacity-100'
                      : isPast
                      ? 'text-base sm:text-lg font-medium opacity-40 hover:opacity-70'
                      : 'text-base sm:text-lg font-medium opacity-30 hover:opacity-60'
                  }`}
                  style={{
                    color: isActive ? themeColors.accent : undefined,
                    textShadow: isActive ? `0 0 20px ${themeColors.accent}66` : undefined,
                  }}
                >
                  {line.text || '♪'}
                </div>
              );
            })
          ) : (
            <div className="text-sm sm:text-base leading-relaxed opacity-75 space-y-3 font-medium">
              {displayedPlainLines.map((line, idx) => (
                <p key={idx}>{line}</p>
              ))}
            </div>
          )}
        </div>
      )}

      {/* LRCLIB Footer attribution */}
      <div className="p-2 border-t border-white/5 text-[10px] opacity-40 text-center flex items-center justify-center gap-1 shrink-0">
        <span>Synced via LRCLIB Open Lyrics API</span>
        <ExternalLink className="w-2.5 h-2.5" />
      </div>
    </div>
  );
};
