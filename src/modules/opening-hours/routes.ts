import { asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertRole, authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { arenas, openingHours } from '../../db/schema.ts'
import {
  endTimeSchema,
  findSlotProblem,
  formatTime,
  startTimeSchema,
  weekdaySchema,
} from '../../weekly.ts'
import { assertArenaExists } from '../courts/routes.ts'

const paramsSchema = z.object({ arenaId: z.coerce.number().int().positive() })

const openingHoursSchema = z.array(
  z.object({ weekday: weekdaySchema, opensAt: startTimeSchema, closesAt: endTimeSchema }),
)
const replaceOpeningHoursSchema = openingHoursSchema.max(50).superRefine((hours, ctx) => {
  const message = findSlotProblem(
    hours.map((h) => ({ weekday: h.weekday, start: h.opensAt, end: h.closesAt })),
  )
  if (message) ctx.addIssue({ code: 'custom', message })
})

export async function openingHoursRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Horário de funcionamento'],
        summary: 'Mostra o horário de funcionamento da semana',
        params: paramsSchema,
        response: { 200: openingHoursSchema },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      await assertArenaExists(db, arenaId)
      return listOpeningHours(db, arenaId)
    },
  )

  app.put(
    '/',
    {
      schema: {
        tags: ['Horário de funcionamento'],
        summary: 'Troca o horário da semana inteira (dono e gerente)',
        description:
          'Dia sem faixa fica fechado. Um dia pode ter mais de uma faixa. Reservas já feitas não mudam.',
        security: bearerAuth,
        params: paramsSchema,
        body: replaceOpeningHoursSchema,
        response: { 200: openingHoursSchema },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])

      return db.transaction(async (tx) => {
        // Uma troca por vez: duas simultâneas somariam as faixas das duas.
        await tx
          .select({ id: arenas.id })
          .from(arenas)
          .where(eq(arenas.id, arenaId))
          .for('no key update')
        await tx.delete(openingHours).where(eq(openingHours.arenaId, arenaId))
        if (request.body.length > 0) {
          await tx.insert(openingHours).values(request.body.map((h) => ({ ...h, arenaId })))
        }
        return listOpeningHours(tx, arenaId)
      })
    },
  )
}

async function listOpeningHours(db: Pick<Db, 'select'>, arenaId: number) {
  const rows = await db
    .select()
    .from(openingHours)
    .where(eq(openingHours.arenaId, arenaId))
    .orderBy(asc(openingHours.weekday), asc(openingHours.opensAt))
  return rows.map(({ weekday, opensAt, closesAt }) => ({
    weekday,
    opensAt: formatTime(opensAt),
    closesAt: formatTime(closesAt),
  }))
}
