import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

/**
 * Enter "de enviar": sin Shift y SIN una composicion en curso.
 *
 * Mientras se compone un acento con tecla muerta (´ y luego e, como en el
 * teclado de Mac), o se escribe con dictado o un IME, Enter CONFIRMA lo que se
 * esta componiendo: si enviara, el mensaje saldria cortado o con un ´ suelto.
 * Safari entrega ese Enter con `isComposing` en false pero `keyCode` 229, por
 * eso se miran las dos cosas.
 */
export function isSendEnter(e: ReactKeyboardEvent | KeyboardEvent): boolean {
  if (e.key !== 'Enter' || e.shiftKey) return false;
  const native = 'nativeEvent' in e ? e.nativeEvent : e;
  return !native.isComposing && native.keyCode !== 229;
}
