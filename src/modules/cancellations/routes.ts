import { and, desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertRole, authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { bookings, courts, users } from '../../db/schema.ts'
import { toResponse as toBooking } from '../bookings/routes.ts'
import { arenaParamsSchema, bookingSchema } from '../bookings/schemas.ts'

const PAGE_SIZE = 50

const customers = alias(users, 'customers')
const cancelers = alias(users, 'cancelers')

const cancellationSchema = bookingSchema.extend({
  courtName: z.string(),
  title: z.string().nullable().describe('Motivo do bloqueio, nome do torneio ou da turma'),
  customerName: z.string().nullable().describe('Vazio em bloqueio, torneio e aula'),
  recurringBookingId: z.number().nullable(),
  canceledAt: z.iso.datetime().nullable().describe('Vazio nos cancelamentos antigos'),
  canceledBy: z
    .object({
      name: z.string(),
      isCustomer: z
        .boolean()
        .describe('`true` se foi quem reservou, `false` se foi a equipe ou o professor'),
    })
    .nullable()
    .describe('Vazio nos cancelamentos antigos'),
})

export async function cancellationRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Reservas'],
        summary: 'Mostra quem cancelou e quando, do mais novo para o mais antigo (equipe da arena)',
        description: `Cada página tem até ${PAGE_SIZE}, e uma página vazia indica o fim.`,
        security: bearerAuth,
        params: arenaParamsSchema,
        querystring: z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) }),
        response: { 200: z.array(cancellationSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const { page } = request.query
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])

      const rows = await db
        .select({
          booking: bookings,
          courtName: courts.name,
          customerName: customers.name,
          cancelerName: cancelers.name,
        })
        .from(bookings)
        .innerJoin(courts, eq(courts.id, bookings.courtId))
        .leftJoin(customers, eq(customers.id, bookings.bookedBy))
        .leftJoin(cancelers, eq(cancelers.id, bookings.canceledBy))
        .where(and(eq(bookings.arenaId, arenaId), eq(bookings.status, 'canceled')))
        .orderBy(sql`${bookings.canceledAt} DESC NULLS LAST`, desc(bookings.id))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE)

      return rows.map(({ booking, courtName, customerName, cancelerName }) => {
        const isRental = booking.kind === 'rental'
        return {
          ...toBooking(booking),
          courtName,
          title: booking.title,
          // Em bloqueio, torneio e aula, `booked_by` é alguém da equipe.
          customerName: isRental ? customerName : null,
          recurringBookingId: booking.recurringBookingId,
          canceledAt: booking.canceledAt?.toISOString() ?? null,
          canceledBy:
            cancelerName === null
              ? null
              : {
                  name: cancelerName,
                  isCustomer: isRental && booking.canceledBy === booking.bookedBy,
                },
        }
      })
    },
  )
}
