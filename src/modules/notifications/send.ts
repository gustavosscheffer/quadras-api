import { and, asc, eq, gt, inArray, isNull, lte, notExists, or, sql } from 'drizzle-orm'
import type { Db } from '../../db/client.ts'
import { arenaMembers, arenas, bookings, courts, notifications, users } from '../../db/schema.ts'
import type { SendEmail } from '../../email.ts'
import { reminderNotice } from './notify.ts'

const REMINDER_HOURS = 3

/**
 * Espera até a próxima tentativa, em minutos, depois de cada falha. Depois da última, desiste
 * do e-mail, e o aviso continua na lista da conta. A primeira precisa ser maior que o tempo de
 * um envio, porque é ela que impede outro processo de pegar o mesmo aviso.
 */
const RETRY_MINUTES = [2, 10, 60, 6 * 60, 24 * 60]

/**
 * Cria os lembretes da hora e envia os e-mails pendentes. Pode rodar em mais de um lugar ao
 * mesmo tempo. Para depois de `maxSeconds` porque hospedagens sem processo fixo cortam funções
 * demoradas; o que sobrar sai na próxima vez.
 */
export async function sendNotifications(
  db: Db,
  sendEmail: SendEmail,
  { maxSeconds = 40, shouldStop }: { maxSeconds?: number; shouldStop?: () => boolean } = {},
) {
  const deadline = Date.now() + maxSeconds * 1000
  const result = { sent: 0, failed: 0 }
  await createReminders(db)
  await dropStaleReminders(db)

  while (Date.now() < deadline && !shouldStop?.()) {
    const notice = await claimNext(db)
    if (!notice) break
    try {
      await sendEmail({ to: notice.email, subject: notice.title, text: notice.body })
    } catch (error) {
      result.failed++
      await db
        .update(notifications)
        .set({ emailError: String(error).slice(0, 500) })
        .where(eq(notifications.id, notice.id))
      continue
    }
    // Se o processo cair bem aqui, o e-mail sai de novo. É o preço de nunca perder um aviso.
    await db
      .update(notifications)
      .set({ emailedAt: sql`now()`, emailDueAt: null, emailError: null })
      .where(eq(notifications.id, notice.id))
    result.sent++
  }
  return result
}

/**
 * Pega um aviso e já marca a próxima tentativa, antes de enviar. Assim, quem cair no meio do
 * envio não deixa o aviso preso, e SKIP LOCKED impede que dois processos peguem o mesmo.
 */
async function claimNext(db: Db) {
  const next = db
    .select({ id: notifications.id })
    .from(notifications)
    .where(lte(notifications.emailDueAt, sql`now()`))
    .orderBy(asc(notifications.emailDueAt), asc(notifications.id))
    .limit(1)
    .for('update', { skipLocked: true })
  const attempts = sql`${notifications.emailAttempts} + 1`
  const waits = sql.join(
    RETRY_MINUTES.map((minutes) => sql`${minutes}::int`),
    sql`, `,
  )
  const [notice] = await db
    .update(notifications)
    .set({
      emailAttempts: attempts,
      // Na última tentativa a posição não existe na lista, e a conta dá NULL: não há próxima.
      emailDueAt: sql`now() + make_interval(mins => (ARRAY[${waits}])[${attempts}])`,
    })
    .from(users)
    .where(and(inArray(notifications.id, next), eq(users.id, notifications.userId)))
    .returning({
      id: notifications.id,
      title: notifications.title,
      body: notifications.body,
      email: users.email,
    })
  return notice
}

/** Lembrete para o cliente cujo jogo começa nas próximas horas. A equipe não recebe. */
async function createReminders(db: Db) {
  const start = sql`lower(${bookings.period})`
  const window = sql`make_interval(hours => ${REMINDER_HOURS})`
  const rows = await db
    .select({
      booking: { id: bookings.id, arenaId: bookings.arenaId, period: bookings.period },
      userId: users.id,
      place: { arena: arenas.name, court: courts.name, timezone: arenas.timezone },
    })
    .from(bookings)
    .innerJoin(users, eq(users.id, bookings.bookedBy))
    .innerJoin(courts, eq(courts.id, bookings.courtId))
    .innerJoin(arenas, eq(arenas.id, bookings.arenaId))
    .where(
      and(
        eq(bookings.kind, 'rental'),
        eq(bookings.status, 'confirmed'),
        eq(users.bookingReminders, true),
        gt(start, sql`now()`),
        lte(start, sql`now() + ${window}`),
        // Quem reservou em cima da hora acabou de receber a confirmação.
        lte(bookings.createdAt, sql`${start} - ${window}`),
        notExists(
          db
            .select({ id: arenaMembers.userId })
            .from(arenaMembers)
            .where(
              and(eq(arenaMembers.arenaId, bookings.arenaId), eq(arenaMembers.userId, users.id)),
            ),
        ),
        notExists(
          db
            .select({ id: notifications.id })
            .from(notifications)
            .where(
              and(
                eq(notifications.bookingId, bookings.id),
                eq(notifications.kind, 'booking_reminder'),
              ),
            ),
        ),
      ),
    )
  if (rows.length === 0) return
  // Outro processo pode ter criado os mesmos: `notifications_reminder_key` decide.
  await db
    .insert(notifications)
    .values(
      rows.map(({ booking, userId, place }) => ({ ...reminderNotice(booking, place), userId })),
    )
    .onConflictDoNothing()
}

/** Um lembrete atrasado não sai se o jogo já começou, foi cancelado ou a pessoa desligou. */
async function dropStaleReminders(db: Db) {
  const stale = db
    .select({ id: notifications.id })
    .from(notifications)
    .innerJoin(bookings, eq(bookings.id, notifications.bookingId))
    .innerJoin(users, eq(users.id, notifications.userId))
    .where(
      and(
        eq(notifications.kind, 'booking_reminder'),
        isNull(notifications.emailedAt),
        sql`${notifications.emailDueAt} IS NOT NULL`,
        or(
          sql`${bookings.status} <> 'confirmed'`,
          sql`lower(${bookings.period}) <= now()`,
          eq(users.bookingReminders, false),
        ),
      ),
    )
  await db.update(notifications).set({ emailDueAt: null }).where(inArray(notifications.id, stale))
}
