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

const CORE_VERTEX_SHADER = `
  uniform float uTime;
  uniform float uBass;
  uniform float uMid;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vDisp;

  float calcDisp(vec3 p) {
    float f = 2.2 + uMid * 1.25;
    float w1 = sin(p.x * f + uTime * 2.0) * cos(p.y * f - uTime * 1.6) * sin(p.z * f + uTime * 1.2);
    float w2 = sin(p.y * 4.6 - uTime * 3.0) * cos(p.z * 4.2 + uTime * 2.3) * 0.32;
    return (w1 + w2) * (0.12 + uBass * 0.52);
  }

  void main() {
    float d = calcDisp(position);
    vDisp = d;
    vec3 newPos = position + normal * d;

    float e = 0.035;
    vec3 upRef = abs(normal.y) > 0.9 ? vec3(1.0, 0.0, 0.1) : vec3(0.0, 1.0, 0.1);
    vec3 t1 = normalize(cross(normal, upRef) + vec3(0.0001));
    vec3 t2 = normalize(cross(normal, t1) + vec3(0.0001));
    vec3 p1 = (position + t1 * e) + normal * calcDisp(position + t1 * e);
    vec3 p2 = (position + t2 * e) + normal * calcDisp(position + t2 * e);
    vec3 cn = cross(p1 - newPos, p2 - newPos);
    vec3 displacedNormal = length(cn) > 0.00001 ? normalize(cn) : normal;
    if (dot(displacedNormal, normal) < 0.0) displacedNormal = -displacedNormal;

    vNormal = normalize(normalMatrix * displacedNormal + vec3(0.0001));
    vec4 mvPos = modelViewMatrix * vec4(newPos, 1.0);
    vViewPos = -mvPos.xyz;
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CORE_FRAGMENT_SHADER = `
  precision mediump float;
  uniform float uTime;
  uniform float uBass;
  uniform float uHigh;
  uniform vec3 uAccent;
  uniform vec3 uAccent2;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vDisp;

  vec3 palette(float t) {
    vec3 a = vec3(0.5);
    vec3 b = vec3(0.5);
    vec3 c = vec3(1.0);
    vec3 d = vec3(0.05, 0.35, 0.65);
    return a + b * cos(6.28318 * (c * t + d));
  }

  void main() {
    vec3 n = normalize(vNormal + vec3(0.0001));
    vec3 v = normalize(vViewPos + vec3(0.0001));
    float ndv = clamp(1.0 - clamp(dot(n, v), 0.0, 1.0), 0.0, 1.0);
    float fresnel = pow(ndv, 2.2);
    vec3 lightDir = normalize(vec3(1.0, 1.2, 1.5));
    float rdv = clamp(dot(reflect(-lightDir, n), v), 0.0, 1.0);
    float spec = pow(rdv, 20.0);

    vec3 irid = palette(vDisp * 1.8 + uTime * 0.12 + uBass * 0.4);
    vec3 themeTint = mix(uAccent, uAccent2, 0.5 + 0.5 * sin(uTime * 0.8 + vDisp * 3.0));
    vec3 baseCol = mix(irid, themeTint, 0.36);

    vec3 holoRim = mix(vec3(0.0, 0.95, 1.0), vec3(1.0, 0.15, 0.65), 0.5 + 0.5 * sin(uTime));
    vec3 rimCol = mix(holoRim, mix(uAccent, uAccent2, 0.5 + 0.5 * cos(uTime * 0.7)), 0.44);

    vec3 col = baseCol * 0.48 + rimCol * fresnel * (1.25 + uHigh * 1.15) + vec3(1.0) * spec * 0.8;
    gl_FragColor = vec4(col, 1.0);
  }
