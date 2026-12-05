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
 *  - Cada miembro: tocar la fila lo menciona normal; el boton "📢 Súper" le
 *    hace una SUPER MENCION individual (le llega la alerta con sonido a el
 *    solo, igual que @todos).
 * Va dentro de un contenedor `relative` y se pinta encima del campo.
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
        'absolute bottom-full left-0 z-20 mb-2 w-72 max-w-full overflow-hidden rounded-lg border border-border bg-popover p-1 shadow-lg',
        className,
      )}
      // Que tocar la lista no le quite el foco al campo (bajaba el teclado).
      onMouseDown={(e) => e.preventDefault()}
    >
      <p className="px-2 pb-1 pt-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        Mencionar
      </p>
      {showAll ? (
        <button
          type="button"
          onClick={onPickAll}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-amber-500/10"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-500/20 text-amber-600 dark:text-amber-400">
            <Megaphone className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0">
            <span className="block truncate font-medium">@todos</span>
            <span className="block truncate text-[11px] text-muted-foreground">
              Súper mención: alerta a todo el equipo
            </span>
          </span>
        </button>
      ) : null}
      {matches.map((m) => (
        <div
          key={m.userId}
          className="group flex items-center gap-1 rounded-md pr-1 transition-colors hover:bg-muted"
        >
          <button
            type="button"
            onClick={() => onPick(m, false)}
            className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm"
          >
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/10 text-[11px] font-semibold text-accent-ink">
              {initialsOf(mentionName(m))}
            </span>
            <span className="min-w-0">
              <span className="block truncate font-medium">{mentionName(m)}</span>
              <span className="block truncate text-[11px] text-muted-foreground">{m.email}</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => onPick(m, true)}
            title={`Súper mención a ${mentionName(m)}: le llega la alerta con sonido solo a esta persona`}
            aria-label={`Súper mención a ${mentionName(m)}`}
            className="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-semibold text-amber-700 opacity-70 transition hover:bg-amber-500/15 hover:opacity-100 group-hover:opacity-100 dark:text-amber-400"
          >
            <Megaphone className="h-3.5 w-3.5" />
            Súper
          </button>
        </div>
      ))}
    </div>
  );
}
