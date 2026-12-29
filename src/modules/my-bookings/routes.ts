import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { arenas, bookings, courts } from '../../db/schema.ts'
import { toResponse as toBooking } from '../bookings/routes.ts'
import { bookingSchema } from '../bookings/schemas.ts'

const PAGE_SIZE = 50

const myBookingSchema = bookingSchema.extend({
  arena: z.object({ id: z.number(), name: z.string(), timezone: z.string() }),
  courtName: z.string(),
  recurringBookingId: z.number().nullable().describe('Preenchido nas semanas de uma reserva fixa'),
  canceledAt: z.iso.datetime().nullable(),
})

export async function myBookingRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Reservas'],
        summary: 'Lista as suas reservas em todas as arenas',
        description: `\`upcoming\` traz as que ainda não terminaram, da mais próxima para a mais distante. \`past\` e \`canceled\` vêm da mais recente para a mais antiga. Inclui as reservas fixas e as de arenas suspensas. Cada página tem até ${PAGE_SIZE}, e uma página vazia indica o fim.`,
        security: bearerAuth,
        querystring: z.object({
          when: z.enum(['upcoming', 'past', 'canceled']).default('upcoming'),
          page: z.coerce.number().int().min(1).max(10_000).default(1),
        }),
        response: { 200: z.array(myBookingSchema) },
      },
    },
    async (request) => {
      const { when, page } = request.query
      const user = await authenticate(db, request)
      const start = sql`lower(${bookings.period})`
      const isActive = inArray(bookings.status, ['pending', 'confirmed'])
      const filter = {
        upcoming: and(isActive, sql`upper(${bookings.period}) > now()`),
        past: and(isActive, sql`upper(${bookings.period}) <= now()`),
        canceled: inArray(bookings.status, ['canceled', 'expired']),
      }[when]
      const order = when === 'upcoming' ? asc : desc

      const rows = await db
        .select({
          booking: bookings,
          courtName: courts.name,
          arena: { id: arenas.id, name: arenas.name, timezone: arenas.timezone },
        })
        .from(bookings)
        .innerJoin(courts, eq(courts.id, bookings.courtId))
        .innerJoin(arenas, eq(arenas.id, bookings.arenaId))
        // Quem é da equipe também assina bloqueios e torneios, que não são reservas dele.
        .where(and(eq(bookings.bookedBy, user.id), eq(bookings.kind, 'rental'), filter))
        .orderBy(order(start), order(bookings.id))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE)
      return rows.map(({ booking, courtName, arena }) => ({
        ...toBooking(booking),
        arena,
        courtName,
        recurringBookingId: booking.recurringBookingId,
        canceledAt: booking.canceledAt?.toISOString() ?? null,
      }))
    },
  )
}
