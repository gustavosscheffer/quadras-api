// Faixas de horário que se repetem toda semana, usadas no funcionamento e nos preços.
import { z } from 'zod'

export const weekdaySchema = z.number().int().min(0).max(6).describe('0 = domingo, 6 = sábado')
export const startTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use o formato HH:MM.')
  .describe('HH:MM no fuso da arena')
export const endTimeSchema = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Use o formato HH:MM.')
  .describe('HH:MM no fuso da arena, ou 24:00 para o fim do dia')

/** O Postgres devolve "08:00:00". */
export const formatTime = (time: string) => time.slice(0, 5)

type Slot = { weekday: number; start: string; end: string }

/** Aponta faixas invertidas e faixas do mesmo dia que se sobrepõem. */
export function findSlotProblem(slots: Slot[]): string | null {
  if (slots.some((s) => s.end <= s.start)) {
    return 'O fim precisa ser depois do início. Para passar da meia-noite, use 24:00 e continue no dia seguinte.'
  }
  const sorted = slots.toSorted((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start))
  const overlaps = sorted.some((slot, i) => {
    const next = sorted[i + 1]
    return next !== undefined && next.weekday === slot.weekday && next.start < slot.end
  })
  return overlaps ? 'Há faixas sobrepostas no mesmo dia.' : null
}
