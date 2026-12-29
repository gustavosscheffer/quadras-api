import { and, asc, eq, exists, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  assertArenaVisible,
  assertRole,
  authenticate,
  bearerAuth,
  findRole,
  findTeacherId,
  forbidden,
  unauthenticated,
} from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import { formatPeriod } from '../../db/period.ts'
import { arenas, bookings, courts, users } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { findNoticeHours } from '../cancellation-policy/routes.ts'
import { assertNotStarted, cancelClassSession, isTaughtBy } from '../class-sessions/cancel.ts'
import { notifyBookingCanceled, notifyBookingCreated } from '../notifications/notify.ts'
import { bookingLimits } from './limits.ts'
import { assertArenaOpen, calculatePrice } from './pricing.ts'
import {
  arenaParamsSchema,
  bookingParamsSchema,
  bookingSchema,
  contactSchema,
  createBookingSchema,
  listBookingsQuerySchema,
} from './schemas.ts'

export async function bookingRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.post(
    '/',
    {
      schema: {
        tags: ['Reservas'],
        summary: 'Cria uma reserva no nome de quem está logado',
        security: bearerAuth,
        params: arenaParamsSchema,
        body: createBookingSchema,
        response: { 201: bookingSchema },
      },
    },
    async (request, reply) => {
      const { arenaId } = request.params
      const { courtId, startsAt, endsAt } = request.body
      const user = await authenticate(db, request)
      const period = { start: new Date(startsAt), end: new Date(endsAt) }
      const isCustomer = (await findRole(db, arenaId, user.id)) === null
      assertBookableStart(period.start, isCustomer)

      try {
        const created = await db.transaction(async (tx) => {
          await assertArenaApproved(tx, arenaId)
          await lockActiveCourt(tx, arenaId, courtId)
          await assertArenaOpen(tx, arenaId, period)
          const priceCents = await calculatePrice(tx, arenaId, courtId, period)
          if (isCustomer) await assertBelowLimits(tx, arenaId, user.id)

          const [booking] = await tx
            .insert(bookings)
            .values({
              arenaId,
              courtId,
              kind: 'rental',
              status: 'confirmed',
              period,
              bookedBy: user.id,
              priceCents,
            })
            .returning()
          if (!booking) throw new Error('INSERT não devolveu a reserva')
          if (isCustomer) await notifyBookingCreated(tx, booking)
          return booking
        })
        return reply.status(201).send(toResponse(created))
      } catch (error) {
        // Deixar o banco decidir evita a corrida entre "verificar" e "inserir".
        if (violatesConstraint(error, 'bookings_no_overlap')) {
          throw new AppError(409, 'BOOKING_CONFLICT', 'Esse horário já está reservado.')
        }
        throw error
      }
    },
  )

  app.get(
    '/',
    {
      schema: {
        tags: ['Reservas'],
        summary: 'Lista as reservas ativas que tocam o intervalo',
        params: arenaParamsSchema,
        querystring: listBookingsQuerySchema,
        response: { 200: z.array(bookingSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const { from, to, courtId } = request.query
      await assertArenaVisible(db, request, arenaId)
      const interval = formatPeriod({ start: new Date(from), end: new Date(to) })

      const rows = await db
        .select()
        .from(bookings)
        .where(
          and(
            eq(bookings.arenaId, arenaId),
            courtId === undefined ? undefined : eq(bookings.courtId, courtId),
            inArray(bookings.status, ['pending', 'confirmed']),
            sql`${bookings.period} && ${interval}::tstzrange`,
          ),
        )
        .orderBy(asc(sql`lower(${bookings.period})`), asc(bookings.id))
      return rows.map(toResponse)
    },
  )

  app.get(
    '/:bookingId/contact',
    {
      schema: {
        tags: ['Reservas'],
        summary: 'Mostra o nome e o telefone de quem reservou (equipe da arena)',
        security: bearerAuth,
        params: bookingParamsSchema,
        response: { 200: contactSchema },
      },
    },
    async (request) => {
      const { arenaId, bookingId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])
      // Na reserva fixa a equipe escolhe a conta pelo e-mail. Sem esta condição, bastaria
      // criar uma para descobrir o telefone de qualquer pessoa.
      const bookedAlone = db
        .select({ id: ownBookings.id })
        .from(ownBookings)
        .where(
          and(
            eq(ownBookings.arenaId, arenaId),
            eq(ownBookings.bookedBy, users.id),
            eq(ownBookings.kind, 'rental'),
            isNull(ownBookings.recurringBookingId),
          ),
        )
      const [contact] = await db
        .select({
          name: users.name,
          phone: sql<string | null>`CASE WHEN ${exists(bookedAlone)} THEN ${users.phone} END`,
        })
        .from(bookings)
        .innerJoin(users, eq(users.id, bookings.bookedBy))
        .where(
          and(
            eq(bookings.id, bookingId),
            eq(bookings.arenaId, arenaId),
            // Em bloqueio e torneio, `booked_by` é alguém da equipe.
            eq(bookings.kind, 'rental'),
          ),
        )
      if (!contact) throw bookingNotFound()
      return contact
    },
  )

  app.post(
    '/:bookingId/cancel',
    {
      schema: {
        tags: ['Reservas'],
        summary: 'Cancela uma reserva (quem reservou, a equipe da arena ou o professor da aula)',
        description:
          'O cliente cancela até o prazo da arena, em `cancellation-policy`. A equipe cancela a qualquer momento. Também cancela bloqueio, torneio e aula: na aula, use o `bookingId` dela. O professor cancela as aulas dele até o início.',
        security: bearerAuth,
        params: bookingParamsSchema,
        response: { 200: bookingSchema },
      },
    },
    async (request) => {
      const { arenaId, bookingId } = request.params
      const user = await authenticate(db, request)
      const role = await findRole(db, arenaId, user.id, { allowSuspended: true })
      const isStaff = role !== null
      const teacherId = isStaff ? null : await findTeacherId(db, arenaId, user.id)
      const isBooking = and(eq(bookings.id, bookingId), eq(bookings.arenaId, arenaId))

      const canceled = await db.transaction(async (tx) => {
        // Com a linha travada, dois cancelamentos simultâneos não trocam quem cancelou.
        const [booking] = await tx.select().from(bookings).where(isBooking).for('no key update')
        if (!booking) throw bookingNotFound()
        // Bloqueio e torneio são da arena, então só a equipe cancela.
        const isOwnRental = booking.kind === 'rental' && booking.bookedBy === user.id
        const isOwnClass =
          teacherId !== null &&
          booking.kind === 'class' &&
          (await isTaughtBy(tx, booking.id, teacherId))
        if (!isOwnRental && !isOwnClass && !isStaff) throw forbidden()
        // Repetir o pedido não é erro, nem depois do prazo.
        if (booking.status === 'canceled') return booking
        if (!isStaff && isOwnClass) assertNotStarted(booking.period.start)
        else if (!isStaff) {
          assertWithinNotice(booking.period.start, await findNoticeHours(tx, arenaId))
        }

        const [updated] = await tx
          .update(bookings)
          .set({ status: 'canceled', canceledAt: new Date(), canceledBy: user.id })
          .where(isBooking)
          .returning()
        if (!updated) throw new Error('UPDATE não devolveu a reserva')
        const actor = { id: user.id, name: user.name, isStaff }
        if (updated.kind === 'class') await cancelClassSession(tx, updated, actor)
        else await notifyBookingCanceled(tx, updated, actor)
        return updated
      })
      return toResponse(canceled)
    },
  )
}

const ownBookings = alias(bookings, 'own_bookings')

const bookingNotFound = () => new AppError(404, 'BOOKING_NOT_FOUND', 'Reserva não encontrada.')

/**
 * Vale também para a equipe. Chame antes de travar a quadra: a trava da arena, que várias
 * reservas podem ter ao mesmo tempo, faz a suspensão esperar as que estão no meio.
 */
export async function assertArenaApproved(tx: Pick<Db, 'select'>, arenaId: number) {
  const [arena] = await tx
    .select({ status: arenas.status })
    .from(arenas)
    .where(eq(arenas.id, arenaId))
    .for('share')
  if (arena?.status === 'suspended') {
    throw new AppError(409, 'ARENA_SUSPENDED', 'A arena está suspensa e não recebe reservas.')
  }
  if (arena?.status !== 'approved') {
    throw new AppError(409, 'ARENA_NOT_APPROVED', 'A arena ainda não foi aprovada.')
  }
}

/**
 * Uma reserva por vez em cada quadra: inserts simultâneos que se sobrepõem podem entrar em
 * deadlock na constraint EXCLUDE e virar erro 500. A trava também espera a quadra ser desativada.
 */
export async function lockActiveCourt(tx: Pick<Db, 'select'>, arenaId: number, courtId: number) {
  const [court] = await tx
    .select({ active: courts.active })
    .from(courts)
    .where(and(eq(courts.id, courtId), eq(courts.arenaId, arenaId)))
    .for('no key update')
  if (!court) throw new AppError(404, 'COURT_NOT_FOUND', 'Quadra não encontrada.')
  if (!court.active) {
    throw new AppError(409, 'COURT_INACTIVE', 'Essa quadra está desativada e não recebe reservas.')
  }
}

export function assertBookableStart(start: Date, isCustomer: boolean) {
  const now = Date.now()
  if (start.getTime() < now) {
    throw new AppError(422, 'BOOKING_IN_PAST', 'Esse horário já passou.')
  }
  const { maxDaysAhead } = bookingLimits
  if (isCustomer && start.getTime() > now + maxDaysAhead * 24 * 60 * 60 * 1000) {
    throw new AppError(
      422,
      'BOOKING_TOO_FAR_AHEAD',
      `Reserve com no máximo ${maxDaysAhead} dias de antecedência.`,
    )
  }
}

export const isWithinNotice = (start: Date, noticeHours: number) =>
  Date.now() <= start.getTime() - noticeHours * 60 * 60 * 1000

export function assertWithinNotice(start: Date, noticeHours: number) {
  if (isWithinNotice(start, noticeHours)) return
  const limit =
    noticeHours === 0
      ? 'o início'
      : `${noticeHours} ${noticeHours === 1 ? 'hora' : 'horas'} antes do início`
  throw new AppError(
    422,
    'CANCELLATION_TOO_LATE',
    `O prazo para cancelar era até ${limit}. Fale com a arena.`,
  )
}

async function assertBelowLimits(
  tx: Pick<Db, 'select' | '$count'>,
  arenaId: number,
  userId: number,
) {
  // Sem esta trava, reservas simultâneas em quadras diferentes contariam o mesmo total e
  // passariam do limite. Vem sempre depois da trava da quadra, para não haver deadlock.
  const [customer] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .for('no key update')
  // A conta pode ter sido excluída enquanto este pedido esperava.
  if (!customer) throw unauthenticated()

  const active = await tx.$count(
    bookings,
    and(
      eq(bookings.arenaId, arenaId),
      eq(bookings.bookedBy, userId),
      eq(bookings.kind, 'rental'),
      // A reserva fixa é combinada com a equipe e não gasta o limite do cliente.
      isNull(bookings.recurringBookingId),
      inArray(bookings.status, ['pending', 'confirmed']),
      sql`upper(${bookings.period}) > now()`,
    ),
  )
  const { maxActivePerCustomer } = bookingLimits
  if (active >= maxActivePerCustomer) {
    throw new AppError(
      409,
      'BOOKING_LIMIT_REACHED',
      `Você já tem ${maxActivePerCustomer} reservas ativas nesta arena.`,
    )
  }

  // Cada cancelamento avisa a equipe toda por e-mail: reservar e cancelar sem parar encheria
  // a caixa dela. Por isso as canceladas contam aqui, em todas as arenas.
  const today = await tx.$count(
    bookings,
    and(
      eq(bookings.bookedBy, userId),
      eq(bookings.kind, 'rental'),
      isNull(bookings.recurringBookingId),
      sql`${bookings.createdAt} > now() - interval '24 hours'`,
    ),
  )
  const { maxPerDay } = bookingLimits
  if (today >= maxPerDay) {
    throw new AppError(
      429,
      'DAILY_BOOKING_LIMIT_REACHED',
      `Você já fez ${maxPerDay} reservas nas últimas 24 horas. Tente mais tarde.`,
    )
  }
}

export function toResponse({
  id,
  courtId,
  kind,
  status,
  period,
  priceCents,
}: typeof bookings.$inferSelect) {
  return {
    id,
    courtId,
    kind,
    status,
    startsAt: period.start.toISOString(),
    endsAt: period.end.toISOString(),
    priceCents,
  }
}
