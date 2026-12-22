import React, { useEffect, useRef, useState } from 'react';
import { webAudioEqualizer } from '../../../utils/webAudioEqualizer';
import {
  VisualizerProps,
  createAfterDrawScheduler,
  deriveVisualizerPalette,
  getSafePixelRatio,
  isLowPowerDevice,
  isSoftwareGl,
  loseRawGlContext,
} from './visualizerUtils';
import { LiteCanvasVisualizer } from './LiteCanvasVisualizer';

const VERTEX_SHADER = `
  attribute vec2 aPos;
  void main() {
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  uniform vec2 uRes;
  uniform float uTime;
  uniform float uBass;
  uniform float uMid;
  uniform float uHigh;
  uniform vec2 uTouch;
  uniform float uTouchActive;
  uniform vec3 uAccent;
  uniform vec3 uAccent2;

  void main() {
    vec2 resSafe = max(uRes, vec2(1.0));
    vec2 fragUv = gl_FragCoord.xy / resSafe;
    float minRes = max(1.0, min(resSafe.x, resSafe.y));
    vec2 p = (gl_FragCoord.xy - 0.5 * resSafe) / minRes;

    // Interactive touch ripple distortion
    vec2 tp = (uTouch * resSafe - 0.5 * resSafe) / minRes;
    vec2 diff = p - tp;
    float td = length(diff);
    float ripple = sin(td * 24.0 - uTime * 7.0) * exp(-td * 3.8) * uTouchActive;
    vec2 dir = td > 0.001 ? diff / td : vec2(0.0);
    p += dir * ripple * 0.045;

    // Lightweight 3-layer domain-warped fluid ribbons (integer loop for strict mobile GLSL)
    vec2 q = p * (1.55 - uBass * 0.16);
    vec3 col = vec3(0.025, 0.03, 0.08);
    vec3 c1 = mix(vec3(0.05, 0.82, 0.98), uAccent, 0.55);
    vec3 c2 = mix(vec3(0.68, 0.24, 0.98), uAccent2, 0.55);

    for (int k = 1; k <= 3; k++) {
      float i = float(k);
      q.x += (0.28 / i) * sin(i * 2.1 * q.y + uTime * (0.48 + uMid * 0.45) + i * 1.3);
      q.y += (0.28 / i) * cos(i * 1.9 * q.x - uTime * (0.42 + uBass * 0.35) + i * 0.9);
      float wave = sin(q.x * 2.2 + q.y * 1.7 + uTime * 0.8 + i);
      float ribbon = 0.085 / (abs(wave) + 0.07);
      float weight = 0.3 / i;
      vec3 bandCol = mix(c1, c2, 0.5 + 0.5 * sin(uTime * 0.45 + i * 1.65 + q.x));
      col += bandCol * ribbon * weight * (0.85 + uHigh * 0.5);
    }

    // Center beat aura ring
    float r = length(p);
    float ringRadius = 0.35 + uBass * 0.11;
    float ring = 0.026 / (abs(r - ringRadius) + 0.018);
    vec3 ringCol = mix(uAccent, vec3(0.18, 0.95, 1.0), 0.38 + 0.25 * sin(uTime * 1.1));
    col += ringCol * ring * (0.5 + uBass * 0.5);

    // Subtle soft glow behind cover slot
    float centerGlow = exp(-r * r * 6.2) * (0.24 + uBass * 0.24);
    col += mix(uAccent, uAccent2, 0.4) * centerGlow;

    // Vignette
    float vig = smoothstep(1.25, 0.28, length(fragUv - 0.5) * 1.6);
    col *= (0.42 + 0.58 * vig);

    // Soft tone compression
    col = col / (1.0 + col * 0.42);
    gl_FragColor = vec4(col, 1.0);
  }
`;

