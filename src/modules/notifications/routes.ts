import { createHash, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { notificationKind, notifications, users } from '../../db/schema.ts'
import type { SendEmail } from '../../email.ts'
import { AppError } from '../../errors.ts'
import { sendNotifications } from './send.ts'

const PAGE_SIZE = 50

const notificationSchema = z.object({
  id: z.number(),
  kind: z.enum(notificationKind.enumValues),
  title: z.string(),
  body: z.string(),
  arenaId: z.number(),
  bookingId: z.number().nullable(),
  recurringBookingId: z.number().nullable(),
  createdAt: z.iso.datetime(),
  readAt: z.iso.datetime().nullable().describe('Vazio enquanto não foi lido'),
})
const settingsSchema = z.object({
  bookingReminders: z.boolean().describe('Lembrete por e-mail e na lista, 3 horas antes do jogo'),
})

type Options = { db: Db; sendEmail: SendEmail; cronSecret?: string }

export async function notificationRoutes(
  instance: FastifyInstance,
  { db, sendEmail, cronSecret }: Options,
) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Avisos'],
        summary: 'Lista os seus avisos, do mais novo para o mais antigo',
        description: `Cada página tem até ${PAGE_SIZE}, e uma página vazia indica o fim. \`unreadCount\` conta todos os não lidos, em qualquer página.`,
        security: bearerAuth,
        querystring: z.object({
          unread: z.stringbool().default(false).describe('`true` mostra só os não lidos'),
          page: z.coerce.number().int().min(1).max(10_000).default(1),
        }),
        response: {
          200: z.object({
            unreadCount: z.number().int(),
            notifications: z.array(notificationSchema),
          }),
        },
      },
    },
    async (request) => {
      const { unread, page } = request.query
      const user = await authenticate(db, request)
      const mine = eq(notifications.userId, user.id)
      const isUnread = and(mine, isNull(notifications.readAt))
      const rows = await db
        .select()
        .from(notifications)
        .where(unread ? isUnread : mine)
        .orderBy(desc(notifications.id))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE)
      return {
        unreadCount: await db.$count(notifications, isUnread),
        notifications: rows.map(toResponse),
      }
    },
  )

  app.post(
    '/:notificationId/read',
    {
      schema: {
        tags: ['Avisos'],
        summary: 'Marca um aviso como lido',
        security: bearerAuth,
        params: z.object({ notificationId: z.coerce.number().int().positive() }),
        response: { 200: notificationSchema },
      },
    },
    async (request) => {
      const user = await authenticate(db, request)
      const [row] = await db
        .update(notifications)
        // Repetir não muda a hora da primeira leitura.
        .set({ readAt: sql`coalesce(${notifications.readAt}, now())` })
        .where(
          and(
            eq(notifications.id, request.params.notificationId),
            eq(notifications.userId, user.id),
          ),
        )
        .returning()
      if (!row) throw new AppError(404, 'NOTIFICATION_NOT_FOUND', 'Aviso não encontrado.')
      return toResponse(row)
    },
  )

  app.post(
    '/read-all',
    {
      schema: {
        tags: ['Avisos'],
        summary: 'Marca todos os seus avisos como lidos',
        security: bearerAuth,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const user = await authenticate(db, request)
      await db
        .update(notifications)
        .set({ readAt: sql`now()` })
        .where(and(eq(notifications.userId, user.id), isNull(notifications.readAt)))
      return reply.status(204).send(null)
    },
  )

  app.get(
    '/settings',
    {
      schema: {
        tags: ['Avisos'],
        summary: 'Mostra se o lembrete antes do jogo está ligado',
        security: bearerAuth,
        response: { 200: settingsSchema },
      },
    },
    async (request) => {
      const { id } = await authenticate(db, request)
      const [settings] = await db
        .select({ bookingReminders: users.bookingReminders })
        .from(users)
        .where(eq(users.id, id))
      if (!settings) throw new Error('A conta logada não existe')
      return settings
    },
  )

  app.put(
    '/settings',
    {
      schema: {
        tags: ['Avisos'],
        summary: 'Liga ou desliga o lembrete antes do jogo',
        security: bearerAuth,
        body: settingsSchema,
        response: { 200: settingsSchema },
      },
    },
    async (request) => {
      const { id } = await authenticate(db, request)
      const { bookingReminders } = request.body
      await db.update(users).set({ bookingReminders }).where(eq(users.id, id))
      return { bookingReminders }
    },
  )

  // Para hospedagem sem processo sempre ligado, como a Vercel, cujo agendador só faz GET.
  // Sem CRON_SECRET a rota não existe.
  if (cronSecret) {
    app.get(
      '/send',
      {
        schema: {
          hide: true,
          response: { 200: z.object({ sent: z.number(), failed: z.number() }) },
        },
      },
      async (request) => {
        if (!sameText(request.headers.authorization ?? '', `Bearer ${cronSecret}`)) {
          throw new AppError(401, 'UNAUTHENTICATED', 'Segredo inválido.')
        }
        return sendNotifications(db, sendEmail)
      },
    )
  }
}

/** Compara sem revelar, pelo tempo de resposta, quanto do segredo está certo. */
function sameText(a: string, b: string) {
  const digest = (text: string) => createHash('sha256').update(text).digest()
  return timingSafeEqual(digest(a), digest(b))
}

const toResponse = (row: typeof notifications.$inferSelect) => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  readAt: row.readAt?.toISOString() ?? null,
})
