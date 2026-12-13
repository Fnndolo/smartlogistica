'use client';

import { Megaphone } from 'lucide-react';
import type { MemberSummary } from '@smartlogistica/shared';

import { cn } from '@/lib/utils';

import { initialsOf, mentionName, splitMentions } from './mention-utils';

/**
 * Pinta el cuerpo de un mensaje resaltando las menciones como chips, estilo
 * Google Chat: @David Castro (azul), 📢 @David Castro (super mencion
 * individual, ambar) y 📢 @todos (ambar). Reconoce nombres CON espacios (y
 * handles legacy) de los miembros del equipo. Lo usan los chats de pedidos y
 * de garantias.
 */
export function MentionText({
  text,
  mine,
  members,
}: {
  text: string;
  mine: boolean;
  members: MemberSummary[];
}) {
  const parts = splitMentions(text, members);
  // inline-block + nowrap: el chip salta de linea COMPLETO (como en Google
  // Chat), nunca se parte a mitad del nombre.
  const chip = 'inline-block max-w-full truncate rounded-[5px] px-[5px] align-bottom';
  const amber = mine
    ? 'bg-accent-foreground/25 text-accent-foreground'
    : 'bg-amber-500/15 text-amber-700 dark:text-amber-400';
  return (
    <>
      {parts.map((part, i) =>
        part.kind === 'mention' ? (
          <span
            key={i}
            className={cn(
              chip,
              'font-medium',
              mine
                ? 'bg-accent-foreground/25 text-accent-foreground'
                : 'bg-accent/10 text-accent-ink',
            )}
          >
            {part.value}
          </span>
        ) : part.kind === 'super' ? (
          <span key={i} className={cn(chip, 'font-semibold', amber)} title="Súper mención">
            📢 {part.value}
          </span>
        ) : (
          // "@todos" (super mencion a todos) con su chip ambar propio.
          part.value.split(/(@todos)/gi).map((piece, j) =>
            /^@todos$/i.test(piece) ? (
              <span key={`${i}-${j}`} className={cn(chip, 'font-semibold', amber)}>
                📢 {piece}
              </span>
            ) : (
              <span key={`${i}-${j}`}>{piece}</span>
            ),
          )
        ),
      )}
    </>
  );
}

/**
 * Lista de "Mencionar" que se abre al escribir @ en el compositor:
 *  - 📢 @todos: super mencion a todo el equipo.
 *  - Cada miembro: tocar la fila lo menciona normal; la pastilla "📢 Súper"
 *    le hace una SUPER MENCION individual (le llega la alerta con sonido a
 *    el solo, igual que @todos).
 * Va dentro de la FILA del compositor (`relative`) y se pinta encima: en el
 * cel ocupa todo el ancho (filas de 44px para el dedo); en el pc, 320px
 * alineada con el campo (el caller pasa el `md:left-*`).
 */
export function MentionDropdown({
  query,
  matches,
  onPick,
  onPickAll,
  className,
}: {
  query: string;
  matches: MemberSummary[];
  onPick: (member: MemberSummary, superMention: boolean) => void;
  onPickAll: () => void;
  className?: string;
}) {
  const showAll = 'todos'.startsWith(query.toLowerCase());
  if (matches.length === 0 && !showAll) return null;
  return (
    <div
      className={cn(
        'absolute bottom-full left-0 right-0 z-20 mb-2 max-h-[min(360px,50dvh)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1 shadow-lg md:right-auto md:w-80',
        className,
      )}
      // Que tocar la lista no le quite el foco al campo (bajaba el teclado).
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-1.5">
        <p className="text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
          Mencionar
        </p>
        <p className="flex items-center gap-1 truncate text-[10.5px] text-muted-foreground">
          <Megaphone className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
          Súper = alerta con sonido
        </p>
      </div>
      {showAll ? (
        <button
          type="button"
          onClick={onPickAll}
          className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-amber-500/10 md:min-h-0"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-500/20 text-amber-600 dark:text-amber-400 md:h-7 md:w-7">
            <Megaphone className="h-4 w-4 md:h-3.5 md:w-3.5" />
          </span>
          <span className="min-w-0">
            <span className="block truncate font-medium">@todos</span>
            <span className="block truncate text-[11.5px] text-muted-foreground md:text-[11px]">
              Súper mención a todo el equipo
            </span>
          </span>
        </button>
      ) : null}
      {matches.map((m) => (
        <div
          key={m.userId}
          className="flex items-center gap-1.5 rounded-lg pr-1.5 transition-colors hover:bg-muted"
        >
          <button
            type="button"
            onClick={() => onPick(m, false)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 px-2 py-1.5 text-left text-sm md:min-h-0"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent/10 text-[11.5px] font-semibold text-accent-ink md:h-7 md:w-7 md:text-[11px]">
              {initialsOf(mentionName(m))}
            </span>
            <span className="min-w-0">
              <span className="block truncate font-medium">{mentionName(m)}</span>
              <span className="block truncate text-[11.5px] text-muted-foreground md:text-[11px]">
                {m.email}
              </span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => onPick(m, true)}
            title={`Súper mención a ${mentionName(m)}: le llega la alerta con sonido solo a esta persona`}
            aria-label={`Súper mención a ${mentionName(m)}`}
            // Siempre visible (en el cel no hay "hover" que la encienda) y del
            // tamaño del dedo: 36px de alto en cel, 28px en pc.
            className="flex h-9 shrink-0 items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 text-[12px] font-semibold text-amber-700 transition hover:border-amber-500/50 hover:bg-amber-500/20 active:scale-95 dark:text-amber-400 md:h-7 md:px-2.5 md:text-[11px]"
          >
            <Megaphone className="h-3.5 w-3.5" />
            Súper
          </button>
        </div>
      ))}
    </div>
  );
}
