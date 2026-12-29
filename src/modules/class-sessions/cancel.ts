import { and, eq, isNotNull, ne } from 'drizzle-orm'
import type { Db } from '../../db/client.ts'
import {
  arenaMembers,
  attendances,
  type bookings,
  classGroups,
  classSessions,
  students,
  teachers,
} from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { notifyClassCanceled } from '../notifications/notify.ts'

type Tx = Pick<Db, 'select' | 'insert' | 'update'>

/** Cancela a aula junto com a reserva dela, que já precisa estar travada. */
export async function cancelClassSession(
  tx: Tx,
  booking: typeof bookings.$inferSelect,
  actor: { id: number; name: string; isStaff: boolean },
) {
  const [found] = await tx
    .select({ session: classSessions, group: classGroups, teacherUserId: teachers.userId })
    .from(classSessions)
    .innerJoin(classGroups, eq(classGroups.id, classSessions.classGroupId))
    .innerJoin(teachers, eq(teachers.id, classSessions.teacherId))
    .where(eq(classSessions.bookingId, booking.id))
    .for('no key update', { of: classSessions })
  if (!found) return
  if (found.session.status === 'done') {
    throw new AppError(409, 'CLASS_SESSION_DONE', 'Essa aula já aconteceu e tem presença marcada.')
  }
  await tx
    .update(classSessions)
    .set({ status: 'canceled' })
    .where(eq(classSessions.id, found.session.id))
  if (booking.period.end.getTime() <= Date.now()) return

  const accounts = await tx
    .select({ userId: students.userId })
    .from(attendances)
    .innerJoin(students, eq(students.id, attendances.studentId))
    .where(
      and(
        eq(attendances.sessionId, found.session.id),
        ne(attendances.status, 'canceled'),
        isNotNull(students.userId),
      ),
    )
  // Quando é o professor que cancela, a equipe precisa saber que a quadra ficou livre.
  const team = actor.isStaff
    ? []
    : await tx
        .select({ userId: arenaMembers.userId })
        .from(arenaMembers)
        .where(eq(arenaMembers.arenaId, booking.arenaId))
  const recipients = exceptActor([...accounts, ...team, { userId: found.teacherUserId }], actor.id)
  await notifyClassCanceled(tx, found.group, booking, actor, recipients)
}

export async function isTaughtBy(tx: Pick<Db, '$count'>, bookingId: number, teacherId: number) {
  const isOwn = and(eq(classSessions.bookingId, bookingId), eq(classSessions.teacherId, teacherId))
  return (await tx.$count(classSessions, isOwn)) > 0
}

/** Depois do início, só a equipe cancela: a aula que não aconteceu é assunto da arena. */
export function assertNotStarted(start: Date) {
  if (start.getTime() > Date.now()) return
  throw new AppError(422, 'CLASS_SESSION_STARTED', 'Essa aula já começou. Fale com a arena.')
}

/** Cada conta uma vez só, sem quem fez a mudança. */
export const exceptActor = (accounts: { userId: number | null }[], actorId: number) => [
  ...new Set(accounts.flatMap(({ userId }) => (userId && userId !== actorId ? [userId] : []))),
]
