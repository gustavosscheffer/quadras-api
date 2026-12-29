import { and, asc, eq, exists, inArray, isNotNull, isNull, ne, type SQL, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  assertRole,
  authenticate,
  bearerAuth,
  findViewer,
  forbidden,
  staffViewer,
  type Viewer,
} from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import { plain } from '../../db/plain.ts'
import {
  arenas,
  arenaTeachers,
  classGroups,
  enrollments,
  sports,
  studentLevels,
  students,
  teacherStudents,
  teachers,
  users,
} from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { endEnrollments } from '../class-groups/enrollments.ts'
import { lockActiveTeacher } from '../teachers/routes.ts'
import {
  arenaParamsSchema,
  levelsSchema,
  linkParamsSchema,
  listQuerySchema,
  studentDetailSchema,
  studentParamsSchema,
  studentSchema,
  updateStudentSchema,
} from './schemas.ts'

const PAGE_SIZE = 50

export async function studentRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Alunos'],
        summary: 'Lista os alunos da arena (equipe) ou os seus alunos (professor)',
        description: `Em ordem alfabética. A busca por nome ignora acentos e maiúsculas. Cada página tem até ${PAGE_SIZE}, e uma página vazia indica o fim.`,
        security: bearerAuth,
        params: arenaParamsSchema,
        querystring: listQuerySchema,
        response: { 200: z.array(studentSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const { name, teacherId, includeInactive, page } = request.query
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)

      return loadStudents(db, arenaId, viewer, {
        where: and(
          includeInactive ? undefined : eq(students.active, true),
          name ? sql`strpos(${plain(studentName)}, ${plain(name)}) > 0` : undefined,
          teacherId ? isStudentOf(db, teacherId) : undefined,
        ),
        page,
      })
    },
  )

  app.get(
    '/:studentId',
    {
      schema: {
        tags: ['Alunos'],
        summary: 'Mostra um aluno (equipe da arena e professor dele)',
        security: bearerAuth,
        params: studentParamsSchema,
        response: { 200: studentDetailSchema },
      },
    },
    async (request) => {
      const { arenaId, studentId } = request.params
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)
      const student = await loadStudent(db, arenaId, studentId, viewer)
      if (viewer.teacherId === null) return student

      const [link] = await db
        .select({ notes: teacherStudents.notes })
        .from(teacherStudents)
        .where(isCurrentLink(arenaId, viewer.teacherId, studentId))
      return { ...student, notes: link?.notes }
    },
  )

  app.patch(
    '/:studentId',
    {
      schema: {
        tags: ['Alunos'],
        summary: 'Desativa ou reativa um aluno (equipe da arena)',
        description:
          'Nome, telefone e data de nascimento vêm da conta, e só o aluno os corrige. O aluno desativado some das listas, inclusive da do professor, e as matrículas dele acabam, o que abre a vaga nas turmas. Com `active: true` ele volta, sem as matrículas. Quem não tem conta volta por convite.',
        security: bearerAuth,
        params: studentParamsSchema,
        body: updateStudentSchema,
        response: { 200: studentSchema },
      },
    },
    async (request) => {
      const { arenaId, studentId } = request.params
      const changes = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])

      await db.transaction(async (tx) => {
        if (changes.active === false) await endEnrollments(tx, arenaId, studentId)
        await tx.update(students).set(changes).where(isStudent(arenaId, studentId))
        if (changes.active) await assertHasAccount(tx, arenaId, studentId)
      })
      return loadStudent(db, arenaId, studentId, staffViewer)
    },
  )

  app.put(
    '/:studentId/levels',
    {
      schema: {
        tags: ['Alunos'],
        summary: 'Define o nível do aluno por modalidade (equipe da arena e professor dele)',
        description: 'Substitui todos os níveis. A modalidade que não aparece fica sem nível.',
        security: bearerAuth,
        params: studentParamsSchema,
        body: levelsSchema,
        response: { 200: studentSchema },
      },
    },
    async (request) => {
      const { arenaId, studentId } = request.params
      const levels = request.body
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)

      try {
        await db.transaction(async (tx) => {
          // Com a linha travada, duas trocas simultâneas não misturam os níveis.
          const [student] = await tx
            .select({ id: students.id })
            .from(students)
            .where(and(isStudent(arenaId, studentId), isVisibleTo(db, viewer)))
            .for('no key update')
          if (!student) throw studentNotFound()
          await tx.delete(studentLevels).where(eq(studentLevels.studentId, studentId))
          if (levels.length > 0) {
            await tx.insert(studentLevels).values(levels.map((level) => ({ ...level, studentId })))
          }
        })
      } catch (error) {
        throw translateStudentError(error)
      }
      return loadStudent(db, arenaId, studentId, viewer)
    },
  )

  app.put(
    '/:studentId/notes',
    {
      schema: {
        tags: ['Alunos'],
        summary: 'Escreve as suas observações sobre um aluno seu (professor)',
        description: 'Ninguém mais as vê, nem o dono da arena, nem outro professor do aluno.',
        security: bearerAuth,
        params: studentParamsSchema,
        body: z.object({ notes: z.string().trim().min(1).max(5000).nullable() }),
        response: { 200: z.object({ notes: z.string().nullable() }) },
      },
    },
    async (request) => {
      const { arenaId, studentId } = request.params
      const { notes } = request.body
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)
      if (viewer.teacherId === null) throw forbidden()

      // Confere o que vale para ler: o aluno desativado some para o professor.
      await loadStudent(db, arenaId, studentId, viewer)
      const updated = await db
        .update(teacherStudents)
        .set({ notes })
        .where(isCurrentLink(arenaId, viewer.teacherId, studentId))
        .returning({ notes: teacherStudents.notes })
      if (!updated[0]) throw studentNotFound()
      return updated[0]
    },
  )

  app.put(
    '/:studentId/teachers/:teacherId',
    {
      schema: {
        tags: ['Alunos'],
        summary: 'Vincula o aluno a um professor (equipe da arena)',
        description: 'O aluno pode ter mais de um professor. Repetir não muda nada.',
        security: bearerAuth,
        params: linkParamsSchema,
        response: { 200: studentSchema },
      },
    },
    async (request) => {
      const { arenaId, studentId, teacherId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])
      // Responde 404 se o aluno não for desta arena.
      await loadStudent(db, arenaId, studentId, staffViewer)
      await db.transaction(async (tx) => {
        await lockActiveTeacher(tx, arenaId, teacherId)
        await linkTeacher(tx, arenaId, teacherId, studentId)
      })
      return loadStudent(db, arenaId, studentId, staffViewer)
    },
  )

  app.delete(
    '/:studentId/teachers/:teacherId',
    {
      schema: {
        tags: ['Alunos'],
        summary: 'Encerra o vínculo do aluno com um professor (equipe da arena)',
        description:
          'O professor deixa de ver o aluno na hora. As observações dele ficam guardadas e voltam se o vínculo for refeito.',
        security: bearerAuth,
        params: linkParamsSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const { arenaId, studentId, teacherId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])
      const inClass = await db.$count(
        enrollments,
        and(
          eq(enrollments.studentId, studentId),
          ne(enrollments.status, 'ended'),
          inArray(
            enrollments.classGroupId,
            db
              .select({ id: classGroups.id })
              .from(classGroups)
              .where(and(eq(classGroups.arenaId, arenaId), eq(classGroups.teacherId, teacherId))),
          ),
        ),
      )
      if (inClass > 0) {
        throw new AppError(
          409,
          'STUDENT_IN_CLASS',
          'O aluno está em uma turma desse professor. Encerre a matrícula antes.',
        )
      }

      const ended = await db
        .update(teacherStudents)
        .set({ endedAt: arenaToday(arenaId) })
        .where(isCurrentLink(arenaId, teacherId, studentId))
        .returning({ studentId: teacherStudents.studentId })
      if (ended.length === 0) {
        throw new AppError(404, 'LINK_NOT_FOUND', 'Esse aluno não está com esse professor.')
      }
      return reply.status(204).send(null)
    },
  )
}