`;

const HALO_VERTEX_SHADER = `
  attribute float aAngle;
  attribute float aRadius;
  attribute float aHeight;
  attribute float aSize;
  uniform float uTime;
  uniform float uBass;
  uniform float uMid;
  uniform float uPixelRatio;
  varying float vGlow;

  void main() {
    float angle = aAngle + uTime * (0.18 + uMid * 0.24);
    float wave = sin(aAngle * 6.0 - uTime * 2.1) * (0.13 + uBass * 0.4);
    float rad = aRadius + uBass * 0.34 + sin(aAngle * 3.0 + uTime * 1.3) * 0.08;
    vec3 pos = vec3(cos(angle) * rad, aHeight + wave, sin(angle) * rad);
    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mvPos;
    float sizeScale = 1.0 + uBass * 0.55 + 0.22 * sin(aAngle * 8.0 + uTime * 2.8);
    gl_PointSize = clamp(aSize * sizeScale * uPixelRatio * (5.6 / max(1.0, -mvPos.z)), 2.0, 14.0);
    vGlow = 0.5 + 0.5 * sin(aAngle * 4.0 + uTime * 1.8);
  }
`;

const HALO_FRAGMENT_SHADER = `
  precision mediump float;
  uniform vec3 uAccent;
  uniform vec3 uAccent2;
  uniform float uHigh;
  varying float vGlow;

  void main() {
    float d = length(gl_PointCoord - vec2(0.5));
    if (d > 0.5) discard;
    float alpha = pow(clamp(1.0 - d * 2.0, 0.0, 1.0), 2.0);
    vec3 col = mix(vec3(0.0, 0.92, 1.0), mix(uAccent, uAccent2, vGlow), 0.52);
    gl_FragColor = vec4(col * (1.0 + uHigh * 0.55), alpha * 0.85);
  }
