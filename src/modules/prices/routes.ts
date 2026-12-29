import { and, asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertArenaVisible, assertRole, authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { courts, priceRules } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import {
  endTimeSchema,
  findSlotProblem,
  formatTime,
  startTimeSchema,
  weekdaySchema,
} from '../../weekly.ts'

const id = z.coerce.number().int().positive()
const paramsSchema = z.object({ arenaId: id, courtId: id })

const pricesSchema = z.array(
  z.object({
    weekday: weekdaySchema,
    startsAt: startTimeSchema,
    endsAt: endTimeSchema,
    pricePerHourCents: z.number().int().min(0).max(1_000_000),
  }),
)
const replacePricesSchema = pricesSchema.max(200).superRefine((prices, ctx) => {
  const message = findSlotProblem(
    prices.map((p) => ({ weekday: p.weekday, start: p.startsAt, end: p.endsAt })),
  )
  if (message) ctx.addIssue({ code: 'custom', message })
})

export async function priceRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Preços'],
        summary: 'Mostra os preços por hora da quadra na semana',
        params: paramsSchema,
        response: { 200: pricesSchema },
      },
    },
    async (request) => {
      const { arenaId, courtId } = request.params
      await assertArenaVisible(db, request, arenaId)
      const [court] = await db
        .select({ id: courts.id })
        .from(courts)
        .where(and(eq(courts.id, courtId), eq(courts.arenaId, arenaId)))
      if (!court) throw courtNotFound()
      return listPrices(db, courtId)
    },
  )

  app.put(
    '/',
    {
      schema: {
        tags: ['Preços'],
        summary: 'Troca os preços da quadra na semana inteira (dono e gerente)',
        description:
          'Horário sem preço não pode ser reservado. Reservas já feitas mantêm o valor antigo.',
        security: bearerAuth,
        params: paramsSchema,
        body: replacePricesSchema,
        response: { 200: pricesSchema },
      },
    },
    async (request) => {
      const { arenaId, courtId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])

      return db.transaction(async (tx) => {
        // Uma troca por vez: duas simultâneas somariam as faixas das duas.
        const [court] = await tx
          .select({ id: courts.id })
          .from(courts)
          .where(and(eq(courts.id, courtId), eq(courts.arenaId, arenaId)))
          .for('no key update')
        if (!court) throw courtNotFound()
        await tx.delete(priceRules).where(eq(priceRules.courtId, courtId))
        if (request.body.length > 0) {
          await tx.insert(priceRules).values(request.body.map((p) => ({ ...p, courtId })))
        }
        return listPrices(tx, courtId)
      })
    },
  )
}

/** `price_rules` não tem `arena_id`: confira antes que a quadra é da arena. */
async function listPrices(db: Pick<Db, 'select'>, courtId: number) {
  const rows = await db
    .select()
    .from(priceRules)
    .where(eq(priceRules.courtId, courtId))
    .orderBy(asc(priceRules.weekday), asc(priceRules.startsAt))
  return rows.map(({ weekday, startsAt, endsAt, pricePerHourCents }) => ({
    weekday,
    startsAt: formatTime(startsAt),
    endsAt: formatTime(endsAt),
    pricePerHourCents,
  }))
}

const courtNotFound = () => new AppError(404, 'COURT_NOT_FOUND', 'Quadra não encontrada.')
