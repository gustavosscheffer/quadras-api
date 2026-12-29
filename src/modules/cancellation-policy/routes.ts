import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  arenaNotFound,
  assertArenaVisible,
  assertRole,
  authenticate,
  bearerAuth,
} from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { arenas } from '../../db/schema.ts'
import { bookingLimits } from '../bookings/limits.ts'

const paramsSchema = z.object({ arenaId: z.coerce.number().int().positive() })

const policySchema = z.object({
  noticeHours: z
    .number()
    .int()
    .min(0)
    // Acima disso o cliente nunca poderia cancelar. O banco tem o mesmo limite.
    .max(bookingLimits.maxDaysAhead * 24)
    .describe('Até quantas horas antes do início o cliente pode cancelar'),
})

export async function cancellationPolicyRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Prazo de cancelamento'],
        summary: 'Mostra o prazo para o cliente cancelar',
        params: paramsSchema,
        response: { 200: policySchema },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      await assertArenaVisible(db, request, arenaId)
      return { noticeHours: await findNoticeHours(db, arenaId) }
    },
  )

  app.put(
    '/',
    {
      schema: {
        tags: ['Prazo de cancelamento'],
        summary: 'Muda o prazo para o cliente cancelar (dono e gerente)',
        description:
          'Com 0, o cliente cancela até a hora de começar. O prazo novo vale também para as reservas já feitas. A equipe da arena cancela a qualquer momento.',
        security: bearerAuth,
        params: paramsSchema,
        body: policySchema,
        response: { 200: policySchema },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const { noticeHours } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])
      await db
        .update(arenas)
        .set({ cancellationNoticeHours: noticeHours })
        .where(eq(arenas.id, arenaId))
      return { noticeHours }
    },
  )
}

export async function findNoticeHours(db: Pick<Db, 'select'>, arenaId: number) {
  const [arena] = await db
    .select({ noticeHours: arenas.cancellationNoticeHours })
    .from(arenas)
    .where(eq(arenas.id, arenaId))
  if (!arena) throw arenaNotFound()
  return arena.noticeHours
}
