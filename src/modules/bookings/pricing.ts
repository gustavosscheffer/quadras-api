import { eq, type SQL, sql } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import type { Db } from '../../db/client.ts'
import { formatPeriod, type Period } from '../../db/period.ts'
import { arenas, openingHours, priceRules } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'

type Tx = Pick<Db, 'select'>

/** Confere se a arena abre durante todo o período. Sem horário cadastrado, está fechada. */
export async function assertArenaOpen(tx: Tx, arenaId: number, period: Period) {
  const part = overlapWith(period, openingHours.opensAt, openingHours.closesAt)
  const [open] = await tx
    .select({ seconds: totalSeconds(part) })
    .from(openingHours)
    .innerJoin(arenas, eq(arenas.id, openingHours.arenaId))
    .innerJoin(localDays(period), isSameWeekday(openingHours.weekday))
    .where(eq(openingHours.arenaId, arenaId))
  if (!open || open.seconds < durationInSeconds(period)) {
    throw new AppError(422, 'ARENA_CLOSED', 'A arena não abre em todo esse horário.')
  }
}

/**
 * Soma o valor de cada trecho do período pela faixa de preço em que ele cai.
 * Trecho sem preço impede a reserva, para ela não sair de graça por esquecimento.
 */
export async function calculatePrice(
  tx: Tx,
  arenaId: number,
  courtId: number,
  period: Period,
): Promise<number> {
  const part = overlapWith(period, priceRules.startsAt, priceRules.endsAt)
  const [priced] = await tx
    .select({
      seconds: totalSeconds(part),
      cents:
        sql`coalesce(round(sum(${seconds(part)} * ${priceRules.pricePerHourCents} / 3600)), 0)`.mapWith(
          Number,
        ),
    })
    .from(priceRules)
    .innerJoin(arenas, eq(arenas.id, arenaId))
    .innerJoin(localDays(period), isSameWeekday(priceRules.weekday))
    .where(eq(priceRules.courtId, courtId))
  if (!priced || priced.seconds < durationInSeconds(period)) {
    throw new AppError(422, 'PRICE_NOT_SET', 'A quadra não tem preço em todo esse horário.')
  }
  return priced.cents
}

const durationInSeconds = ({ start, end }: Period) => (end.getTime() - start.getTime()) / 1000

/** Os dias que o período toca, no fuso da arena. Uma reserva pode passar da meia-noite. */
const localDays = ({ start, end }: Period) => sql`generate_series(
  date_trunc('day', ${start.toISOString()}::timestamptz AT TIME ZONE ${arenas.timezone}),
  ${end.toISOString()}::timestamptz AT TIME ZONE ${arenas.timezone},
  interval '1 day'
) AS local_day`

const isSameWeekday = (weekday: PgColumn) => sql`${weekday} = extract(dow FROM local_day)`

/** O trecho do período dentro de uma faixa semanal, no dia `local_day`. */
function overlapWith(period: Period, from: PgColumn, to: PgColumn) {
  const instant = (time: PgColumn) =>
    sql`((local_day + ${time}::interval) AT TIME ZONE ${arenas.timezone})`
  // `least` evita uma faixa invertida quando ela cai na hora pulada pelo horário de verão.
  return sql`(${formatPeriod(period)}::tstzrange * tstzrange(least(${instant(from)}, ${instant(to)}), ${instant(to)}))`
}

const seconds = (range: SQL) => sql`extract(epoch FROM upper(${range}) - lower(${range}))`
const totalSeconds = (range: SQL) => sql`coalesce(sum(${seconds(range)}), 0)`.mapWith(Number)