export const FluidAuraVisualizer: React.FC<VisualizerProps> = ({
  isPlaying,
  accentHex,
  coverUrl,
  title,
  onHealthy,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const coverFrameRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef({ isPlaying, accentHex, onHealthy });
  const [useFallback, setUseFallback] = useState(false);

  useEffect(() => {
    stateRef.current = { isPlaying, accentHex, onHealthy };
  }, [isPlaying, accentHex, onHealthy]);

  useEffect(() => {
    if (useFallback) return;
    const container = containerRef.current;
    if (!container) return;

    const lowPower = isLowPowerDevice();
    let canvas: HTMLCanvasElement | null = null;
    let gl: WebGLRenderingContext | null = null;
    let vert: WebGLShader | null = null;
    let frag: WebGLShader | null = null;
    let program: WebGLProgram | null = null;
    let buf: WebGLBuffer | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let scheduler: ReturnType<typeof createAfterDrawScheduler> | null = null;
    let disposed = false;
    let contextLost = false;

    const triggerFallback = () => {
      if (disposed) return;
      scheduler?.cancel();
      setUseFallback(true);
    };

    const listeners: {
      onPointerDown?: (e: PointerEvent) => void;
      onPointerMove?: (e: PointerEvent) => void;
      onPointerUp?: () => void;
      onContextLost?: (e: Event) => void;
    } = {};

    try {
      canvas = document.createElement('canvas');
      canvas.style.display = 'block';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.touchAction = 'none';
      container.appendChild(canvas);

      gl = canvas.getContext('webgl', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'default',
      });
      if (!gl) {
        triggerFallback();
        return;
      }

      const handleContextLost = (e: Event) => {
        e.preventDefault();
        contextLost = true;
        triggerFallback();
      };
      listeners.onContextLost = handleContextLost;
      canvas.addEventListener('webglcontextlost', handleContextLost, false);

      const softwareMode = isSoftwareGl(gl);
      // Lower shader resolution scale makes fluid ribbons silkier and ~5x lighter on mobile
      const scale = lowPower || softwareMode ? 0.62 : 0.82;
      const dpr = getSafePixelRatio(softwareMode, lowPower, scale);

      const compileShader = (type: number, source: string) => {
        if (!gl) return null;
        const sh = gl.createShader(type);
        if (!sh) return null;
        gl.shaderSource(sh, source);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          gl.deleteShader(sh);
          return null;
        }
        return sh;
      };

      vert = compileShader(gl.VERTEX_SHADER, VERTEX_SHADER);
      frag = compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
      if (!vert || !frag) {
        triggerFallback();
        return;
      }

      program = gl.createProgram();
      if (!program) {
        triggerFallback();
        return;
      }
      gl.attachShader(program, vert);
      gl.attachShader(program, frag);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        triggerFallback();
        return;
      }
      gl.useProgram(program);

      buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW
      );

      const aPos = gl.getAttribLocation(program, 'aPos');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      const uRes = gl.getUniformLocation(program, 'uRes');
      const uTime = gl.getUniformLocation(program, 'uTime');
      const uBass = gl.getUniformLocation(program, 'uBass');
      const uMid = gl.getUniformLocation(program, 'uMid');
      const uHigh = gl.getUniformLocation(program, 'uHigh');
      const uTouch = gl.getUniformLocation(program, 'uTouch');
      const uTouchActive = gl.getUniformLocation(program, 'uTouchActive');
      const uAccent = gl.getUniformLocation(program, 'uAccent');
      const uAccent2 = gl.getUniformLocation(program, 'uAccent2');

      const handleResize = () => {
        if (!canvas || !gl || disposed || contextLost) return;
        const w = Math.max(1, container.clientWidth);
        const h = Math.max(1, container.clientHeight);
        canvas.width = Math.max(64, Math.floor(w * dpr));
        canvas.height = Math.max(64, Math.floor(h * dpr));
        gl.viewport(0, 0, canvas.width, canvas.height);
      };
      handleResize();

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(handleResize);
        resizeObserver.observe(container);
      }

      let touchX = 0.5;
      let touchY = 0.5;
      let touchTarget = 0;
      let touchActive = 0;

      const updateTouch = (clientX: number, clientY: number) => {
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        touchX = (clientX - rect.left) / rect.width;
        touchY = 1.0 - (clientY - rect.top) / rect.height;
      };

      const onPointerDown = (e: PointerEvent) => {
        updateTouch(e.clientX, e.clientY);
        touchTarget = 1;
      };
      const onPointerMove = (e: PointerEvent) => {
        if (touchTarget > 0 || e.pointerType === 'mouse') {
          updateTouch(e.clientX, e.clientY);
          if (e.buttons > 0 || e.pointerType === 'touch') touchTarget = 1;
        }
      };
      const onPointerUp = () => {
        touchTarget = 0;
      };

      listeners.onPointerDown = onPointerDown;
      listeners.onPointerMove = onPointerMove;
      listeners.onPointerUp = onPointerUp;
      canvas.addEventListener('pointerdown', onPointerDown);
      canvas.addEventListener('pointermove', onPointerMove);
      canvas.addEventListener('pointerup', onPointerUp);
      canvas.addEventListener('pointercancel', onPointerUp);
      canvas.addEventListener('pointerleave', onPointerUp);

      let sBass = 0.04;
      let sMid = 0.04;
      let sHigh = 0.03;
      let simTime = 0;
      let renderedFrames = 0;
      let lastFrame = performance.now();
      let palette = deriveVisualizerPalette(stateRef.current.accentHex);
      let lastAccent = stateRef.current.accentHex;
      scheduler = createAfterDrawScheduler(gl, softwareMode, lowPower ? 32 : 0);

      const tick = () => {
        if (disposed || contextLost || !gl || !canvas) return;
        try {
          const now = performance.now();
          const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
          lastFrame = now;
          const { isPlaying: playing, accentHex: currentAccent } = stateRef.current;

          if (currentAccent !== lastAccent) {
            lastAccent = currentAccent;
            palette = deriveVisualizerPalette(currentAccent);
          }

          simTime += dt * (playing ? 1 : 0.3);
          const levels = webAudioEqualizer.getAudioLevels(playing, now * 0.001);
          const lerpAmt = Math.min(1, dt * 8.5);
          sBass += (levels.bass - sBass) * lerpAmt;
          sMid += (levels.mid - sMid) * lerpAmt;
          sHigh += (levels.high - sHigh) * lerpAmt;
          touchActive += (touchTarget - touchActive) * Math.min(1, dt * 6.0);

          gl.uniform2f(uRes, canvas.width, canvas.height);
          gl.uniform1f(uTime, simTime);
          gl.uniform1f(uBass, sBass);
          gl.uniform1f(uMid, sMid);
          gl.uniform1f(uHigh, sHigh);
          gl.uniform2f(uTouch, touchX, touchY);
          gl.uniform1f(uTouchActive, touchActive);
          gl.uniform3f(uAccent, palette.primary[0], palette.primary[1], palette.primary[2]);
          gl.uniform3f(uAccent2, palette.secondary[0], palette.secondary[1], palette.secondary[2]);

          gl.drawArrays(gl.TRIANGLES, 0, 6);

          if (coverFrameRef.current) {
            const cScale = 1 + sBass * 0.065;
            coverFrameRef.current.style.transform = `scale(${cScale.toFixed(4)})`;
          }

          renderedFrames += 1;
          if (renderedFrames === 3) {
            stateRef.current.onHealthy?.();
          }

          scheduler?.schedule(tick);
        } catch {
          triggerFallback();
        }
      };

      scheduler.schedule(tick);
    } catch {
      triggerFallback();
    }

    return () => {
      disposed = true;
      scheduler?.cancel();
      resizeObserver?.disconnect();
      if (canvas) {
        if (listeners.onContextLost) canvas.removeEventListener('webglcontextlost', listeners.onContextLost);
        if (listeners.onPointerDown) canvas.removeEventListener('pointerdown', listeners.onPointerDown);
        if (listeners.onPointerMove) canvas.removeEventListener('pointermove', listeners.onPointerMove);
        if (listeners.onPointerUp) {
          canvas.removeEventListener('pointerup', listeners.onPointerUp);
          canvas.removeEventListener('pointercancel', listeners.onPointerUp);
          canvas.removeEventListener('pointerleave', listeners.onPointerUp);
        }
      }
      if (gl) {
        try {
          if (buf) gl.deleteBuffer(buf);
          if (program) gl.deleteProgram(program);
          if (vert) gl.deleteShader(vert);
          if (frag) gl.deleteShader(frag);
        } catch {
          // Ignore
        }
        loseRawGlContext(gl);
      }
      if (canvas && canvas.parentNode === container) {
        container.removeChild(canvas);
      }
    };
  }, [useFallback]);

  if (useFallback) {
    return (
      <LiteCanvasVisualizer
        variant="fluid-aura"
        isPlaying={isPlaying}
        accentHex={accentHex}
        coverUrl={coverUrl}
        title={title}
        onHealthy={onHealthy}
      />
    );
  }

  return (
    <div className="relative w-full h-full overflow-hidden rounded-3xl border border-white/10 shadow-2xl bg-[#070816]">
      <div ref={containerRef} className="w-full h-full" />
      {coverUrl && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div
            ref={coverFrameRef}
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
