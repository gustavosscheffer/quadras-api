import { and, asc, eq, isNull } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { assertRole, authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { plain } from '../../db/plain.ts'
import { arenaTeachers, classGroups, teachers, users } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'

const id = z.coerce.number().int().positive()
const paramsSchema = z.object({ arenaId: id })

const teacherSchema = z.object({
  id: z.number().describe('Id de professor, diferente do id da conta'),
  name: z.string(),
  email: z.string(),
  bio: z.string().nullable(),
  active: z.boolean().describe('`false` para quem não dá mais aula nesta arena'),
})

const teacherColumns = {
  id: teachers.id,
  name: users.name,
  email: users.email,
  bio: teachers.bio,
  active: arenaTeachers.active,
}

export async function teacherRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Professores'],
        summary: 'Lista os professores da arena (equipe da arena)',
        description:
          'Para pôr um professor na arena, convide em `/arenas/:arenaId/access-invitations`. Ser professor não dá acesso de equipe: ele vê só os alunos vinculados a ele.',
        security: bearerAuth,
        params: paramsSchema,
        querystring: z.object({
          includeInactive: z.stringbool().default(false).describe('`true` traz os desativados'),
        }),
        response: { 200: z.array(teacherSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])

      return selectTeachers(db)
        .where(
          and(
            eq(arenaTeachers.arenaId, arenaId),
            isNull(users.deletedAt),
            request.query.includeInactive ? undefined : eq(arenaTeachers.active, true),
          ),
        )
        .orderBy(asc(plain(users.name)), asc(teachers.id))
    },
  )

  app.patch(
    '/:teacherId',
    {
      schema: {
        tags: ['Professores'],
        summary: 'Desativa ou reativa um professor nesta arena (dono e gerente)',
        description:
          'O professor desativado perde o acesso aos alunos da arena na hora. Os vínculos ficam guardados e voltam se ele for reativado. Quem ainda tem turma ativa não pode ser desativado. Outras arenas não mudam.',
        security: bearerAuth,
        params: paramsSchema.extend({ teacherId: id }),
        body: z.object({ active: z.boolean() }),
        response: { 200: teacherSchema },
      },
    },
    async (request) => {
      const { arenaId, teacherId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])

      const isTeacher = and(
        eq(arenaTeachers.arenaId, arenaId),
        eq(arenaTeachers.teacherId, teacherId),
      )
      return db.transaction(async (tx) => {
        // Primeiro o UPDATE: ele espera quem estiver criando uma turma para este professor.
        await tx.update(arenaTeachers).set({ active: request.body.active }).where(isTeacher)
        const groups = await tx.$count(
          classGroups,
          and(
            eq(classGroups.arenaId, arenaId),
            eq(classGroups.teacherId, teacherId),
            eq(classGroups.active, true),
          ),
        )
        if (!request.body.active && groups > 0) {
          throw new AppError(
            409,
            'TEACHER_HAS_CLASSES',
            'Esse professor ainda tem turmas. Troque o professor delas ou encerre-as antes.',
          )
        }
        // Quem excluiu a conta não volta a dar aula.
        const [teacher] = await selectTeachers(tx).where(and(isTeacher, isNull(users.deletedAt)))
        if (!teacher) throw teacherNotFound()
        return teacher
      })
    },
  )
}

/**
 * Trava o professor até o fim da transação e confere se ele dá aula na arena. Uma mudança de
 * agenda por vez evita o deadlock na constraint `sessions_teacher_no_overlap`, que vale entre
 * arenas. Chame sempre depois de travar a turma e a quadra.
 */
export async function lockActiveTeacher(
  tx: Pick<Db, 'select'>,
  arenaId: number,
  teacherId: number,
  status = 404,
) {
  const [teacher] = await tx
    .select({ active: arenaTeachers.active })
    .from(arenaTeachers)
    .innerJoin(teachers, eq(teachers.id, arenaTeachers.teacherId))
    .where(and(eq(arenaTeachers.arenaId, arenaId), eq(arenaTeachers.teacherId, teacherId)))
    .for('no key update')
  if (!teacher) throw teacherNotFound(status)
  if (!teacher.active) {
    throw new AppError(409, 'TEACHER_INACTIVE', 'Esse professor está desativado nesta arena.')
  }
}

const selectTeachers = (db: Pick<Db, 'select'>) =>
  db
    .select(teacherColumns)
    .from(arenaTeachers)
    .innerJoin(teachers, eq(teachers.id, arenaTeachers.teacherId))
    .innerJoin(users, eq(users.id, teachers.userId))

export const teacherNotFound = (status = 404) =>
  new AppError(status, 'TEACHER_NOT_FOUND', 'Professor não encontrado.')
