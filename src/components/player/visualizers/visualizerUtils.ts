import React, { Component, ErrorInfo, ReactNode } from 'react';
import type * as THREE from 'three';

export interface VisualizerProps {
  isPlaying: boolean;
  accentHex: string;
  backgroundHex?: string;
  coverUrl?: string;
  title?: string;
  artist?: string;
  onHealthy?: () => void;
  onError?: () => void;
}

export type Rgb01 = [number, number, number];

export function hexToRgb01(hex: string): Rgb01 {
  const cleaned = (hex || '#de6433').trim().replace(/^#/, '');
  let full = cleaned;
  if (cleaned.length === 3) {
    full = cleaned
      .split('')
      .map((c) => c + c)
      .join('');
  }
  const num = parseInt(full.slice(0, 6), 16);
  if (Number.isNaN(num)) {
    return [0.87, 0.39, 0.2];
  }
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
}

function rgbToHsl([r, g, b]: Rgb01): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): Rgb01 {
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)];
}

/**
 * Derives a vibrant primary and harmonious secondary RGB color pair
 * from Muzika's active theme accent hex while keeping shaders lively.
 */
export function deriveVisualizerPalette(hex: string): {
  primary: Rgb01;
  secondary: Rgb01;
  glowHex: string;
  secondaryHex: string;
} {
  const raw = hexToRgb01(hex);
  const [h, s, l] = rgbToHsl(raw);
  const sat = Math.max(0.68, Math.min(0.95, s || 0.78));
  const lum = Math.max(0.52, Math.min(0.66, l || 0.58));
  const primary = hslToRgb(h, sat, lum);
  const secondary = hslToRgb((h + 0.42) % 1, Math.max(0.7, sat * 0.96), 0.58);
  const toByte = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
  const glowHex = `rgb(${toByte(primary[0])}, ${toByte(primary[1])}, ${toByte(primary[2])})`;
  const secondaryHex = `rgb(${toByte(secondary[0])}, ${toByte(secondary[1])}, ${toByte(secondary[2])})`;
  return { primary, secondary, glowHex, secondaryHex };
}

/**
 * Detects mobile/touch or lower-core devices so visualizers stay cool and smooth.
 */
export function isLowPowerDevice(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const narrow = window.innerWidth <= 768;
    const uaMobile = /Android|iPhone|iPad|iPod|Mobile|WebView/i.test(
      navigator.userAgent || ''
    );
    const cores = navigator.hardwareConcurrency || 4;
    const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    return coarse || uaMobile || narrow || cores <= 4 || (typeof mem === 'number' && mem <= 4);
  } catch {
    return true;
  }
}

export function isSoftwareGl(
  gl: WebGLRenderingContext | WebGL2RenderingContext | null | undefined
): boolean {
  if (!gl) return false;
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return false;
    const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(renderer);
  } catch {
    return false;
  }
}

export function getSafePixelRatio(
  softwareMode: boolean,
  lowPower: boolean,
  scale = 1
): number {
  if (softwareMode) return Math.min(1, scale);
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const maxDpr = lowPower ? 1.0 : 1.25;
  return Math.max(0.5, Math.min(dpr, maxDpr) * scale);
}

export function loseRawGlContext(
  gl: WebGLRenderingContext | WebGL2RenderingContext | null | undefined
): void {
  if (!gl) return;
  try {
    const ext = gl.getExtension('WEBGL_lose_context');
    ext?.loseContext();
  } catch {
    // Ignore context loss helper errors
  }
}

export function disposeRendererSafely(renderer: THREE.WebGLRenderer | null | undefined): void {
  if (!renderer) return;
  try {
    renderer.dispose();
  } catch {
    // Ignore
  }
  try {
    renderer.forceContextLoss();
  } catch {
    // Ignore
  }
}

/**
 * Schedules frames safely on real GPUs, mobile low-power devices (~30fps cap),
 * hidden tabs (paused completely), and software WebGL (fenceSync + 80ms gap).
 */
export function createAfterDrawScheduler(
  gl: WebGLRenderingContext | WebGL2RenderingContext | null | undefined,
  softwareMode: boolean,
  minFrameMs = 0
) {
  let cancelled = false;
  let rafId = 0;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let lastDrawAt = 0;
  let pendingCb: (() => void) | null = null;

  const gl2 =
    softwareMode && gl && typeof (gl as WebGL2RenderingContext).fenceSync === 'function'
      ? (gl as WebGL2RenderingContext)
      : null;

  const onVisibilityChange = () => {
    if (cancelled) return;
    if (!document.hidden && pendingCb) {
      const cb = pendingCb;
      pendingCb = null;
      rafId = requestAnimationFrame(cb);
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const schedule = (cb: () => void) => {
    if (cancelled) return;

    if (typeof document !== 'undefined' && document.hidden) {
      pendingCb = cb;
      return;
    }

    if (!softwareMode) {
      if (minFrameMs > 0) {
        const elapsed = performance.now() - lastDrawAt;
        const wait = Math.max(0, minFrameMs - elapsed);
        if (wait > 4) {
          timeoutId = setTimeout(() => {
            if (!cancelled) {
              rafId = requestAnimationFrame(() => {
                lastDrawAt = performance.now();
                cb();
              });
            }
          }, wait);
          return;
        }
      }
      rafId = requestAnimationFrame(() => {
        lastDrawAt = performance.now();
        cb();
      });
      return;
    }

    const startPause = () => {
      if (cancelled) return;
      timeoutId = setTimeout(() => {
        if (!cancelled) {
          rafId = requestAnimationFrame(() => {
            lastDrawAt = performance.now();
            cb();
          });
        }
      }, 90);
    };

    if (gl2) {
      try {
        const sync = gl2.fenceSync(gl2.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (sync) {
          const poll = () => {
            if (cancelled) {
              gl2.deleteSync(sync);
              return;
            }
            const status = gl2.getSyncParameter(sync, gl2.SYNC_STATUS);
            if (status === gl2.SIGNALED || status === null) {
              gl2.deleteSync(sync);
              startPause();
            } else {
              timeoutId = setTimeout(poll, 20);
            }
          };
          poll();
          return;
        }
      } catch {
        // Fall through to plain pause
      }
    }
    startPause();
  };

  const cancel = () => {
    cancelled = true;
    pendingCb = null;
    if (rafId) cancelAnimationFrame(rafId);
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };

  return { schedule, cancel };
}

interface BoundaryProps {
  children: ReactNode;
  onError?: () => void;
  fallback?: ReactNode;
}

interface BoundaryState {
  hasError: boolean;
}

export class VisualizerErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  public state: BoundaryState = { hasError: false };

  public static getDerivedStateFromError(): BoundaryState {
    return { hasError: true };
  }

  public componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn('Visualizer fell back safely:', error, info);
    this.props.onError?.();
  }

  public render() {
    if (this.state.hasError) {
      return this.props.fallback ?? null;
    }
    return this.props.children;
  }
}
