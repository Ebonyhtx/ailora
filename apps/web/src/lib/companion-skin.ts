import { useSyncExternalStore } from 'react';

export type CompanionSkinId = 'classic' | 'bun' | 'glasses' | 'long' | 'winter';

export const COMPANION_SKIN_IDS: readonly CompanionSkinId[] = [
  'classic',
  'bun',
  'glasses',
  'long',
  'winter',
] as const;

export const COMPANION_SKIN_PREVIEW_SRC: Readonly<Record<CompanionSkinId, string>> = {
  classic: '/assets/companion/ailora-idle-poster.jpg',
  bun: '/assets/companion/alt-bun.webp',
  glasses: '/assets/companion/alt-glasses.webp',
  long: '/assets/companion/alt-long.webp',
  winter: '/assets/companion/alt-winter.webp',
};

const STORAGE_KEY = 'ailora_companion_skin';
const VALID_SKINS = new Set<string>(COMPANION_SKIN_IDS);
const listeners = new Set<() => void>();

function readStoredSkin(): CompanionSkinId {
  if (typeof window === 'undefined') return 'classic';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw && VALID_SKINS.has(raw) ? (raw as CompanionSkinId) : 'classic';
  } catch {
    return 'classic';
  }
}

let cachedSkin: CompanionSkinId | null = null;
let storageListenerAttached = false;

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  const next = readStoredSkin();
  if (cachedSkin === next) return;
  cachedSkin = next;
  for (const listener of listeners) listener();
}

function getSnapshot(): CompanionSkinId {
  if (cachedSkin === null) cachedSkin = readStoredSkin();
  return cachedSkin;
}

function getServerSnapshot(): CompanionSkinId {
  return 'classic';
}

function subscribe(listener: () => void): () => void {
  if (typeof window !== 'undefined' && !storageListenerAttached) {
    window.addEventListener('storage', handleStorageEvent);
    storageListenerAttached = true;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== 'undefined' && storageListenerAttached) {
      window.removeEventListener('storage', handleStorageEvent);
      storageListenerAttached = false;
      cachedSkin = null;
    }
  };
}

export function setCompanionSkin(skin: CompanionSkinId): void {
  cachedSkin = skin;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, skin);
    } catch {
      // Storage quota or privacy mode: keep in-memory selection for this session.
    }
  }
  for (const listener of listeners) listener();
}

export function useCompanionSkin(): CompanionSkinId {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
