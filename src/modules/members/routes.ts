import { and, asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertRole, authenticate, bearerAuth, type Role } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { arenaMembers, arenas, memberRole, users } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'

const id = z.coerce.number().int().positive()
const arenaParamsSchema = z.object({ arenaId: id })
const memberParamsSchema = z.object({ arenaId: id, userId: id })

const role = z.enum(memberRole.enumValues)
const memberSchema = z.object({
  userId: z.number(),
  name: z.string(),
  email: z.string(),
  role,
})

export async function memberRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Equipe'],
        summary: 'Lista a equipe da arena (dono e gerente)',
        description: 'Para pôr alguém na equipe, convide em `/arenas/:arenaId/access-invitations`.',
        security: bearerAuth,
        params: arenaParamsSchema,
        response: { 200: z.array(memberSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])

      return db
        .select({
          userId: users.id,
          name: users.name,
          email: users.email,
          role: arenaMembers.role,
        })
        .from(arenaMembers)
        .innerJoin(users, eq(users.id, arenaMembers.userId))
        .where(eq(arenaMembers.arenaId, arenaId))
        .orderBy(asc(users.name), asc(users.id))
    },
  )

  app.patch(
    '/:userId',
    {
      schema: {
        tags: ['Equipe'],
        summary: 'Muda o papel de alguém da equipe (dono)',
        security: bearerAuth,
        params: memberParamsSchema,
        body: z.object({ role }),
        response: { 200: memberSchema },
      },
    },
    async (request) => {
      const { arenaId, userId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner'])
      await changeMember(db, arenaId, userId, request.body.role)

      const [member] = await db
        .select({ userId: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, userId))
      if (!member) throw memberNotFound()
      return { ...member, role: request.body.role }
    },
  )

  app.delete(
    '/:userId',
    {
      schema: {
        tags: ['Equipe'],
        summary: 'Tira alguém da equipe (dono)',
        security: bearerAuth,
        params: memberParamsSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const { arenaId, userId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner'])
      await changeMember(db, arenaId, userId, null)
      return reply.status(204).send(null)
    },
  )
}

/** Troca o papel, ou tira da equipe quando `newRole` é `null`. */
async function changeMember(db: Db, arenaId: number, userId: number, newRole: Role | null) {
  const isMember = and(eq(arenaMembers.arenaId, arenaId), eq(arenaMembers.userId, userId))

  await db.transaction(async (tx) => {
    // Uma mudança por vez em cada arena: dois donos saindo ao mesmo tempo
    // passariam pela checagem abaixo e deixariam a arena sem dono.
    await tx
      .select({ id: arenas.id })
      .from(arenas)
      .where(eq(arenas.id, arenaId))
      .for('no key update')

    const [current] = await tx
      .select({ role: arenaMembers.role })
      .from(arenaMembers)
      .where(isMember)
    if (!current) throw memberNotFound()

    if (current.role === 'owner' && newRole !== 'owner') {
      const owners = await tx.$count(
        arenaMembers,
        and(eq(arenaMembers.arenaId, arenaId), eq(arenaMembers.role, 'owner')),
      )
      if (owners === 1) {
        throw new AppError(409, 'LAST_OWNER', 'A arena precisa ter pelo menos um dono.')
      }
    }

    if (newRole) await tx.update(arenaMembers).set({ role: newRole }).where(isMember)
    else await tx.delete(arenaMembers).where(isMember)
  })
}

const memberNotFound = () =>
  new AppError(404, 'MEMBER_NOT_FOUND', 'Essa pessoa não faz parte da equipe.')
