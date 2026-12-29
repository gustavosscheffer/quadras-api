// Módulo de exemplo: use como referência para escrever o de reservas.
import { and, asc, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertRole, authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import { arenas, courtSports, courts, sports } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'

const paramsSchema = z.object({ arenaId: z.coerce.number().int().positive() })

const courtSchema = z.object({
  id: z.number(),
  name: z.string(),
  covered: z.boolean(),
  sportIds: z.array(z.number()),
})

const createCourtSchema = z.object({
  name: z.string().trim().min(1).max(60),
  covered: z.boolean().default(false),
  sportIds: z
    .array(z.number().int().positive())
    .min(1)
    .transform((ids) => [...new Set(ids)]),
})

export async function courtRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Quadras'],
        summary: 'Lista as quadras ativas da arena',
        params: paramsSchema,
        response: { 200: z.array(courtSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      await assertArenaExists(db, arenaId)

      const rows = await db
        .select()
        .from(courts)
        .where(and(eq(courts.arenaId, arenaId), eq(courts.active, true)))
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

      const found = await db.$count(sports, inArray(sports.id, sportIds))
      if (found !== sportIds.length) {
        throw new AppError(422, 'SPORT_NOT_FOUND', 'Modalidade não encontrada.')
      }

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
        // Deixar o banco decidir evita a corrida entre "verificar" e "inserir".
        if (violatesConstraint(error, 'courts_arena_id_name_key')) {
          throw new AppError(409, 'COURT_NAME_TAKEN', 'Já existe uma quadra com esse nome.')
        }
        throw error
      }
    },
  )
}

export async function assertArenaExists(db: Db, arenaId: number) {
  const [arena] = await db.select({ id: arenas.id }).from(arenas).where(eq(arenas.id, arenaId))
  if (!arena) throw new AppError(404, 'ARENA_NOT_FOUND', 'Arena não encontrada.')
}