const isStudent = (arenaId: number, studentId: number) =>
  and(eq(students.id, studentId), eq(students.arenaId, arenaId))

/** Para filtrar uma consulta em `students`. */
const isStudentOf = (db: Db, teacherId: number) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(teacherStudents)
      .where(
        and(
          eq(teacherStudents.studentId, students.id),
          eq(teacherStudents.teacherId, teacherId),
          isNull(teacherStudents.endedAt),
        ),
      ),
  )

/** A equipe vê todos. O professor, só os alunos ativos vinculados a ele. */
function isVisibleTo(db: Db, { isStaff, teacherId }: Viewer) {
  if (isStaff) return undefined
  if (teacherId === null) return sql`false`
  return and(eq(students.active, true), isStudentOf(db, teacherId))
}

const isCurrentLink = (arenaId: number, teacherId: number, studentId: number) =>
  and(
    eq(teacherStudents.arenaId, arenaId),
    eq(teacherStudents.teacherId, teacherId),
    eq(teacherStudents.studentId, studentId),
    isNull(teacherStudents.endedAt),
  )

/** O aluno precisa ter conta. Os que ficaram de antes da regra não voltam sem ela. */
async function assertHasAccount(tx: Pick<Db, 'select'>, arenaId: number, studentId: number) {
  const [student] = await tx
    .select({ hasAccount: sql<boolean>`${users.id} IS NOT NULL AND ${users.deletedAt} IS NULL` })
    .from(students)
    .leftJoin(users, eq(users.id, students.userId))
    .where(isStudent(arenaId, studentId))
  if (!student) throw studentNotFound()
  if (!student.hasAccount) {
    throw new AppError(409, 'STUDENT_WITHOUT_ACCOUNT', 'Esse aluno não tem conta. Convide-o.')
  }
}

