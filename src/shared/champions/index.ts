import type { ChampionId } from '../types.js';
import { CHO_GATH_CONFIG } from './chogath.js';
import { DR_MUNDO_CONFIG } from './drmundo.js';
import type { ChampionConfig } from './types.js';
import { VEL_KOZ_CONFIG } from './velkoz.js';

export const DEFAULT_CHAMPION_ID: ChampionId = 'drmundo';

export const CHAMPION_REGISTRY: Record<ChampionId, ChampionConfig> = {
  drmundo: DR_MUNDO_CONFIG,
  chogath: CHO_GATH_CONFIG,
  velkoz: VEL_KOZ_CONFIG
};

export const CHAMPION_LIST: readonly ChampionConfig[] = Object.values(CHAMPION_REGISTRY);

export function isValidChampionId(value: unknown): value is ChampionId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CHAMPION_REGISTRY, value);
}

export function normalizeChampionId(value: unknown, fallback: ChampionId = DEFAULT_CHAMPION_ID): ChampionId {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (isValidChampionId(normalized)) {
      return normalized;
    }
  }
  return fallback;
}

export function getChampionConfig(championId?: ChampionId | string | null): ChampionConfig {
  return CHAMPION_REGISTRY[normalizeChampionId(championId)];
}
