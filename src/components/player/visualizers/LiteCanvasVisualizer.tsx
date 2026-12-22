import React, { useEffect, useRef } from 'react';
import { webAudioEqualizer } from '../../../utils/webAudioEqualizer';
import { deriveVisualizerPalette } from './visualizerUtils';

interface LiteCanvasVisualizerProps {
  variant: 'holo-core' | 'fluid-aura' | 'kinetic-silk';
  isPlaying: boolean;
  accentHex: string;
  coverUrl?: string;
  title?: string;
  onHealthy?: () => void;
}

/**
 * Ultra-lightweight Canvas 2D fallback renderer used automatically if WebGL
 * is unavailable, crashes, or loses GPU context on constrained mobile devices.
 */
export const LiteCanvasVisualizer: React.FC<LiteCanvasVisualizerProps> = ({
  variant,
  isPlaying,
  accentHex,
  coverUrl,
  title,
  onHealthy,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const coverRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef({ isPlaying, accentHex });

  useEffect(() => {
    stateRef.current = { isPlaying, accentHex };
  }, [isPlaying, accentHex]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const parent = canvas.parentElement;
    const resize = () => {
      const w = Math.max(120, parent?.clientWidth || 320);
      const h = Math.max(120, parent?.clientHeight || 280);
      canvas.width = w;
      canvas.height = h;
    };
    resize();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && parent) {
      ro = new ResizeObserver(resize);
      ro.observe(parent);
    }

    let rafId = 0;
    let cancelled = false;
    let frames = 0;
    let t = 0;
    let sBass = 0.05;
    let sMid = 0.05;
    let sHigh = 0.04;
    let lastTs = performance.now();
    let touchX = 0.5;
    let touchY = 0.5;
    let touchGlow = 0;

    const onMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      touchX = (e.clientX - rect.left) / rect.width;
      touchY = (e.clientY - rect.top) / rect.height;
      touchGlow = 1;
    };
    canvas.addEventListener('pointerdown', onMove);
    canvas.addEventListener('pointermove', onMove);

    const draw = () => {
      if (cancelled) return;
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.008, (now - lastTs) / 1000));
      lastTs = now;

      const { isPlaying: playing, accentHex: accent } = stateRef.current;
      const palette = deriveVisualizerPalette(accent);
      const levels = webAudioEqualizer.getAudioLevels(playing, now * 0.001);
      const k = Math.min(1, dt * 8);
      sBass += (levels.bass - sBass) * k;
      sMid += (levels.mid - sMid) * k;
      sHigh += (levels.high - sHigh) * k;
      touchGlow *= 0.94;
      t += dt * (playing ? 1 : 0.3);

      const w = canvas.width;
      const h = canvas.height;
      const cx = w * 0.5;
      const cy = h * 0.5;
      const minDim = Math.min(w, h);

      ctx.clearRect(0, 0, w, h);

      if (variant === 'holo-core') {
        const grad = ctx.createRadialGradient(cx, cy, minDim * 0.05, cx, cy, minDim * 0.58);
        grad.addColorStop(0, palette.glowHex);
        grad.addColorStop(0.42, palette.secondaryHex);
        grad.addColorStop(1, 'rgba(6,8,20,0)');
        ctx.globalAlpha = 0.38 + sBass * 0.25;
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, minDim * (0.4 + sBass * 0.08), 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;

        // Morphing wireframe rings
        const ringCount = 3;
        for (let r = 0; r < ringCount; r++) {
          ctx.beginPath();
          const baseR = minDim * (0.2 + r * 0.08 + sBass * 0.06);
          const steps = 64;
          for (let i = 0; i <= steps; i++) {
            const a = (i / steps) * Math.PI * 2;
            const wobble =
              Math.sin(a * (3 + r) + t * (1.8 + r * 0.4)) * (6 + sMid * 16) +
              Math.cos(a * 5 - t * 2.2) * (3 + sHigh * 10);
            const rad = baseR + wobble;
            const x = cx + Math.cos(a + t * 0.25 * (r % 2 ? -1 : 1)) * rad;
            const y = cy + Math.sin(a + t * 0.25 * (r % 2 ? -1 : 1)) * rad;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.closePath();
          ctx.strokeStyle = r === 0 ? palette.glowHex : r === 1 ? palette.secondaryHex : 'rgba(0,245,212,0.55)';
          ctx.lineWidth = r === 0 ? 2.4 : 1.4;
          ctx.globalAlpha = 0.85 - r * 0.2;
          ctx.stroke();
        }
        ctx.globalAlpha = 1;

        // Orbiting particles
        for (let i = 0; i < 36; i++) {
          const a = (i / 36) * Math.PI * 2 + t * 0.4;
          const rx = minDim * (0.36 + sBass * 0.06);
          const ry = minDim * 0.14;
          const px = cx + Math.cos(a) * rx;
          const py = cy + Math.sin(a) * ry + Math.sin(a * 3 + t * 2) * (4 + sMid * 10);
          ctx.fillStyle = i % 2 === 0 ? palette.glowHex : '#00f5d4';
          ctx.globalAlpha = 0.35 + 0.55 * (Math.sin(a + t) * 0.5 + 0.5);
          ctx.beginPath();
          ctx.arc(px, py, 1.8 + sHigh * 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      } else if (variant === 'fluid-aura') {
        const g1 = ctx.createRadialGradient(
          cx + Math.sin(t * 0.8) * w * 0.18,
          cy + Math.cos(t * 0.6) * h * 0.14,
          10,
          cx,
          cy,
          minDim * (0.62 + sBass * 0.14)
        );
        g1.addColorStop(0, palette.glowHex);
        g1.addColorStop(0.48, palette.secondaryHex);
        g1.addColorStop(1, 'rgba(7,8,22,0)');
        ctx.globalAlpha = 0.62;
        ctx.fillStyle = g1;
        ctx.fillRect(0, 0, w, h);

        ctx.beginPath();
        ctx.arc(cx, cy, minDim * (0.28 + sBass * 0.09), 0, Math.PI * 2);
        ctx.strokeStyle = palette.glowHex;
        ctx.lineWidth = 3 + sHigh * 4;
        ctx.globalAlpha = 0.65;
        ctx.stroke();

        if (touchGlow > 0.04) {
          ctx.beginPath();
          ctx.arc(touchX * w, touchY * h, (1 - touchGlow) * minDim * 0.35 + 14, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(255,255,255,0.6)';
          ctx.lineWidth = 2;
          ctx.globalAlpha = touchGlow * 0.6;
          ctx.stroke();
        }
        ctx.globalAlpha = 1;

        if (coverRef.current) {
          coverRef.current.style.transform = `scale(${(1 + sBass * 0.065).toFixed(4)})`;
        }
      } else {
        // kinetic-silk layered flowing waves
        const lines = 7;
        for (let l = 0; l < lines; l++) {
          ctx.beginPath();
          const baseY = h * (0.22 + (l / (lines - 1)) * 0.56);
          for (let x = 0; x <= w; x += 8) {
            const nx = x / w;
            const wave =
              Math.sin(nx * 5.2 - t * (1.4 + l * 0.12) + l * 0.7) * (12 + sBass * 28) +
              Math.cos(nx * 9.5 + t * 2.1 - l) * (4 + sMid * 12);
            const y = baseY + wave;
            if (x === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = l % 2 === 0 ? palette.glowHex : palette.secondaryHex;
          ctx.lineWidth = 2.4 + (l === 3 ? 2.0 : 0);
          ctx.globalAlpha = 0.25 + (1 - Math.abs(l - 3) / 4) * 0.62;
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }

      frames += 1;
      if (frames === 3) {
        onHealthy?.();
      }
      if (!document.hidden) {
        rafId = requestAnimationFrame(draw);
      } else {
        setTimeout(() => {
          if (!cancelled) rafId = requestAnimationFrame(draw);
        }, 250);
      }
    };

    rafId = requestAnimationFrame(draw);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      canvas.removeEventListener('pointerdown', onMove);
      canvas.removeEventListener('pointermove', onMove);
    };
  }, [variant, onHealthy]);

  return (
    <div
      className="relative w-full h-full overflow-hidden rounded-3xl border border-white/10 shadow-2xl"
      style={{
        background:
          'radial-gradient(circle at 50% 48%, rgba(20, 24, 48, 0.96) 0%, rgba(5, 6, 14, 0.99) 100%)',
      }}
    >
      <canvas ref={canvasRef} className="w-full h-full block touch-none" />
      {variant === 'fluid-aura' && coverUrl && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div
            ref={coverRef}
            className="w-28 h-28 sm:w-36 sm:h-36 rounded-2xl overflow-hidden border border-white/25 shadow-[0_14px_40px_rgba(0,0,0,0.65)] will-change-transform"
          >
            <img
              src={coverUrl}
              alt={title || 'Album art'}
              className="w-full h-full object-cover"
              draggable={false}
            />
          </div>
        </div>
      )}
    </div>
  );
};
