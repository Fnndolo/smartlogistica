import { useSyncExternalStore } from 'react';

/**
 * Mac, iPhone o iPad: ahi el modificador de los atajos es ⌘, no Ctrl.
 * (iPadOS se presenta como "Macintosh": tambien cuenta, y con teclado usa ⌘.)
 */
export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData;
  const platform = uaData?.platform || navigator.platform || '';
  return /mac|iphone|ipad|ipod/i.test(platform) || /Mac OS X|iPhone|iPad/.test(navigator.userAgent);
}

const noSubscription = () => () => {};

/**
 * Tecla modificadora para MOSTRAR en atajos: "⌘" en Apple, "Ctrl" en el resto.
 * En el servidor (y en la primera pintada) es "Ctrl", lo de la mayoria; React
 * la corrige al hidratar sin error de diferencias.
 */
export function useModKey(): '⌘' | 'Ctrl' {
  return useSyncExternalStore(
    noSubscription,
    () => (isApplePlatform() ? '⌘' : 'Ctrl'),
    () => 'Ctrl',
  );
}

/** "⌘K" en Apple, "Ctrl+K" en Windows/Linux/Android. */
export function shortcutLabel(mod: '⌘' | 'Ctrl', key: string): string {
  return mod === '⌘' ? `⌘${key}` : `Ctrl+${key}`;
}
