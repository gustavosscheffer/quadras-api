import { eq, type SQL, sql } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import type { Db } from '../../db/client.ts'
import { formatPeriod, type Period } from '../../db/period.ts'
import { arenas, openingHours, priceRules } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'

type Tx = Pick<Db, 'select'>

/** Confere se a arena abre durante todo o período. Sem horário cadastrado, está fechada. */
export async function assertArenaOpen(tx: Tx, arenaId: number, period: Period) {
  const [open] = await selectOpenTime(tx, arenaId, toRange(period))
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
  const [priced] = await selectPrice(tx, arenaId, courtId, toRange(period))
  if (!priced || priced.seconds < durationInSeconds(period)) {
    throw new AppError(422, 'PRICE_NOT_SET', 'A quadra não tem preço em todo esse horário.')
  }
  return priced.cents
}

// As duas consultas recebem o período como SQL para a lista de horários livres usar as mesmas
// contas da reserva, com um período por linha.

/** Quantos segundos do período a arena fica aberta. */
export function selectOpenTime(tx: Tx, arenaId: number, range: SQL) {
  const part = overlapWith(range, openingHours.opensAt, openingHours.closesAt)
  return tx
    .select({ seconds: totalSeconds(part).as('open_seconds') })
    .from(openingHours)
    .innerJoin(arenas, eq(arenas.id, openingHours.arenaId))
    .innerJoin(localDays(range), isSameWeekday(openingHours.weekday))
    .where(eq(openingHours.arenaId, arenaId))
}

/** Quantos segundos do período têm preço, e o valor deles. */
export function selectPrice(tx: Tx, arenaId: number, courtId: number | PgColumn, range: SQL) {
  const part = overlapWith(range, priceRules.startsAt, priceRules.endsAt)
  return tx
    .select({
      seconds: totalSeconds(part).as('priced_seconds'),
      cents: sql`coalesce(round(sum(${seconds(part)} * ${priceRules.pricePerHourCents} / 3600)), 0)`
        .mapWith(Number)
        .as('cents'),
    })
    .from(priceRules)
    .innerJoin(arenas, eq(arenas.id, arenaId))
    .innerJoin(localDays(range), isSameWeekday(priceRules.weekday))
    .where(eq(priceRules.courtId, courtId))
}

const toRange = (period: Period) => sql`${formatPeriod(period)}::tstzrange`
const durationInSeconds = ({ start, end }: Period) => (end.getTime() - start.getTime()) / 1000

/** Os dias que o período toca, no fuso da arena. Uma reserva pode passar da meia-noite. */
const localDays = (range: SQL) => sql`generate_series(
  date_trunc('day', lower(${range}) AT TIME ZONE ${arenas.timezone}),
  upper(${range}) AT TIME ZONE ${arenas.timezone},
  interval '1 day'
) AS local_day`

const isSameWeekday = (weekday: PgColumn) => sql`${weekday} = extract(dow FROM local_day)`

/** O trecho do período dentro de uma faixa semanal, no dia `local_day`. */
function overlapWith(range: SQL, from: PgColumn, to: PgColumn) {
  const instant = (time: PgColumn) =>
    sql`((local_day + ${time}::interval) AT TIME ZONE ${arenas.timezone})`
  // `least` evita uma faixa invertida quando ela cai na hora pulada pelo horário de verão.
  return sql`(${range} * tstzrange(least(${instant(from)}, ${instant(to)}), ${instant(to)}))`
}

const seconds = (range: SQL) => sql`extract(epoch FROM upper(${range}) - lower(${range}))`
const totalSeconds = (range: SQL) => sql`coalesce(sum(${seconds(range)}), 0)`.mapWith(Number)
