import { and, eq, inArray, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { Db } from '../../db/client.ts'
import type { Period } from '../../db/period.ts'
import { arenas, bookings, type classGroups, classSessions } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { assertArenaOpen } from '../bookings/pricing.ts'
import { assertArenaApproved, lockActiveCourt } from '../bookings/routes.ts'
import { lockActiveTeacher } from '../teachers/routes.ts'
import type { scheduleSchema, skippedReason } from './schemas.ts'

type Tx = Pick<Db, 'select' | 'insert' | 'delete'>
type Group = typeof classGroups.$inferSelect
type Reason = z.infer<typeof skippedReason>

/** Grava uma aula por semana, cada uma com a reserva que ocupa a quadra. A turma já vem travada. */
export async function scheduleSessions(
  tx: Tx,
  group: Group,
  { startsOn, weeks }: z.infer<typeof scheduleSchema>,
  userId: number,
) {
  const { arenaId, courtId, teacherId } = group
  await assertArenaApproved(tx, arenaId)
  await lockActiveCourt(tx, arenaId, courtId)
  await lockActiveTeacher(tx, arenaId, teacherId)

  const taken = await tx
    .select({ period: classSessions.period })
    .from(classSessions)
    .where(and(eq(classSessions.classGroupId, group.id), eq(classSessions.status, 'scheduled')))
  const own = new Set(taken.map(({ period }) => period.start.getTime()))

  const periods = await listDates(tx, group, startsOn, weeks)
  for (const period of periods) await assertArenaOpen(tx, arenaId, period)
  const wanted = periods.filter((period) => !own.has(period.start.getTime()))

  // O banco decide o que está ocupado: `bookings_no_overlap` tira as datas sem quadra, e
  // `sessions_teacher_no_overlap`, as que o professor já tem aula, em qualquer arena.
  const booked =
    wanted.length === 0
      ? []
      : await tx
          .insert(bookings)
          .values(
            wanted.map((period) => ({
              arenaId,
              courtId,
              kind: 'class' as const,
              status: 'confirmed' as const,
              period,
              bookedBy: userId,
              title: group.name,
            })),
          )
          .onConflictDoNothing()
          .returning()
  const scheduled =
    booked.length === 0
      ? []
      : await tx
          .insert(classSessions)
          .values(
            booked.map((booking) => ({
              arenaId,
              classGroupId: group.id,
              teacherId,
              bookingId: booking.id,
              period: booking.period,
              capacity: group.capacity,
            })),
          )
          .onConflictDoNothing()
          .returning()

  // A reserva que ficou sem aula nasceu nesta transação: apagar é como nunca ter gravado.
  const kept = new Set(scheduled.map((session) => session.bookingId))
  const withoutTeacher = booked.filter((booking) => !kept.has(booking.id))
  await tx.delete(bookings).where(
    inArray(
      bookings.id,
      withoutTeacher.map((booking) => booking.id),
    ),
  )

  const scheduledStarts = new Set(scheduled.map((session) => session.period.start.getTime()))
  const teacherBusy = new Set(withoutTeacher.map((booking) => booking.period.start.getTime()))
  const reasonFor = (start: number): Reason => {
    if (own.has(start)) return 'already_scheduled'
    return teacherBusy.has(start) ? 'teacher_busy' : 'court_busy'
  }
  const skipped = periods
    .filter((period) => !scheduledStarts.has(period.start.getTime()))
    .map(({ start, end }) => ({
      startsAt: start.toISOString(),
      endsAt: end.toISOString(),
      reason: reasonFor(start.getTime()),
    }))
  if (scheduled.length === 0) {
    throw new AppError(
      409,
      'CLASS_CONFLICT',
      'Nenhuma aula foi agendada: todas as datas já estão ocupadas.',
      {},
      { skipped },
    )
  }
  return { sessionIds: scheduled.map((session) => session.id), skipped }
}

/** As próximas datas da turma, na hora local da arena, sem as que já começaram. */
async function listDates(
  tx: Tx,
  group: Group,
  startsOn: string | undefined,
  weeks: number,
): Promise<Period[]> {
  const today = sql`(now() AT TIME ZONE ${arenas.timezone})::date`
  const afterLast = sql`(
    SELECT max((lower(${classSessions.period}) AT TIME ZONE ${arenas.timezone})::date) + 1
    FROM ${classSessions}
    WHERE ${classSessions.classGroupId} = ${group.id} AND ${classSessions.status} = 'scheduled'
  )`
  const from = sql`greatest(${today}, ${startsOn ? sql`${startsOn}::date` : afterLast})`
  // Dias até o primeiro dia da semana da turma.
  const wait = sql`(${group.weekday}::int - extract(dow FROM ${from})::int + 7) % 7`
  const start =
    sql`((${from} + ${wait} + week * 7) + ${group.startsAt}::time) AT TIME ZONE ${arenas.timezone}`.mapWith(
      bookings.createdAt,
    )
  const rows = await tx
    .select({ start })
    .from(arenas)
    // Uma a mais, porque a de hoje pode já ter começado.
    .innerJoin(sql`generate_series(0, ${weeks}::int) AS week`, sql`true`)
    .where(and(eq(arenas.id, group.arenaId), sql`${start} > now()`))
    .orderBy(sql`week`)
    .limit(weeks)
  const duration = group.durationMinutes * 60_000
  return rows.map(({ start }) => ({ start, end: new Date(start.getTime() + duration) }))
}
