// Bloqueios e torneios: a equipe fecha uma ou mais quadras. Cada quadra é uma linha em bookings.
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertRole, authenticate, bearerAuth, type Role } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { formatPeriod, type Period } from '../../db/period.ts'
import { bookingKind, bookings, courts, users } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { maxBlockDays } from '../bookings/limits.ts'
import { arenaParamsSchema } from '../bookings/schemas.ts'

/** Quantas reservas o erro de conflito mostra. `conflictCount` tem o total. */
const MAX_CONFLICTS_SHOWN = 50
const DAY = 24 * 60 * 60 * 1000

const team: Role[] = ['owner', 'manager', 'reception']
const dateTime = z.iso.datetime({ offset: true })
const kind = z.enum(['block', 'tournament'])

const createBlockSchema = z
  .object({
    courtIds: z
      .array(z.number().int().positive())
      .min(1)
      .max(100)
      .transform((ids) => [...new Set(ids)]),
    kind: kind.default('block').describe('`block` para manutenção ou evento'),
    title: z.string().trim().min(1).max(100).describe('Motivo ou nome. Só a equipe vê'),
    startsAt: dateTime,
    endsAt: dateTime,
  })
  .refine((b) => new Date(b.endsAt) > new Date(b.startsAt), {
    path: ['endsAt'],
    message: 'O fim precisa ser depois do início.',
    abort: true,
  })
  .refine((b) => Date.parse(b.endsAt) - Date.parse(b.startsAt) <= maxBlockDays * DAY, {
    path: ['endsAt'],
    message: `O bloqueio pode ter no máximo ${maxBlockDays} dias.`,
  })

const blockSchema = z.object({
  id: z.number(),
  courtId: z.number(),
  kind: z.enum(bookingKind.enumValues),
  title: z.string().nullable(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
})

export async function blockRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.post(
    '/',
    {
      schema: {
        tags: ['Bloqueios e torneios'],
        summary: 'Fecha uma ou mais quadras (equipe da arena)',
        description:
          'Vale para qualquer horário, mesmo com a arena fechada. Se já houver reserva em alguma das quadras, nada é gravado, e o erro `BLOCK_CONFLICT` traz em `conflicts` o que está no caminho. Cancele essas reservas antes. Para liberar uma quadra, use `POST /arenas/{arenaId}/bookings/{bookingId}/cancel` com o `id` do bloqueio dela.',
        security: bearerAuth,
        params: arenaParamsSchema,
        body: createBlockSchema,
        response: { 201: z.array(blockSchema) },
      },
    },
    async (request, reply) => {
      const { arenaId } = request.params
      const { courtIds, kind, title, startsAt, endsAt } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, team)
      const period = { start: new Date(startsAt), end: new Date(endsAt) }
      // Pode já ter começado: a quadra que alagou agora precisa fechar agora.
      if (period.end.getTime() <= Date.now()) {
        throw new AppError(422, 'BOOKING_IN_PAST', 'Esse horário já passou.')
      }

      const created = await db.transaction(async (tx) => {
        // A mesma trava de `POST /bookings`. Em ordem de id, para dois bloqueios das mesmas
        // quadras não entrarem em deadlock. A quadra desativada também pode ser bloqueada.
        const found = await tx
          .select({ id: courts.id })
          .from(courts)
          .where(and(eq(courts.arenaId, arenaId), inArray(courts.id, courtIds)))
          .orderBy(asc(courts.id))
          .for('no key update')
        if (found.length !== courtIds.length) {
          throw new AppError(404, 'COURT_NOT_FOUND', 'Quadra não encontrada.')
        }
        const rows = await tx
          .insert(bookings)
          .values(
            found.map((court) => ({
              arenaId,
              courtId: court.id,
              kind,
              title,
              status: 'confirmed' as const,
              period,
              bookedBy: user.id,
            })),
          )
          // O banco decide o que está ocupado. Se faltou alguma quadra, o erro desfaz as outras.
          .onConflictDoNothing()
          .returning()
        if (rows.length !== found.length) {
          const ownIds = rows.map((row) => row.id)
          throw await conflictError(tx, arenaId, courtIds, period, ownIds)
        }
        return rows
      })
      return reply.status(201).send(created.map(toResponse))
    },
  )

  app.get(
    '/',
    {
      schema: {
        tags: ['Bloqueios e torneios'],
        summary: 'Lista os que ainda não terminaram (equipe da arena)',
        security: bearerAuth,
        params: arenaParamsSchema,
        response: { 200: z.array(blockSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, team)
      const rows = await db
        .select()
        .from(bookings)
        .where(
          and(
            eq(bookings.arenaId, arenaId),
            inArray(bookings.kind, kind.options),
            inArray(bookings.status, ['pending', 'confirmed']),
            sql`upper(${bookings.period}) > now()`,
          ),
        )
        .orderBy(asc(sql`lower(${bookings.period})`), asc(bookings.id))
      return rows.map(toResponse)
    },
  )
}

/** Monta o erro com o que está no caminho, sem contar o que o próprio pedido gravou (`ownIds`). */
async function conflictError(
  tx: Pick<Db, 'select' | '$count'>,
  arenaId: number,
  courtIds: number[],
  period: Period,
  ownIds: number[],
) {
  const inTheWay = and(
    eq(bookings.arenaId, arenaId),
    inArray(bookings.courtId, courtIds),
    inArray(bookings.status, ['pending', 'confirmed']),
    sql`${bookings.period} && ${formatPeriod(period)}::tstzrange`,
    notInArray(bookings.id, ownIds),
  )
  const rows = await tx
    .select({ booking: bookings, courtName: courts.name, bookedByName: users.name })
    .from(bookings)
    .innerJoin(courts, eq(courts.id, bookings.courtId))
    .leftJoin(users, eq(users.id, bookings.bookedBy))
    .where(inTheWay)
    .orderBy(asc(sql`lower(${bookings.period})`), asc(bookings.id))
    .limit(MAX_CONFLICTS_SHOWN)
  return new AppError(
    409,
    'BLOCK_CONFLICT',
    'Já existem reservas nesse horário. Cancele-as antes de bloquear.',
    {},
    {
      conflictCount: await tx.$count(bookings, inTheWay),
      conflicts: rows.map(({ booking, courtName, bookedByName }) => ({
        ...toResponse(booking),
        courtName,
        // Em bloqueio, torneio e aula, `booked_by` é alguém da equipe.
        customerName: booking.kind === 'rental' ? bookedByName : null,
      })),
    },
  )
}

function toResponse({ id, courtId, kind, title, period }: typeof bookings.$inferSelect) {
  return {
    id,
    courtId,
    kind,
    title,
    startsAt: period.start.toISOString(),
    endsAt: period.end.toISOString(),
  }
}