/** O nome é o da conta. A consulta precisa do LEFT JOIN em `users` por `students.userId`. */
export const studentName = sql<string>`coalesce(${users.name}, ${students.name})`

async function loadStudents(
  db: Db,
  arenaId: number,
  viewer: Viewer,
  { where, page = 1 }: { where: SQL | undefined; page?: number },
) {
  const rows = await db
    .select({
      id: students.id,
      name: studentName,
      // O telefone que a arena anotou antes vale enquanto a conta não tem um.
      phone: sql<string | null>`coalesce(${users.phone}, ${students.phone})`,
      birthDate: users.birthDate,
      accountEmail: sql<
        string | null
      >`CASE WHEN ${users.deletedAt} IS NULL THEN ${users.email} END`,
      acceptsInvites: students.acceptsInvites,
      active: students.active,
    })
    .from(students)
    .leftJoin(users, eq(users.id, students.userId))
    .where(and(eq(students.arenaId, arenaId), isVisibleTo(db, viewer), where))
    .orderBy(asc(plain(studentName)), asc(students.id))
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE)
  const ids = rows.map((student) => student.id)

  const levels = await db
    .select({
      studentId: studentLevels.studentId,
      sportId: studentLevels.sportId,
      sportName: sports.name,
      level: studentLevels.level,
    })
    .from(studentLevels)
    .innerJoin(sports, eq(sports.id, studentLevels.sportId))
    .where(inArray(studentLevels.studentId, ids))
    .orderBy(asc(sports.name))

  const links = await db
    .select({
      studentId: teacherStudents.studentId,
      id: teachers.id,
      name: users.name,
      since: teacherStudents.since,
    })
    .from(teacherStudents)
    .innerJoin(teachers, eq(teachers.id, teacherStudents.teacherId))
    .innerJoin(users, eq(users.id, teachers.userId))
    .innerJoin(
      arenaTeachers,
      and(
        eq(arenaTeachers.arenaId, teacherStudents.arenaId),
        eq(arenaTeachers.teacherId, teacherStudents.teacherId),
      ),
    )
    .where(
      and(
        inArray(teacherStudents.studentId, ids),
        isNull(teacherStudents.endedAt),
        eq(arenaTeachers.active, true),
      ),
    )
    .orderBy(asc(plain(users.name)), asc(teachers.id))

  return rows.map(({ accountEmail, birthDate, ...student }) => ({
    ...student,
    levels: levels.filter((level) => level.studentId === student.id),
    ...(viewer.isStaff && {
      birthDate,
      accountEmail,
      teachers: links.filter((link) => link.studentId === student.id),
    }),
  }))
}

async function loadStudent(db: Db, arenaId: number, studentId: number, viewer: Viewer) {
  const [student] = await loadStudents(db, arenaId, viewer, { where: eq(students.id, studentId) })
  if (!student) throw studentNotFound()
  return student
}

/** Refaz o vínculo encerrado, porque só existe um por professor e aluno. */
export async function linkTeacher(
  tx: Pick<Db, 'insert'>,
  arenaId: number,
  teacherId: number,
  studentId: number,
) {
  const since = arenaToday(arenaId)
  await tx
    .insert(teacherStudents)
    .values({ arenaId, teacherId, studentId, since })
    .onConflictDoUpdate({
      target: [teacherStudents.teacherId, teacherStudents.studentId],
      set: { since, endedAt: null },
      setWhere: isNotNull(teacherStudents.endedAt),
    })
}

/** `current_date` seria o dia no fuso do banco, que à noite já é o seguinte. */
export const arenaToday = (arenaId: number) =>
  sql`(SELECT (now() AT TIME ZONE ${arenas.timezone})::date FROM ${arenas} WHERE ${arenas.id} = ${arenaId})`

export const studentNotFound = (status = 404) =>
  new AppError(status, 'STUDENT_NOT_FOUND', 'Aluno não encontrado.')

function translateStudentError(error: unknown) {
  if (violatesConstraint(error, 'student_levels_sport_id_fkey')) {
    return new AppError(422, 'SPORT_NOT_FOUND', 'Modalidade não encontrada.')
  }
  return error
}
