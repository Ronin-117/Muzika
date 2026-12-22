import React from 'react';
import { VisualizerProps } from './visualizerUtils';
import { HoloCoreVisualizer } from './HoloCoreVisualizer';
import { FluidAuraVisualizer } from './FluidAuraVisualizer';
import { KineticSilkVisualizer } from './KineticSilkVisualizer';

export type VisualizerMode = 'vinyl' | 'holo-core' | 'fluid-aura' | 'kinetic-silk';

export interface VisualizerOption {
  id: VisualizerMode;
  label: string;
  hint?: string;
  component?: React.FC<VisualizerProps>;
}

/**
 * Central visualizer registry.
 * Add new visualizers here to automatically include them in the player cycle toggle.
 */
export const VISUALIZER_OPTIONS: VisualizerOption[] = [
  {
    id: 'vinyl',
    label: 'Vinyl Disc',
  },
  {
    id: 'holo-core',
    label: 'Holo Core',
    hint: 'Drag to orbit 3D core',
    component: HoloCoreVisualizer,
  },
  {
    id: 'fluid-aura',
    label: 'Fluid Aura',
    hint: 'Touch to ripple aura',
    component: FluidAuraVisualizer,
  },
  {
    id: 'kinetic-silk',
    label: 'Kinetic Silk',
    hint: 'Press & swipe silk',
    component: KineticSilkVisualizer,
  },
];

const STORAGE_KEY = 'muzika_player_visualizer_v1';

export function loadVisualizerMode(): VisualizerMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) as VisualizerMode | null;
    if (saved && VISUALIZER_OPTIONS.some((o) => o.id === saved)) {
      return saved;
    }
  } catch {
    // Ignore storage errors
  }
  return 'vinyl';
}

export function saveVisualizerMode(mode: VisualizerMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

export function getNextVisualizerMode(current: VisualizerMode): VisualizerMode {
  const idx = VISUALIZER_OPTIONS.findIndex((o) => o.id === current);
  const nextIdx = (idx + 1) % VISUALIZER_OPTIONS.length;
  return VISUALIZER_OPTIONS[nextIdx].id;
}

export function getVisualizerOption(mode: VisualizerMode): VisualizerOption {
  return VISUALIZER_OPTIONS.find((o) => o.id === mode) || VISUALIZER_OPTIONS[0];
}
