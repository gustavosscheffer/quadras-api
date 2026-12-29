import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import { arenaMembers, arenaStatus, arenas } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { hitRateLimit } from '../../rate-limit.ts'

// Só nomes de região: em fusos como "+03:00", o Postgres inverte o sinal.
const timezones = new Set(Intl.supportedValuesOf('timeZone'))

const createArenaSchema = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(3)
    .max(60)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    .describe('Nome curto e único, para o endereço da arena: letras sem acento, números e hífen'),
  timezone: z
    .string()
    .refine((name) => timezones.has(name), 'Fuso desconhecido.')
    .default('America/Sao_Paulo'),
})

const arenaSchema = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  timezone: z.string(),
  status: z.enum(arenaStatus.enumValues),
})

export async function arenaRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.post(
    '/',
    {
      schema: {
        tags: ['Arenas'],
        summary: 'Cria uma arena, que fica pendente até ser aprovada',
        description:
          'Quem cria vira dono e já pode configurar tudo. Até a aprovação, a arena não aparece para os clientes nem recebe reservas. O andamento sai em `GET /auth/me`.',
        security: bearerAuth,
        body: createArenaSchema,
        response: { 201: arenaSchema },
      },
    },
    async (request, reply) => {
      const user = await authenticate(db, request)
      // Cada arena criada é trabalho para quem aprova.
      await hitRateLimit(db, { key: `arena:user:${user.id}`, max: 10, minutes: 24 * 60 })

      try {
        const created = await db.transaction(async (tx) => {
          const [arena] = await tx
            .insert(arenas)
            .values({ ...request.body, createdBy: user.id })
            .returning()
          if (!arena) throw new Error('INSERT não devolveu a arena')
          await tx
            .insert(arenaMembers)
            .values({ arenaId: arena.id, userId: user.id, role: 'owner' })
          return arena
        })
        return reply.status(201).send(created)
      } catch (error) {
        if (violatesConstraint(error, 'arenas_slug_key')) {
          throw new AppError(409, 'ARENA_SLUG_TAKEN', 'Já existe uma arena com esse slug.')
        }
        throw error
      }
    },
  )
}