`;

export const HoloCoreVisualizer: React.FC<VisualizerProps> = ({
  isPlaying,
  accentHex,
  onHealthy,
  onError,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef({ isPlaying, accentHex, onHealthy, onError });
  const [useFallback, setUseFallback] = useState(false);

  useEffect(() => {
    stateRef.current = { isPlaying, accentHex, onHealthy, onError };
  }, [isPlaying, accentHex, onHealthy, onError]);

  useEffect(() => {
    if (useFallback) return;
    const container = containerRef.current;
    if (!container) return;

    const lowPower = isLowPowerDevice();
    let renderer: THREE.WebGLRenderer | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let scheduler: ReturnType<typeof createAfterDrawScheduler> | null = null;
    let coreGeo: THREE.BufferGeometry | null = null;
    let coreMat: THREE.ShaderMaterial | null = null;
    let cageGeo: THREE.BufferGeometry | null = null;
    let cageMat: THREE.MeshBasicMaterial | null = null;
    let haloGeo: THREE.BufferGeometry | null = null;
    let haloMat: THREE.ShaderMaterial | null = null;
    let dom: HTMLCanvasElement | null = null;
    let contextLost = false;
    let disposed = false;

    const triggerFallback = () => {
      if (disposed) return;
      scheduler?.cancel();
      setUseFallback(true);
    };

    const onPointerDownRef: { fn: ((e: PointerEvent) => void) | null } = { fn: null };
    const onPointerMoveRef: { fn: ((e: PointerEvent) => void) | null } = { fn: null };
    const onPointerUpRef: { fn: ((e: PointerEvent) => void) | null } = { fn: null };
    const onContextLostRef: { fn: ((e: Event) => void) | null } = { fn: null };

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
      onContextLostRef.fn = handleContextLost;
      dom.addEventListener('webglcontextlost', handleContextLost, false);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 50);
      camera.position.z = 5.4;

      const root = new THREE.Group();
      scene.add(root);

      const initialPalette = deriveVisualizerPalette(stateRef.current.accentHex);

      const coreUniforms = {
        uTime: { value: 0 },
        uBass: { value: 0.05 },
        uMid: { value: 0.05 },
        uHigh: { value: 0.05 },
        uAccent: { value: new THREE.Color(...initialPalette.primary) },
        uAccent2: { value: new THREE.Color(...initialPalette.secondary) },
      };

      // Lightweight detail count for smooth mobile performance
      const coreDetail = lowPower || softwareMode ? 2 : 3;
      coreGeo = new THREE.IcosahedronGeometry(1.32, coreDetail);
      coreMat = new THREE.ShaderMaterial({
        uniforms: coreUniforms,
        vertexShader: CORE_VERTEX_SHADER,
        fragmentShader: CORE_FRAGMENT_SHADER,
      });
      const core = new THREE.Mesh(coreGeo, coreMat);
      root.add(core);

      // Outer Wireframe Geodesic Cage
      cageGeo = new THREE.IcosahedronGeometry(1.88, 1);
      cageMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(...initialPalette.primary).lerp(new THREE.Color(0x00f5d4), 0.42),
        wireframe: true,
        transparent: true,
        opacity: 0.24,
      });
      const cage = new THREE.Mesh(cageGeo, cageMat);
      root.add(cage);

      // Lightweight Orbital Frequency Halo Particles
      const particleCount = lowPower || softwareMode ? 220 : 380;
      const positions = new Float32Array(particleCount * 3);
      const angles = new Float32Array(particleCount);
      const radii = new Float32Array(particleCount);
      const heights = new Float32Array(particleCount);
      const sizes = new Float32Array(particleCount);

      for (let i = 0; i < particleCount; i++) {
        const t = i / particleCount;
        const angle = t * Math.PI * 10 + (i % 7) * 0.25;
        const radius = 2.04 + (Math.sin(i * 12.9898) * 0.5 + 0.5) * 0.92;
        const height = ((i % 23) / 23 - 0.5) * 1.1;
        angles[i] = angle;
        radii[i] = radius;
        heights[i] = height;
        sizes[i] = 2.8 + (Math.cos(i * 7.23) * 0.5 + 0.5) * 3.6;
        positions[i * 3] = Math.cos(angle) * radius;
        positions[i * 3 + 1] = height;
        positions[i * 3 + 2] = Math.sin(angle) * radius;
      }

      haloGeo = new THREE.BufferGeometry();
      haloGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      haloGeo.setAttribute('aAngle', new THREE.BufferAttribute(angles, 1));
      haloGeo.setAttribute('aRadius', new THREE.BufferAttribute(radii, 1));
      haloGeo.setAttribute('aHeight', new THREE.BufferAttribute(heights, 1));
      haloGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));

      const haloUniforms = {
        uTime: { value: 0 },
        uBass: { value: 0.05 },
        uMid: { value: 0.05 },
        uHigh: { value: 0.05 },
        uPixelRatio: { value: pixelRatio },
        uAccent: { value: new THREE.Color(...initialPalette.primary) },
        uAccent2: { value: new THREE.Color(...initialPalette.secondary) },
      };

      haloMat = new THREE.ShaderMaterial({
        uniforms: haloUniforms,
        vertexShader: HALO_VERTEX_SHADER,
        fragmentShader: HALO_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });

      const halo = new THREE.Points(haloGeo, haloMat);
      halo.rotation.x = 0.34;
      halo.rotation.z = -0.18;
      root.add(halo);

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

      let isDragging = false;
      let lastX = 0;
      let lastY = 0;
      let rotX = 0.18;
      let rotY = 0;
      let velX = 0;
      let velY = 0.004;

      const onPointerDown = (e: PointerEvent) => {
        isDragging = true;
        lastX = e.clientX;
        lastY = e.clientY;
        try {
          dom?.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
      };
      const onPointerMove = (e: PointerEvent) => {
        if (!isDragging) return;
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        velY = dx * 0.0075;
        velX = dy * 0.0075;
        rotY += velY;
        rotX = Math.max(-1.15, Math.min(1.15, rotX + velX));
      };
      const onPointerUp = (e: PointerEvent) => {
        isDragging = false;
        try {
          dom?.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
      };

      onPointerDownRef.fn = onPointerDown;
      onPointerMoveRef.fn = onPointerMove;
      onPointerUpRef.fn = onPointerUp;
      dom.addEventListener('pointerdown', onPointerDown);
      dom.addEventListener('pointermove', onPointerMove);
      dom.addEventListener('pointerup', onPointerUp);
      dom.addEventListener('pointercancel', onPointerUp);

      let lastAccent = stateRef.current.accentHex;
      let sBass = 0.04;
      let sMid = 0.04;
      let sHigh = 0.03;
      let simTime = 0;
      let lastFrame = performance.now();
      let renderedFrames = 0;
      const cyanRef = new THREE.Color(0x00f5d4);
      scheduler = createAfterDrawScheduler(gl, softwareMode, lowPower ? 32 : 0);

      const tick = () => {
        if (disposed || contextLost || !renderer || !cageMat) return;
        try {
          const now = performance.now();
          const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
          lastFrame = now;
          const { isPlaying: playing, accentHex: currentAccent } = stateRef.current;

          if (currentAccent !== lastAccent) {
            lastAccent = currentAccent;
            const p = deriveVisualizerPalette(currentAccent);
            coreUniforms.uAccent.value.setRGB(...p.primary);
            coreUniforms.uAccent2.value.setRGB(...p.secondary);
            haloUniforms.uAccent.value.setRGB(...p.primary);
            haloUniforms.uAccent2.value.setRGB(...p.secondary);
            cageMat.color.setRGB(...p.primary).lerp(cyanRef, 0.42);
          }

          simTime += dt * (playing ? 1 : 0.35);
          const levels = webAudioEqualizer.getAudioLevels(playing, now * 0.001);
          const lerpAmt = Math.min(1, dt * 8.5);
          sBass += (levels.bass - sBass) * lerpAmt;
          sMid += (levels.mid - sMid) * lerpAmt;
          sHigh += (levels.high - sHigh) * lerpAmt;

          coreUniforms.uTime.value = simTime;
          coreUniforms.uBass.value = sBass;
          coreUniforms.uMid.value = sMid;
          coreUniforms.uHigh.value = sHigh;

          haloUniforms.uTime.value = simTime;
          haloUniforms.uBass.value = sBass;
          haloUniforms.uMid.value = sMid;
          haloUniforms.uHigh.value = sHigh;

          const cageScale = 1 + sBass * 0.14;
          cage.scale.set(cageScale, cageScale, cageScale);
          cage.rotation.y += dt * (0.22 + sMid * 0.45);
          cage.rotation.x -= dt * (0.1 + sHigh * 0.2);
          cageMat.opacity = 0.18 + sHigh * 0.28;

          if (!isDragging) {
            rotY += velY + dt * (playing ? 0.22 : 0.08);
            rotX += velX;
            rotX = Math.max(-1.05, Math.min(1.05, rotX));
            velX *= 0.92;
            velY *= 0.92;
          }

          root.rotation.x = rotX;
          root.rotation.y = rotY;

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
        if (onContextLostRef.fn) dom.removeEventListener('webglcontextlost', onContextLostRef.fn);
        if (onPointerDownRef.fn) dom.removeEventListener('pointerdown', onPointerDownRef.fn);
        if (onPointerMoveRef.fn) dom.removeEventListener('pointermove', onPointerMoveRef.fn);
        if (onPointerUpRef.fn) {
          dom.removeEventListener('pointerup', onPointerUpRef.fn);
          dom.removeEventListener('pointercancel', onPointerUpRef.fn);
        }
      }
      coreGeo?.dispose();
      coreMat?.dispose();
      cageGeo?.dispose();
      cageMat?.dispose();
      haloGeo?.dispose();
      haloMat?.dispose();
      disposeRendererSafely(renderer);
      if (dom && dom.parentNode === container) {
        container.removeChild(dom);
      }
    };
  }, [useFallback]);

  if (useFallback) {
    return (
      <LiteCanvasVisualizer
        variant="holo-core"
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
          'radial-gradient(circle at 50% 48%, rgba(20, 24, 54, 0.94) 0%, rgba(5, 6, 14, 0.98) 100%)',
      }}
    >
      <div ref={containerRef} className="w-full h-full" />
    </div>
  );
};
