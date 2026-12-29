import { and, asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { arenaStatus, arenas, arenaTeachers, teachers } from '../../db/schema.ts'
import { teacherNotFound } from '../teachers/routes.ts'

const teachingSchema = z.object({
  teacherId: z.number(),
  bio: z.string().nullable(),
  arenas: z
    .array(
      z.object({
        id: z.number(),
        name: z.string(),
        timezone: z.string(),
        status: z.enum(arenaStatus.enumValues),
      }),
    )
    .describe('Onde a pessoa dá aula hoje'),
})

/** O que é do próprio professor e não de uma arena. */
export async function teachingRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Professores'],
        summary: 'Mostra o seu cadastro de professor e as arenas em que dá aula',
        description: 'Os alunos de cada arena saem em `GET /arenas/:arenaId/students`.',
        security: bearerAuth,
        response: { 200: teachingSchema },
      },
    },
    async (request) => {
      const user = await authenticate(db, request)
      return loadTeaching(db, user.id)
    },
  )

  app.patch(
    '/',
    {
      schema: {
        tags: ['Professores'],
        summary: 'Muda a sua apresentação de professor',
        description: 'É uma só para todas as arenas, por isso só o próprio professor a escreve.',
        security: bearerAuth,
        body: z.object({ bio: z.string().trim().min(1).max(1000).nullable() }),
        response: { 200: teachingSchema },
      },
    },
    async (request) => {
      const user = await authenticate(db, request)
      await db.update(teachers).set({ bio: request.body.bio }).where(eq(teachers.userId, user.id))
      return loadTeaching(db, user.id)
    },
  )
}

async function loadTeaching(db: Db, userId: number) {
  const [teacher] = await db.select().from(teachers).where(eq(teachers.userId, userId))
  if (!teacher) throw teacherNotFound()
  const rows = await db
    .select({
      id: arenas.id,
      name: arenas.name,
      timezone: arenas.timezone,
      status: arenas.status,
    })
    .from(arenaTeachers)
    .innerJoin(arenas, eq(arenas.id, arenaTeachers.arenaId))
    .where(and(eq(arenaTeachers.teacherId, teacher.id), eq(arenaTeachers.active, true)))
    .orderBy(asc(arenas.name), asc(arenas.id))
  return { teacherId: teacher.id, bio: teacher.bio, arenas: rows }
}
