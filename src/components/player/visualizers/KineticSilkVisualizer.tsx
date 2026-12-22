import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { webAudioEqualizer } from '../../../utils/webAudioEqualizer';
import {
  VisualizerProps,
  createAfterDrawScheduler,
  deriveVisualizerPalette,
  disposeRendererSafely,
  getSafePixelRatio,
  isLowPowerDevice,
  isSoftwareGl,
} from './visualizerUtils';
import { LiteCanvasVisualizer } from './LiteCanvasVisualizer';

const SILK_VERTEX_SHADER = `
  uniform float uTime;
  uniform float uBass;
  uniform float uMid;
  uniform float uHigh;
  uniform vec2 uTouch;
  uniform float uTouchActive;
  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vElevation;

  float silkHeight(vec2 p, vec2 uvCoord) {
    float swell = sin(p.x * 0.62 - uTime * 1.4 + p.y * 0.25) * (0.46 + uBass * 1.15);
    float fold = sin((p.x * 0.85 + p.y * 1.15) - uTime * 1.85) * (0.22 + uMid * 0.58);
    float shimmer = sin(p.x * 2.7 - p.y * 2.3 + uTime * 3.5) * (0.04 + uHigh * 0.2);

    float d = length(uvCoord - uTouch);
    float depress = -exp(-d * d * 26.0) * 0.95 * uTouchActive;
    float ripple = sin(d * 30.0 - uTime * 8.5) * exp(-d * 4.5) * 0.24 * uTouchActive;

    return swell + fold + shimmer + depress + ripple;
  }

  void main() {
    vUv = uv;
    float h = silkHeight(position.xy, uv);
    vElevation = h;

    float e = 0.1;
    float hx = silkHeight(position.xy + vec2(e, 0.0), uv + vec2(e / 16.0, 0.0));
    float hy = silkHeight(position.xy + vec2(0.0, e), uv + vec2(0.0, e / 12.0));
    vec3 displacedNormal = normalize(vec3(-(hx - h) / e, -(hy - h) / e, 1.0) + vec3(0.0001));

    vec3 newPos = position + vec3(0.0, 0.0, h);
    vNormal = normalize(normalMatrix * displacedNormal + vec3(0.0001));
    vec4 mvPos = modelViewMatrix * vec4(newPos, 1.0);
    vViewPos = -mvPos.xyz;
    gl_Position = projectionMatrix * mvPos;
  }
`;

const SILK_FRAGMENT_SHADER = `
  precision mediump float;
  uniform float uTime;
  uniform float uBass;
  uniform float uHigh;
  uniform vec3 uAccent;
  uniform vec3 uAccent2;
  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vElevation;

  void main() {
    vec3 n = normalize(vNormal + vec3(0.0001));
    vec3 v = normalize(vViewPos + vec3(0.0001));

    vec3 keyDir = normalize(vec3(-0.75, 0.9, 1.1));
    vec3 fillDir = normalize(vec3(0.9, -0.5, 0.8));

    float diffKey = clamp(dot(n, keyDir), 0.0, 1.0);
    float diffFill = clamp(dot(n, fillDir), 0.0, 1.0);

    vec3 halfKey = normalize(keyDir + v + vec3(0.0001));
    vec3 halfFill = normalize(fillDir + v + vec3(0.0001));
    float specKey = pow(clamp(dot(n, halfKey), 0.0, 1.0), 28.0);
    float specFill = pow(clamp(dot(n, halfFill), 0.0, 1.0), 18.0);
    float fresnel = pow(clamp(1.0 - clamp(dot(n, v), 0.0, 1.0), 0.0, 1.0), 2.6);

    float weaveX = sin(vUv.x * 140.0) * 0.5 + 0.5;
    float weaveY = sin(vUv.y * 105.0) * 0.5 + 0.5;
    float weave = 0.94 + 0.06 * (weaveX * 0.6 + weaveY * 0.4);

    vec3 deepBase = vec3(0.045, 0.048, 0.095);
    vec3 crestCol = mix(uAccent, uAccent2, 0.5 + 0.5 * sin(uTime * 0.5 + vElevation * 1.4));
    float crestMask = smoothstep(-0.7, 1.2, vElevation);

    vec3 col = deepBase * weave;
    col += mix(uAccent * 0.42, crestCol * 0.68, crestMask) * (diffKey * 0.72 + diffFill * 0.34) * weave;
    col += mix(vec3(1.0), uAccent, 0.25) * specKey * (0.9 + uHigh * 0.5);
    col += mix(uAccent2, vec3(0.65, 0.88, 1.0), 0.4) * specFill * (0.46 + uBass * 0.36);
    col += mix(uAccent, uAccent2, 0.5 + 0.5 * vUv.x) * fresnel * (0.6 + uHigh * 0.45);

    float edgeFade = smoothstep(0.0, 0.14, vUv.x) * smoothstep(1.0, 0.86, vUv.x)
                   * smoothstep(0.0, 0.16, vUv.y) * smoothstep(1.0, 0.84, vUv.y);
    col *= (0.35 + 0.65 * edgeFade);

    gl_FragColor = vec4(col, 1.0);
  }
`;

