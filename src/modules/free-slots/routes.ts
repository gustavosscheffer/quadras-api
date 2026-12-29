import { and, asc, eq, gte, inArray, notExists, type SQL, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertArenaVisible, authenticate, isStaff } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { arenas, bookings, courts } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { bookingLimits, slotStepMinutes } from '../bookings/limits.ts'
import { selectOpenTime, selectPrice } from '../bookings/pricing.ts'

const id = z.coerce.number().int().positive()
const { minMinutes, maxMinutes, maxDaysAhead } = bookingLimits

const querySchema = z.object({
  date: z.iso
    .date()
    // O Postgres não tem o ano 0000, que passaria na validação do formato.
    .refine((date) => date >= '0001-01-01', 'Data inválida.')
    .describe('Dia em que o horário começa, no fuso da arena'),
  minutes: z.coerce
    .number()
    .int()
    .min(minMinutes)
    .max(maxMinutes)
    .default(60)
    .describe('Duração da reserva, em minutos'),
  courtId: id.optional(),
})

const freeSlotsSchema = z.array(
  z.object({
    courtId: z.number(),
    courtName: z.string(),
    slots: z.array(
      z.object({
        startsAt: z.iso.datetime(),
        endsAt: z.iso.datetime(),
        priceCents: z.number().int(),
      }),
    ),
  }),
)

export async function freeSlotRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Horários livres'],
        summary: 'Lista os horários que podem ser reservados em um dia, por quadra',
        description: `Os inícios vão de ${slotStepMinutes} em ${slotStepMinutes} minutos, então um horário pode se sobrepor ao seguinte. Não precisa de login. Só a equipe da arena, logada, vê além de ${maxDaysAhead} dias.`,
        // O login é opcional: o objeto vazio diz isso ao /docs.
        security: [{}, { bearerAuth: [] }],
        params: z.object({ arenaId: id }),
        querystring: querySchema,
        response: { 200: freeSlotsSchema },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const { date, minutes, courtId } = request.query
      await assertArenaVisible(db, request, arenaId)
      const user = request.headers.authorization
        ? await authenticate(db, request, { allowUnverified: true })
        : null
      const seesAnyDate = user !== null && (await isStaff(db, arenaId, user.id))

      const found = await db
        .select({ id: courts.id, name: courts.name })
        .from(courts)
        .where(
          and(
            eq(courts.arenaId, arenaId),
            eq(courts.active, true),
            courtId === undefined ? undefined : eq(courts.id, courtId),
          ),
        )
        .orderBy(asc(courts.name))
      if (courtId !== undefined && found.length === 0) {
        throw new AppError(404, 'COURT_NOT_FOUND', 'Quadra não encontrada.')
      }

      const free = await listFreeSlots(db, {
        arenaId,
        courtIds: found.map((c) => c.id),
        date,
        minutes,
        isStaff: seesAnyDate,
      })
      return found.map((court) => ({
        courtId: court.id,
        courtName: court.name,
        slots: free
          .filter((slot) => slot.courtId === court.id)
          .map(({ start, priceCents }) => ({
            startsAt: start.toISOString(),
            endsAt: new Date(start.getTime() + minutes * 60_000).toISOString(),
            priceCents,
          })),
      }))
    },
  )
}

type Search = {
  arenaId: number
  courtIds: number[]
  date: string
  minutes: number
  isStaff: boolean
}

/** Aplica as mesmas regras de `POST /bookings`, menos o máximo de reservas ativas da pessoa. */
function listFreeSlots(db: Db, { arenaId, courtIds, date, minutes, isStaff }: Search) {
  const midnight = (day: SQL) => sql`((${day})::timestamp AT TIME ZONE ${arenas.timezone})`
  // A série anda em instantes, e não na hora local, para não repetir nem pular horário
  // no dia em que o horário de verão muda.
  const starts = sql`generate_series(
    ${midnight(sql`${date}::date`)},
    ${midnight(sql`${date}::date + 1`)} - interval '1 second',
    make_interval(mins => ${slotStepMinutes}::int)
  ) AS slot_start`
  const start = sql`slot_start`.mapWith(bookings.createdAt)
  const range = sql`tstzrange(slot_start, slot_start + make_interval(mins => ${minutes}::int))`

  const now = new Date()
  const latest = new Date(now.getTime() + maxDaysAhead * 24 * 60 * 60 * 1000)
  const open = selectOpenTime(db, arenaId, range).as('open')
  const price = selectPrice(db, arenaId, courts.id, range).as('price')
  const taken = db
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(
        eq(bookings.courtId, courts.id),
        inArray(bookings.status, ['pending', 'confirmed']),
        sql`${bookings.period} && ${range}`,
      ),
    )

  return db
    .select({ courtId: courts.id, start, priceCents: price.cents })
    .from(courts)
    .innerJoin(arenas, eq(arenas.id, courts.arenaId))
    .innerJoin(starts, sql`true`)
    .innerJoinLateral(open, gte(open.seconds, minutes * 60))
    .innerJoinLateral(price, gte(price.seconds, minutes * 60))
    .where(
      and(
        eq(courts.arenaId, arenaId),
        eq(arenas.status, 'approved'),
        inArray(courts.id, courtIds),
        sql`slot_start >= ${now.toISOString()}::timestamptz`,
        isStaff ? undefined : sql`slot_start <= ${latest.toISOString()}::timestamptz`,
        notExists(taken),
      ),
    )
    .orderBy(asc(courts.id), asc(sql`slot_start`))
}
