import { and, asc, eq, isNotNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { arenaNotFound, authenticateAdmin, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { arenaStatus, arenas, users } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { registrationResponse } from '../arenas/routes.ts'
import { notifyArenaReviewed } from '../notifications/notify.ts'

const id = z.coerce.number().int().positive()
const arenaParamsSchema = z.object({ arenaId: id })

const status = z.enum(arenaStatus.enumValues)
const adminSchema = z.object({ userId: z.number(), name: z.string(), email: z.string() })
const reviewedArenaSchema = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  status,
  rejectionReason: z.string().nullable(),
})
const listedArenaSchema = reviewedArenaSchema.extend({
  ...registrationResponse.shape,
  timezone: z.string(),
  createdAt: z.iso.datetime(),
  createdBy: adminSchema.nullable().describe('Vazio nas arenas criadas antes da aprovação existir'),
})

export async function adminRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/arenas',
    {
      schema: {
        tags: ['Administração'],
        summary: 'Lista as arenas e os dados de cadastro, da mais antiga para a mais nova',
        security: bearerAuth,
        querystring: z.object({ status: status.default('pending') }),
        response: { 200: z.array(listedArenaSchema) },
      },
    },
    async (request) => {
      await authenticateAdmin(db, request)
      const rows = await db
        .select({
          arena: arenas,
          createdBy: { userId: users.id, name: users.name, email: users.email },
        })
        .from(arenas)
        .leftJoin(users, eq(users.id, arenas.createdBy))
        .where(eq(arenas.status, request.query.status))
        .orderBy(asc(arenas.createdAt), asc(arenas.id))
      return rows.map(({ arena, createdBy }) => ({
        ...arena,
        createdAt: arena.createdAt.toISOString(),
        createdBy,
      }))
    },
  )

  app.post(
    '/arenas/:arenaId/approve',
    {
      schema: {
        tags: ['Administração'],
        summary: 'Aprova uma arena pendente ou recusada',
        description: 'A partir daí ela aparece para os clientes e recebe reservas. Não tem volta.',
        security: bearerAuth,
        params: arenaParamsSchema,
        response: { 200: reviewedArenaSchema },
      },
    },
    async (request) => {
      const admin = await authenticateAdmin(db, request)
      return reviewArena(db, request.params.arenaId, admin.id, null)
    },
  )

  app.post(
    '/arenas/:arenaId/reject',
    {
      schema: {
        tags: ['Administração'],
        summary: 'Recusa uma arena, com o motivo que a equipe dela vai ver',
        description: 'Ela ainda pode ser aprovada depois. Uma arena já aprovada não é recusada.',
        security: bearerAuth,
        params: arenaParamsSchema,
        body: z.object({ reason: z.string().trim().min(1).max(500) }),
        response: { 200: reviewedArenaSchema },
      },
    },
    async (request) => {
      const admin = await authenticateAdmin(db, request)
      return reviewArena(db, request.params.arenaId, admin.id, request.body.reason)
    },
  )

  app.get(
    '/admins',
    {
      schema: {
        tags: ['Administração'],
        summary: 'Lista os administradores da plataforma',
        security: bearerAuth,
        response: { 200: z.array(adminSchema) },
      },
    },
    async (request) => {
      await authenticateAdmin(db, request)
      return db
        .select({ userId: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.platformAdmin, true))
        .orderBy(asc(users.name), asc(users.id))
    },
  )

  app.post(
    '/admins',
    {
      schema: {
        tags: ['Administração'],
        summary: 'Torna administrador alguém que já tem conta',
        security: bearerAuth,
        body: z.object({ email: z.string().trim().toLowerCase().pipe(z.email()) }),
        response: { 201: adminSchema },
      },
    },
    async (request, reply) => {
      await authenticateAdmin(db, request)
      const admin = await makeAdmin(db, request.body.email)
      if (!admin) {
        throw new AppError(422, 'USER_NOT_FOUND', 'Não existe conta confirmada com esse e-mail.')
      }
      return reply.status(201).send(admin)
    },
  )

  app.delete(
    '/admins/:userId',
    {
      schema: {
        tags: ['Administração'],
        summary: 'Tira o nível de administrador de alguém',
        security: bearerAuth,
        params: z.object({ userId: id }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      await authenticateAdmin(db, request)
      await removeAdmin(db, request.params.userId)
      return reply.status(204).send(null)
    },
  )
}

/** Devolve `undefined` se não há conta confirmada com o e-mail. Repetir não é erro. */
export async function makeAdmin(db: Db, email: string) {
  // Sem a confirmação, o nível iria para quem cadastrou o e-mail de outra pessoa.
  const [admin] = await db
    .update(users)
    .set({ platformAdmin: true })
    .where(
      and(eq(sql`lower(${users.email})`, email.toLowerCase()), isNotNull(users.emailVerifiedAt)),
    )
    .returning({ userId: users.id, name: users.name, email: users.email })
  return admin
}

/** Aprova, ou recusa quando há motivo. */
async function reviewArena(db: Db, arenaId: number, adminId: number, reason: string | null) {
  return db.transaction(async (tx) => {
    // Com a linha travada, uma recusa simultânea não desfaz a aprovação.
    const [arena] = await tx
      .select()
      .from(arenas)
      .where(eq(arenas.id, arenaId))
      .for('no key update')
    if (!arena) throw arenaNotFound()
    if (arena.status === 'approved') {
      if (reason === null) return arena
      throw new AppError(409, 'ARENA_ALREADY_APPROVED', 'Essa arena já foi aprovada.')
    }

    const [reviewed] = await tx
      .update(arenas)
      .set({
        status: reason === null ? 'approved' : 'rejected',
        rejectionReason: reason,
        reviewedBy: adminId,
        reviewedAt: new Date(),
      })
      .where(eq(arenas.id, arenaId))
      .returning()
    if (!reviewed) throw new Error('UPDATE não devolveu a arena')
    await notifyArenaReviewed(tx, reviewed)
    return reviewed
  })
}

async function removeAdmin(db: Db, userId: number) {
  await db.transaction(async (tx) => {
    // Travar todos, sempre na mesma ordem, impede que dois saiam ao mesmo tempo e não sobre nenhum.
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.platformAdmin, true))
      .orderBy(asc(users.id))
      .for('no key update')
    if (!admins.some((admin) => admin.id === userId)) {
      throw new AppError(404, 'ADMIN_NOT_FOUND', 'Essa pessoa não é administradora.')
    }
    if (admins.length === 1) {
      throw new AppError(409, 'LAST_ADMIN', 'A plataforma precisa ter pelo menos um administrador.')
    }
    await tx.update(users).set({ platformAdmin: false }).where(eq(users.id, userId))
  })
}