export const KineticSilkVisualizer: React.FC<VisualizerProps> = ({
  isPlaying,
  accentHex,
  onHealthy,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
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
    let renderer: THREE.WebGLRenderer | null = null;
    let geo: THREE.BufferGeometry | null = null;
    let mat: THREE.ShaderMaterial | null = null;
    let dom: HTMLCanvasElement | null = null;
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
      renderer = new THREE.WebGLRenderer({
        antialias: !lowPower,
        alpha: true,
        powerPreference: 'default',
        depth: true,
        stencil: false,
      });

      const gl = renderer.getContext();
      if (!gl) {
        triggerFallback();
        return;
      }

      const softwareMode = isSoftwareGl(gl);
      const pixelRatio = getSafePixelRatio(softwareMode, lowPower, 1);

      renderer.setPixelRatio(pixelRatio);
      renderer.setClearColor(0x000000, 0);
      dom = renderer.domElement;
      dom.style.display = 'block';
      dom.style.width = '100%';
      dom.style.height = '100%';
      dom.style.touchAction = 'none';
      container.appendChild(dom);

      const handleContextLost = (e: Event) => {
        e.preventDefault();
        contextLost = true;
        triggerFallback();
      };
      listeners.onContextLost = handleContextLost;
      dom.addEventListener('webglcontextlost', handleContextLost, false);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 50);
      camera.position.set(0, 0.4, 8.2);

      const palette = deriveVisualizerPalette(stateRef.current.accentHex);

      const uniforms = {
        uTime: { value: 0 },
        uBass: { value: 0.05 },
        uMid: { value: 0.05 },
        uHigh: { value: 0.05 },
        uTouch: { value: new THREE.Vector2(0.5, 0.5) },
        uTouchActive: { value: 0 },
        uAccent: { value: new THREE.Color(...palette.primary) },
        uAccent2: { value: new THREE.Color(...palette.secondary) },
      };

      const segX = lowPower || softwareMode ? 32 : 52;
      const segY = lowPower || softwareMode ? 24 : 36;
      geo = new THREE.PlaneGeometry(16, 12, segX, segY);
      mat = new THREE.ShaderMaterial({
        uniforms,
        vertexShader: SILK_VERTEX_SHADER,
        fragmentShader: SILK_FRAGMENT_SHADER,
        side: THREE.DoubleSide,
      });
      const silk = new THREE.Mesh(geo, mat);
      silk.rotation.x = -0.82;
      silk.rotation.z = 0.38;
      scene.add(silk);

      const handleResize = () => {
        if (!renderer || disposed || contextLost) return;
        const w = Math.max(1, container.clientWidth);
        const h = Math.max(1, container.clientHeight);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h, false);
      };
      handleResize();

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(handleResize);
        resizeObserver.observe(container);
      }

      let touchTarget = 0;
      let touchActive = 0;
      let tiltX = 0;
      let tiltY = 0;
      let targetTiltX = 0;
      let targetTiltY = 0;

      const updatePointer = (clientX: number, clientY: number) => {
        if (!dom) return;
        const rect = dom.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const nx = (clientX - rect.left) / rect.width;
        const ny = 1.0 - (clientY - rect.top) / rect.height;
        uniforms.uTouch.value.set(nx, ny);
        targetTiltY = (nx - 0.5) * 0.24;
        targetTiltX = (0.5 - ny) * 0.2;
      };

      const onPointerDown = (e: PointerEvent) => {
        updatePointer(e.clientX, e.clientY);
        touchTarget = 1;
      };
      const onPointerMove = (e: PointerEvent) => {
        updatePointer(e.clientX, e.clientY);
        if (e.buttons > 0 || e.pointerType === 'touch') {
          touchTarget = 1;
        }
      };
      const onPointerUp = () => {
        touchTarget = 0;
        targetTiltX = 0;
        targetTiltY = 0;
      };

      listeners.onPointerDown = onPointerDown;
      listeners.onPointerMove = onPointerMove;
      listeners.onPointerUp = onPointerUp;
      dom.addEventListener('pointerdown', onPointerDown);
      dom.addEventListener('pointermove', onPointerMove);
      dom.addEventListener('pointerup', onPointerUp);
      dom.addEventListener('pointercancel', onPointerUp);
      dom.addEventListener('pointerleave', onPointerUp);

      let lastAccent = stateRef.current.accentHex;
      let sBass = 0.04;
      let sMid = 0.04;
      let sHigh = 0.03;
      let simTime = 0;
      let renderedFrames = 0;
      let lastFrame = performance.now();
      scheduler = createAfterDrawScheduler(gl, softwareMode, lowPower ? 32 : 0);

      const tick = () => {
        if (disposed || contextLost || !renderer) return;
        try {
          const now = performance.now();
          const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
          lastFrame = now;
          const { isPlaying: playing, accentHex: currentAccent } = stateRef.current;

          if (currentAccent !== lastAccent) {
            lastAccent = currentAccent;
            const p = deriveVisualizerPalette(currentAccent);
            uniforms.uAccent.value.setRGB(...p.primary);
            uniforms.uAccent2.value.setRGB(...p.secondary);
          }

          simTime += dt * (playing ? 1 : 0.3);
          const levels = webAudioEqualizer.getAudioLevels(playing, now * 0.001);
          const lerpAmt = Math.min(1, dt * 8.0);
          sBass += (levels.bass - sBass) * lerpAmt;
          sMid += (levels.mid - sMid) * lerpAmt;
          sHigh += (levels.high - sHigh) * lerpAmt;
          touchActive += (touchTarget - touchActive) * Math.min(1, dt * 6.5);
          tiltX += (targetTiltX - tiltX) * Math.min(1, dt * 4.5);
          tiltY += (targetTiltY - tiltY) * Math.min(1, dt * 4.5);

          uniforms.uTime.value = simTime;
          uniforms.uBass.value = sBass;
          uniforms.uMid.value = sMid;
          uniforms.uHigh.value = sHigh;
          uniforms.uTouchActive.value = touchActive;

          silk.rotation.x = -0.82 + tiltX;
          silk.rotation.z = 0.38 + tiltY;

          renderer.render(scene, camera);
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
      if (dom) {
        if (listeners.onContextLost) dom.removeEventListener('webglcontextlost', listeners.onContextLost);
        if (listeners.onPointerDown) dom.removeEventListener('pointerdown', listeners.onPointerDown);
        if (listeners.onPointerMove) dom.removeEventListener('pointermove', listeners.onPointerMove);
        if (listeners.onPointerUp) {
          dom.removeEventListener('pointerup', listeners.onPointerUp);
          dom.removeEventListener('pointercancel', listeners.onPointerUp);
          dom.removeEventListener('pointerleave', listeners.onPointerUp);
        }
      }
      geo?.dispose();
      mat?.dispose();
      disposeRendererSafely(renderer);
      if (dom && dom.parentNode === container) {
        container.removeChild(dom);
      }
    };
  }, [useFallback]);

  if (useFallback) {
    return (
      <LiteCanvasVisualizer
        variant="kinetic-silk"
        isPlaying={isPlaying}
        accentHex={accentHex}
        onHealthy={onHealthy}
      />
    );
  }

  return (
    <div
      className="relative w-full h-full overflow-hidden rounded-3xl border border-white/10 shadow-2xl"
      style={{
        background:
          'radial-gradient(circle at 50% 45%, rgba(16, 18, 34, 0.96) 0%, rgba(5, 6, 12, 0.99) 100%)',
      }}
    >
      <div ref={containerRef} className="w-full h-full" />
    </div>
  );
};
