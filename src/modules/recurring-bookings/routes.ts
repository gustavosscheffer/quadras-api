import { and, asc, eq, exists, inArray, isNotNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertRole, authenticate, bearerAuth, findRole, forbidden } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import type { Period } from '../../db/period.ts'
import { arenas, bookings, courts, recurringBookings, users } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { assertArenaOpen, calculatePrice } from '../bookings/pricing.ts'
import {
  assertArenaApproved,
  assertBookableStart,
  assertWithinNotice,
  isWithinNotice,
  toResponse as toBooking,
} from '../bookings/routes.ts'
import { arenaParamsSchema } from '../bookings/schemas.ts'
import { findNoticeHours } from '../cancellation-policy/routes.ts'
import { notifySeriesCanceled, notifySeriesCreated } from '../notifications/notify.ts'
import {
  canceledRecurringBookingSchema,
  createdRecurringBookingSchema,
  createRecurringBookingSchema,
  recurringBookingDetailSchema,
  recurringBookingParamsSchema,
  recurringBookingSchema,
} from './schemas.ts'

export async function recurringBookingRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.post(
    '/',
    {
      schema: {
        tags: ['Reservas fixas'],
        summary: 'Reserva o mesmo horário toda semana (equipe da arena)',
        description:
          'Cria uma reserva por semana, na mesma hora local. As semanas em que o horário já está ocupado ficam de fora e voltam em `skipped`.',
        security: bearerAuth,
        params: arenaParamsSchema,
        body: createRecurringBookingSchema,
        response: { 201: createdRecurringBookingSchema },
      },
    },
    async (request, reply) => {
      const { arenaId } = request.params
      const { courtId, startsAt, endsAt, weeks, customerEmail } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])
      await assertArenaApproved(db, arenaId)
      const firstPeriod = { start: new Date(startsAt), end: new Date(endsAt) }
      assertBookableStart(firstPeriod.start, false)
      const customer = customerEmail ? await findCustomer(db, customerEmail) : user

      const created = await db.transaction(async (tx) => {
        // A mesma trava de `POST /bookings`, pelo mesmo motivo.
        const [court] = await tx
          .select({ id: courts.id })
          .from(courts)
          .where(and(eq(courts.id, courtId), eq(courts.arenaId, arenaId)))
          .for('no key update')
        if (!court) throw new AppError(404, 'COURT_NOT_FOUND', 'Quadra não encontrada.')

        const [series] = await tx
          .insert(recurringBookings)
          .values({
            arenaId,
            courtId,
            bookedBy: customer.id,
            createdBy: user.id,
            firstPeriod,
            weeks,
          })
          .returning()
        if (!series) throw new Error('INSERT não devolveu a reserva fixa')

        const periods = await listWeeks(tx, arenaId, firstPeriod, weeks)
        const rows: (typeof bookings.$inferInsert)[] = []
        for (const period of periods) {
          await assertArenaOpen(tx, arenaId, period)
          rows.push({
            arenaId,
            courtId,
            kind: 'rental',
            status: 'confirmed',
            period,
            bookedBy: customer.id,
            priceCents: await calculatePrice(tx, arenaId, courtId, period),
            recurringBookingId: series.id,
          })
        }
        // O banco decide quais semanas estão ocupadas: `bookings_no_overlap` tira só elas.
        const booked = await tx.insert(bookings).values(rows).onConflictDoNothing().returning()
        if (booked.length === 0) {
          throw new AppError(
            409,
            'BOOKING_CONFLICT',
            'Esse horário já está reservado em todas as semanas.',
          )
        }
        const starts = new Set(booked.map((b) => b.period.start.getTime()))
        const skipped = periods.filter((p) => !starts.has(p.start.getTime()))
        // Um aviso para a série toda, e não um por semana.
        if (customer.id !== user.id) await notifySeriesCreated(tx, series, booked, skipped)
        return { series, booked, skipped }
      })
      return reply.status(201).send({
        ...toResponse(created.series, customer.name),
        bookings: created.booked.map(toBooking),
        skipped: created.skipped.map(toDates),
      })
    },
  )

  app.get(
    '/',
    {
      schema: {
        tags: ['Reservas fixas'],
        summary: 'Lista as reservas fixas que ainda têm semanas pela frente',
        description: 'A equipe da arena vê todas. O cliente vê só as dele.',
        security: bearerAuth,
        params: arenaParamsSchema,
        response: { 200: z.array(recurringBookingSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      const isStaff = (await findRole(db, arenaId, user.id)) !== null
      const remaining = db
        .select({ id: bookings.id })
        .from(bookings)
        .where(
          and(
            eq(bookings.recurringBookingId, recurringBookings.id),
            inArray(bookings.status, ['pending', 'confirmed']),
            sql`upper(${bookings.period}) > now()`,
          ),
        )

      const rows = await db
        .select({ series: recurringBookings, customerName: users.name })
        .from(recurringBookings)
        .innerJoin(users, eq(users.id, recurringBookings.bookedBy))
        .where(
          and(
            eq(recurringBookings.arenaId, arenaId),
            isStaff ? undefined : eq(recurringBookings.bookedBy, user.id),
            exists(remaining),
          ),
        )
        .orderBy(asc(recurringBookings.id))
      return rows.map(({ series, customerName }) => toResponse(series, customerName))
    },
  )

  app.get(
    '/:recurringBookingId',
    {
      schema: {
        tags: ['Reservas fixas'],
        summary: 'Mostra uma reserva fixa e as semanas dela (o cliente ou a equipe da arena)',
        security: bearerAuth,
        params: recurringBookingParamsSchema,
        response: { 200: recurringBookingDetailSchema },
      },
    },
    async (request) => {
      const { arenaId, recurringBookingId } = request.params
      const user = await authenticate(db, request)
      const { series, customerName } = await findSeries(db, arenaId, recurringBookingId, user.id)
      const rows = await db
        .select()
        .from(bookings)
        .where(and(eq(bookings.recurringBookingId, series.id), eq(bookings.arenaId, arenaId)))
        .orderBy(asc(sql`lower(${bookings.period})`))
      return { ...toResponse(series, customerName), bookings: rows.map(toBooking) }
    },
  )

  app.post(
    '/:recurringBookingId/cancel',
    {
      schema: {
        tags: ['Reservas fixas'],
        summary: 'Cancela as próximas semanas (o cliente ou a equipe da arena)',
        description:
          'O que já começou não muda. Para o cliente, as semanas fora do prazo da arena continuam valendo e voltam em `kept`. Para cancelar uma semana só, use `POST /arenas/{arenaId}/bookings/{bookingId}/cancel`.',
        security: bearerAuth,
        params: recurringBookingParamsSchema,
        response: { 200: canceledRecurringBookingSchema },
      },
    },
    async (request) => {
      const { arenaId, recurringBookingId } = request.params
      const user = await authenticate(db, request)
      const { series, isStaff } = await findSeries(db, arenaId, recurringBookingId, user.id)

      const result = await db.transaction(async (tx) => {
        // Travadas em ordem de id, para dois cancelamentos simultâneos não entrarem em deadlock.
        const upcoming = await tx
          .select()
          .from(bookings)
          .where(
            and(
              eq(bookings.recurringBookingId, series.id),
              eq(bookings.arenaId, arenaId),
              inArray(bookings.status, ['pending', 'confirmed']),
              sql`lower(${bookings.period}) > now()`,
            ),
          )
          .orderBy(asc(bookings.id))
          .for('no key update')
        const noticeHours = isStaff ? 0 : await findNoticeHours(tx, arenaId)
        const kept = upcoming.filter((b) => !isWithinNotice(b.period.start, noticeHours))
        const last = kept.at(-1)
        // Se nenhuma semana pode ser cancelada, é o mesmo erro de cancelar uma reserva avulsa.
        if (last && kept.length === upcoming.length) {
          assertWithinNotice(last.period.start, noticeHours)
        }

        const canceled = await tx
          .update(bookings)
          .set({ status: 'canceled', canceledAt: new Date(), canceledBy: user.id })
          .where(
            inArray(
              bookings.id,
              upcoming.filter((b) => !kept.includes(b)).map((b) => b.id),
            ),
          )
          .returning()
        const actor = { id: user.id, name: user.name, isStaff }
        await notifySeriesCanceled(tx, series, canceled, kept, actor)
        return { canceled: canceled.toSorted((a, b) => a.id - b.id), kept }
      })
      return { canceled: result.canceled.map(toBooking), kept: result.kept.map(toBooking) }
    },
  )
}

/** Busca a série e confere se a pessoa é da equipe ou o cliente dela. */
async function findSeries(db: Db, arenaId: number, id: number, userId: number) {
  const isStaff = (await findRole(db, arenaId, userId)) !== null
  const [found] = await db
    .select({ series: recurringBookings, customerName: users.name })
    .from(recurringBookings)
    .innerJoin(users, eq(users.id, recurringBookings.bookedBy))
    .where(and(eq(recurringBookings.id, id), eq(recurringBookings.arenaId, arenaId)))
  if (!found) {
    throw new AppError(404, 'RECURRING_BOOKING_NOT_FOUND', 'Reserva fixa não encontrada.')
  }
  if (!isStaff && found.series.bookedBy !== userId) throw forbidden()
  return { ...found, isStaff }
}

async function findCustomer(db: Db, email: string) {
  // Sem a confirmação, a reserva iria para quem cadastrou o e-mail de outra pessoa.
  const [customer] = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(and(eq(sql`lower(${users.email})`, email), isNotNull(users.emailVerifiedAt)))
  if (!customer) {
    throw new AppError(422, 'USER_NOT_FOUND', 'Não existe conta confirmada com esse e-mail.')
  }
  return customer
}

/** Soma as semanas na hora local, para o horário de verão não mudar a hora do jogo. */
async function listWeeks(tx: Pick<Db, 'select'>, arenaId: number, first: Period, weeks: number) {
  const duration = first.end.getTime() - first.start.getTime()
  const localStart = sql`${first.start.toISOString()}::timestamptz AT TIME ZONE ${arenas.timezone}`
  const start =
    sql`((${localStart}) + make_interval(weeks => week)) AT TIME ZONE ${arenas.timezone}`.mapWith(
      bookings.createdAt,
    )
  const rows = await tx
    .select({ start })
    .from(arenas)
    .innerJoin(sql`generate_series(0, ${weeks}::int - 1) AS week`, sql`true`)
    .where(eq(arenas.id, arenaId))
    .orderBy(sql`week`)
  return rows.map(({ start }) => ({ start, end: new Date(start.getTime() + duration) }))
}

const toDates = ({ start, end }: Period) => ({
  startsAt: start.toISOString(),
  endsAt: end.toISOString(),
})

function toResponse(series: typeof recurringBookings.$inferSelect, customerName: string) {
  const { id, courtId, firstPeriod, weeks } = series
  return { id, courtId, customerName, ...toDates(firstPeriod), weeks }
}
