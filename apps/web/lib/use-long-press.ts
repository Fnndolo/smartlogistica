import { type TouchEvent, useEffect, useRef } from 'react';

/** Igual que el chat interno: lo bastante corto para no esperar, sin pisar el toque. */
export const LONG_PRESS_MS = 420;
const MOVE_TOLERANCE_PX = 10;

export interface PressPoint {
  clientX: number;
  clientY: number;
}

/**
 * Mantener presionado con el dedo (celular o tablet).
 *
 * Hace falta porque Safari en iPhone NO dispara `contextmenu` al mantener
 * presionado (Android si): lo que solo se abria con clic derecho no existia en
 * iPhone, ni existiria en una app de iOS (usa el mismo motor). Devuelve
 * handlers TACTILES para poner en el elemento; el mouse no los activa, asi que
 * en computador todo sigue igual.
 *
 * Si el dedo se mueve (scroll) no cuenta. Al soltar despues de que se disparo,
 * se cancela el toque sintetico, que si no caeria sobre lo que se acaba de
 * abrir (p. ej. el fondo que cierra el menu).
 */
export function useLongPress(
  onLongPress: (point: PressPoint) => void,
  enabled = true,
): {
  onTouchStart?: (e: TouchEvent) => void;
  onTouchMove?: (e: TouchEvent) => void;
  onTouchEnd?: (e: TouchEvent) => void;
  onTouchCancel?: () => void;
} {
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  const state = useRef<{
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout> | null;
    fired: boolean;
  }>({ x: 0, y: 0, timer: null, fired: false });

  const cancel = (): void => {
    if (state.current.timer) {
      clearTimeout(state.current.timer);
      state.current.timer = null;
    }
  };
  useEffect(() => cancel, []);

  if (!enabled) return {};
  return {
    onTouchStart: (e) => {
      cancel();
      state.current.fired = false;
      const t = e.touches[0];
      if (!t || e.touches.length > 1) return; // dos dedos = zoom/gesto, no long-press
      state.current.x = t.clientX;
      state.current.y = t.clientY;
      state.current.timer = setTimeout(() => {
        state.current.timer = null;
        state.current.fired = true;
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) navigator.vibrate?.(35);
        callback.current({ clientX: state.current.x, clientY: state.current.y });
      }, LONG_PRESS_MS);
    },
    onTouchMove: (e) => {
      const t = e.touches[0];
      if (!t) return;
      if (
        Math.abs(t.clientX - state.current.x) > MOVE_TOLERANCE_PX ||
        Math.abs(t.clientY - state.current.y) > MOVE_TOLERANCE_PX
      ) {
        cancel();
      }
    },
    onTouchEnd: (e) => {
      cancel();
      if (state.current.fired && e.cancelable) e.preventDefault();
    },
    onTouchCancel: cancel,
  };
}
