// Módulo de exemplo: use como referência para escrever o de reservas.
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertArenaVisible, assertRole, authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import { bookings, courtSports, courts, sports } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'

const id = z.coerce.number().int().positive()
const paramsSchema = z.object({ arenaId: id })

const courtSchema = z.object({
  id: z.number(),
  name: z.string(),
  covered: z.boolean(),
  active: z.boolean(),
  sportIds: z.array(z.number()),
})

const updatedCourtSchema = courtSchema.extend({
  upcomingBookings: z
    .number()
    .int()
    .describe('Reservas de clientes que ainda vão acontecer nela. Desativar não as cancela'),
})

const courtFields = z.object({
  name: z.string().trim().min(1).max(60),
  covered: z.boolean(),
  sportIds: z
    .array(z.number().int().positive())
    .min(1)
    .transform((ids) => [...new Set(ids)]),
})
const createCourtSchema = courtFields.extend({ covered: z.boolean().default(false) })
const updateCourtSchema = courtFields
  .extend({ active: z.boolean().describe('`false` tira a quadra da lista e não aceita reservas') })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Mande pelo menos um campo.')

export async function courtRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Quadras'],
        summary: 'Lista as quadras ativas da arena',
        // O login é opcional: o objeto vazio diz isso ao /docs.
        security: [{}, { bearerAuth: [] }],
        params: paramsSchema,
        querystring: z.object({
          includeInactive: z
            .stringbool()
            .default(false)
            .describe('`true` traz também as desativadas (equipe da arena)'),
        }),
        response: { 200: z.array(courtSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const { includeInactive } = request.query
      if (includeInactive) {
        const user = await authenticate(db, request)
        await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])
      } else {
        await assertArenaVisible(db, request, arenaId)
      }

      const rows = await db
        .select()
        .from(courts)
        .where(
          and(eq(courts.arenaId, arenaId), includeInactive ? undefined : eq(courts.active, true)),
        )
        .orderBy(asc(courts.name))

      const links = await db
        .select()
        .from(courtSports)
        .where(
          inArray(
            courtSports.courtId,
            rows.map((c) => c.id),
          ),
        )

      return rows.map((court) => ({
        ...court,
        sportIds: links.filter((l) => l.courtId === court.id).map((l) => l.sportId),
      }))
    },
  )

  app.post(
    '/',
    {
      schema: {
        tags: ['Quadras'],
        summary: 'Cadastra uma quadra (dono e gerente)',
        security: bearerAuth,
        params: paramsSchema,
        body: createCourtSchema,
        response: { 201: courtSchema },
      },
    },
    async (request, reply) => {
      const { arenaId } = request.params
      const { name, covered, sportIds } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])

      await assertSportsExist(db, sportIds)

      try {
        // Quadra e modalidades entram juntas ou não entram.
        const court = await db.transaction(async (tx) => {
          const [created] = await tx.insert(courts).values({ arenaId, name, covered }).returning()
          if (!created) throw new Error('INSERT não devolveu a quadra')
          await tx
            .insert(courtSports)
            .values(sportIds.map((sportId) => ({ courtId: created.id, sportId })))
          return created
        })
        return reply.status(201).send({ ...court, sportIds })
      } catch (error) {
        throw translateNameTaken(error)
      }
    },
  )

  app.patch(
    '/:courtId',
    {
      schema: {
        tags: ['Quadras'],
        summary: 'Muda o nome e os dados de uma quadra, ou a desativa (dono e gerente)',
        description:
          'Mande só o que mudou. A quadra desativada não recebe reservas novas, mas as que já foram feitas continuam valendo: `upcomingBookings` diz quantas são. Para trazê-la de volta, mande `active: true`.',
        security: bearerAuth,
        params: paramsSchema.extend({ courtId: id }),
        body: updateCourtSchema,
        response: { 200: updatedCourtSchema },
      },
    },
    async (request) => {
      const { arenaId, courtId } = request.params
      const { sportIds, ...changes } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])
      if (sportIds) await assertSportsExist(db, sportIds)

      try {
        return await db.transaction(async (tx) => {
          const isCourt = and(eq(courts.id, courtId), eq(courts.arenaId, arenaId))
          // A mesma trava de quem reserva: depois dela, nenhuma reserva nova entra na contagem.
          const [current] = await tx.select().from(courts).where(isCourt).for('no key update')
          if (!current) throw new AppError(404, 'COURT_NOT_FOUND', 'Quadra não encontrada.')
          if (Object.keys(changes).length > 0) {
            await tx.update(courts).set(changes).where(isCourt)
          }
          if (sportIds) {
            await tx.delete(courtSports).where(eq(courtSports.courtId, courtId))
            await tx.insert(courtSports).values(sportIds.map((sportId) => ({ courtId, sportId })))
          }
          const links = await tx.select().from(courtSports).where(eq(courtSports.courtId, courtId))
          const upcomingBookings = await tx.$count(
            bookings,
            and(
              eq(bookings.courtId, courtId),
              eq(bookings.kind, 'rental'),
              inArray(bookings.status, ['pending', 'confirmed']),
              sql`upper(${bookings.period}) > now()`,
            ),
          )
          return {
            ...current,
            ...changes,
            sportIds: links.map((link) => link.sportId),
            upcomingBookings,
          }
        })
      } catch (error) {
        throw translateNameTaken(error)
      }
    },
  )
}

async function assertSportsExist(db: Db, sportIds: number[]) {
  const found = await db.$count(sports, inArray(sports.id, sportIds))
  if (found !== sportIds.length) {
    throw new AppError(422, 'SPORT_NOT_FOUND', 'Modalidade não encontrada.')
  }
}

/** Deixar o banco decidir evita a corrida entre "verificar" e "gravar". */
const translateNameTaken = (error: unknown) =>
  violatesConstraint(error, 'courts_arena_id_name_key')
    ? new AppError(409, 'COURT_NAME_TAKEN', 'Já existe uma quadra com esse nome.')
    : error
