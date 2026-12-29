import { and, asc, eq, inArray, isNotNull, ne, type SQL, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  assertRole,
  authenticate,
  bearerAuth,
  findViewer,
  staffViewer,
  type Viewer,
} from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import { plain } from '../../db/plain.ts'
import {
  bookings,
  classGroups,
  classSessions,
  courtSports,
  courts,
  enrollments,
  sports,
  studentLevels,
  students,
  teachers,
  users,
} from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { formatTime } from '../../weekly.ts'
import { lockActiveCourt } from '../bookings/routes.ts'
import { exceptActor } from '../class-sessions/cancel.ts'
import { loadSessions } from '../class-sessions/routes.ts'
import { notifyClassGroupEnded } from '../notifications/notify.ts'
import { arenaToday, linkTeacher, studentName, studentNotFound } from '../students/routes.ts'
import { lockActiveTeacher } from '../teachers/routes.ts'
import { syncAttendances } from './enrollments.ts'
import { scheduleSessions } from './schedule.ts'
import {
  arenaParamsSchema,
  createEnrollmentSchema,
  createGroupSchema,
  enrollmentParamsSchema,
  enrollmentSchema,
  groupDetailSchema,
  groupParamsSchema,
  groupSchema,
  scheduledSchema,
  scheduleSchema,
  updateGroupSchema,
} from './schemas.ts'

export async function classGroupRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Lista as turmas da arena (equipe) ou as suas (professor)',
        security: bearerAuth,
        params: arenaParamsSchema,
        querystring: z.object({
          includeEnded: z.stringbool().default(false).describe('`true` traz também as encerradas'),
        }),
        response: { 200: z.array(groupSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)
      const where = request.query.includeEnded ? undefined : eq(classGroups.active, true)
      return loadGroups(db, arenaId, viewer, where)
    },
  )

  app.get(
    '/:classGroupId',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Mostra uma turma e os alunos matriculados (equipe da arena e professor dela)',
        security: bearerAuth,
        params: groupParamsSchema,
        response: { 200: groupDetailSchema },
      },
    },
    async (request) => {
      const { arenaId, classGroupId } = request.params
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)
      const group = await loadGroup(db, arenaId, classGroupId, viewer)
      const rows = await selectEnrollments(db)
        .where(and(eq(enrollments.classGroupId, classGroupId), ne(enrollments.status, 'ended')))
        .orderBy(asc(plain(studentName)), asc(enrollments.id))
      return {
        ...group,
        enrollments: rows.map(({ plan, ...row }) => (viewer.isStaff ? { ...row, plan } : row)),
      }
    },
  )

  app.post(
    '/',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Cria uma turma (dono e gerente)',
        description:
          'Uma turma tem um dia da semana. Criar não ocupa a quadra: as datas são agendadas em `POST /arenas/{arenaId}/class-groups/{classGroupId}/sessions`.',
        security: bearerAuth,
        params: arenaParamsSchema,
        body: createGroupSchema,
        response: { 201: groupSchema },
      },
    },
    async (request, reply) => {
      const { arenaId } = request.params
      const { courtId, sportId, teacherId } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])

      const id = await db.transaction(async (tx) => {
        await lockActiveCourt(tx, arenaId, courtId)
        const playsHere = await tx.$count(
          courtSports,
          and(eq(courtSports.courtId, courtId), eq(courtSports.sportId, sportId)),
        )
        if (playsHere === 0) {
          throw new AppError(422, 'SPORT_NOT_ON_COURT', 'Essa quadra não tem essa modalidade.')
        }
        await lockActiveTeacher(tx, arenaId, teacherId, 422)
        const [created] = await tx
          .insert(classGroups)
          .values({ ...request.body, arenaId })
          .returning({ id: classGroups.id })
        if (!created) throw new Error('INSERT não devolveu a turma')
        return created.id
      })
      return reply.status(201).send(await loadGroup(db, arenaId, id, staffViewer))
    },
  )

  app.patch(
    '/:classGroupId',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Muda o nome, o professor, os níveis ou as vagas de uma turma (dono e gerente)',
        description:
          'Mande só o que mudou. Professor e vagas valem também para as aulas já agendadas. O novo professor passa a ver os alunos da turma. Mudar os níveis não tira quem já está matriculado. Dia, hora e quadra não mudam.',
        security: bearerAuth,
        params: groupParamsSchema,
        body: updateGroupSchema,
        response: { 200: groupSchema },
      },
    },
    async (request) => {
      const { arenaId, classGroupId } = request.params
      const changes = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])

      try {
        await db.transaction(async (tx) => {
          const current = await lockActiveGroup(tx, arenaId, classGroupId)
          const group = { ...current, ...changes }
          if (group.maxLevel < group.minLevel) {
            throw new AppError(
              422,
              'INVALID_LEVELS',
              'O nível máximo não pode ser menor que o mínimo.',
            )
          }
          const seated = await countSeated(tx, classGroupId)
          if (group.capacity < seated) {
            throw new AppError(
              409,
              'CAPACITY_BELOW_ENROLLED',
              `A turma já tem ${seated} alunos matriculados.`,
            )
          }
          const changesTeacher = group.teacherId !== current.teacherId
          if (changesTeacher) await lockActiveTeacher(tx, arenaId, group.teacherId, 422)

          await tx.update(classGroups).set(changes).where(eq(classGroups.id, classGroupId))
          await tx
            .update(classSessions)
            .set({ teacherId: group.teacherId, capacity: group.capacity })
            .where(
              and(
                eq(classSessions.classGroupId, classGroupId),
                eq(classSessions.status, 'scheduled'),
                sql`lower(${classSessions.period}) > now()`,
              ),
            )
          if (changesTeacher) {
            const enrolled = await tx
              .select({ studentId: enrollments.studentId })
              .from(enrollments)
              .where(isSeated(classGroupId))
            for (const { studentId } of enrolled) {
              await linkTeacher(tx, arenaId, group.teacherId, studentId)
            }
          }
        })
      } catch (error) {
        if (violatesConstraint(error, 'sessions_teacher_no_overlap')) {
          throw new AppError(
            409,
            'TEACHER_BUSY',
            'Esse professor já tem aula no horário de alguma das aulas agendadas.',
          )
        }
        throw error
      }
      return loadGroup(db, arenaId, classGroupId, staffViewer)
    },
  )

  app.post(
    '/:classGroupId/end',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Encerra uma turma (dono e gerente)',
        description:
          'Encerra as matrículas e cancela as aulas que ainda não começaram, o que libera a quadra. O professor e os alunos com conta recebem um aviso. Não tem volta.',
        security: bearerAuth,
        params: groupParamsSchema,
        response: { 200: groupSchema },
      },
    },
    async (request) => {
      const { arenaId, classGroupId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager'])
      await db.transaction(async (tx) => {
        const group = await lockActiveGroup(tx, arenaId, classGroupId)
        const accounts = await tx
          .select({ userId: students.userId })
          .from(enrollments)
          .innerJoin(students, eq(students.id, enrollments.studentId))
          .where(and(isSeated(classGroupId), isNotNull(students.userId)))
        const teacher = await tx
          .select({ userId: teachers.userId })
          .from(teachers)
          .where(eq(teachers.id, group.teacherId))

        // Reserva antes da aula, na mesma ordem de quem cancela uma aula só.
        const upcoming = await tx
          .select()
          .from(bookings)
          .where(
            and(
              inArray(
                bookings.id,
                tx
                  .select({ id: classSessions.bookingId })
                  .from(classSessions)
                  .where(eq(classSessions.classGroupId, classGroupId)),
              ),
              inArray(bookings.status, ['pending', 'confirmed']),
              sql`lower(${bookings.period}) > now()`,
            ),
          )
          .orderBy(asc(bookings.id))
          .for('no key update')
        const ids = upcoming.map((booking) => booking.id)
        await tx
          .update(bookings)
          .set({ status: 'canceled', canceledAt: new Date(), canceledBy: user.id })
          .where(inArray(bookings.id, ids))
        await tx
          .update(classSessions)
          .set({ status: 'canceled' })
          .where(inArray(classSessions.bookingId, ids))
        await tx
          .update(enrollments)
          .set({ status: 'ended', endedOn: arenaToday(arenaId) })
          .where(isSeated(classGroupId))
        await tx.update(classGroups).set({ active: false }).where(eq(classGroups.id, classGroupId))
        await notifyClassGroupEnded(
          tx,
          group,
          upcoming,
          exceptActor([...accounts, ...teacher], user.id),
        )
      })
      return loadGroup(db, arenaId, classGroupId, staffViewer)
    },
  )

  app.post(
    '/:classGroupId/sessions',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Agenda as próximas aulas da turma (equipe da arena)',
        description:
          'Cria uma aula por semana, que ocupa a quadra como uma reserva. As datas em que a quadra ou o professor já estão ocupados ficam de fora e voltam em `skipped`. Se todas estiverem, nada é gravado.',
        security: bearerAuth,
        params: groupParamsSchema,
        body: scheduleSchema,
        response: { 201: scheduledSchema },
      },
    },
    async (request, reply) => {
      const { arenaId, classGroupId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])
      const result = await db.transaction(async (tx) => {
        const group = await lockActiveGroup(tx, arenaId, classGroupId)
        const { sessionIds, skipped } = await scheduleSessions(tx, group, request.body, user.id)
        await syncAttendances(tx, classGroupId)
        const scheduled = await loadSessions(
          tx,
          arenaId,
          staffViewer,
          inArray(classSessions.id, sessionIds),
        )
        return { scheduled, skipped }
      })
      return reply.status(201).send(result)
    },
  )

  app.post(
    '/:classGroupId/enrollments',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Matricula um aluno na turma (equipe da arena)',
        description:
          'O nível do aluno na modalidade precisa estar entre os da turma. Ele entra na lista das aulas já agendadas e fica vinculado ao professor.',
        security: bearerAuth,
        params: groupParamsSchema,
        body: createEnrollmentSchema,
        response: { 201: enrollmentSchema },
      },
    },
    async (request, reply) => {
      const { arenaId, classGroupId } = request.params
      const { studentId, plan } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])

      try {
        const enrollmentId = await db.transaction(async (tx) => {
          // Com a turma travada, duas matrículas não disputam a última vaga.
          const group = await lockActiveGroup(tx, arenaId, classGroupId)
          await assertCanEnroll(tx, group, studentId)
          const [created] = await tx
            .insert(enrollments)
            .values({ arenaId, classGroupId, studentId, plan, startedOn: arenaToday(arenaId) })
            .returning({ id: enrollments.id })
          if (!created) throw new Error('INSERT não devolveu a matrícula')
          // Depois do INSERT, para quem já está na turma cheia receber o erro certo.
          if ((await countSeated(tx, classGroupId)) > group.capacity) {
            throw new AppError(409, 'CLASS_GROUP_FULL', 'A turma não tem mais vagas.')
          }
          await linkTeacher(tx, arenaId, group.teacherId, studentId)
          await syncAttendances(tx, classGroupId)
          return created.id
        })
        return reply.status(201).send(await loadEnrollment(db, enrollmentId))
      } catch (error) {
        if (violatesConstraint(error, 'enrollments_current_key')) {
          throw new AppError(409, 'ALREADY_ENROLLED', 'O aluno já está nessa turma.')
        }
        throw error
      }
    },
  )

  app.patch(
    '/:classGroupId/enrollments/:enrollmentId',
    {
      schema: {
        tags: ['Turmas'],
        summary: 'Pausa, retoma ou encerra uma matrícula (equipe da arena)',
        description:
          'A pausada guarda a vaga, mas o aluno sai da lista das próximas aulas até ela voltar a `active`. A encerrada abre a vaga e não volta: matricule de novo. O vínculo com o professor continua, e se encerra no cadastro do aluno.',
        security: bearerAuth,
        params: enrollmentParamsSchema,
        body: enrollmentSchema.pick({ status: true }),
        response: { 200: enrollmentSchema },
      },
    },
    async (request) => {
      const { arenaId, classGroupId, enrollmentId } = request.params
      const { status } = request.body
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner', 'manager', 'reception'])

      await db.transaction(async (tx) => {
        await lockGroup(tx, arenaId, classGroupId)
        const [current] = await tx
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.classGroupId, classGroupId)))
          .for('no key update')
        if (!current) {
          throw new AppError(404, 'ENROLLMENT_NOT_FOUND', 'Matrícula não encontrada.')
        }
        if (current.status === status) return
        if (current.status === 'ended') {
          throw new AppError(
            409,
            'ENROLLMENT_ENDED',
            'Essa matrícula foi encerrada. Matricule o aluno de novo.',
          )
        }
        await tx
          .update(enrollments)
          .set({ status, endedOn: status === 'ended' ? arenaToday(arenaId) : null })
          .where(eq(enrollments.id, enrollmentId))
        await syncAttendances(tx, classGroupId)
      })
      return loadEnrollment(db, enrollmentId)
    },
  )
}

type Tx = Pick<Db, 'select' | '$count'>

/** Trava a turma, sempre antes da quadra, do professor e do aluno. */
async function lockGroup(tx: Tx, arenaId: number, classGroupId: number) {
  const [group] = await tx
    .select()
    .from(classGroups)
    .where(and(eq(classGroups.id, classGroupId), eq(classGroups.arenaId, arenaId)))
    .for('no key update')
  if (!group) throw groupNotFound()
  return group
}

async function lockActiveGroup(tx: Tx, arenaId: number, classGroupId: number) {
  const group = await lockGroup(tx, arenaId, classGroupId)
  if (!group.active) throw new AppError(409, 'CLASS_GROUP_ENDED', 'Essa turma foi encerrada.')
  return group
}

/** Matrículas que ocupam vaga: a pausada também, para o aluno poder voltar. */
const isSeated = (classGroupId: number) =>
  and(eq(enrollments.classGroupId, classGroupId), ne(enrollments.status, 'ended'))
const countSeated = (tx: Tx, classGroupId: number) => tx.$count(enrollments, isSeated(classGroupId))

async function assertCanEnroll(tx: Tx, group: typeof classGroups.$inferSelect, studentId: number) {
  const [student] = await tx
    .select({ active: students.active })
    .from(students)
    .where(and(eq(students.id, studentId), eq(students.arenaId, group.arenaId)))
    // Espera quem estiver desativando o aluno.
    .for('no key update')
  if (!student) throw studentNotFound(422)
  if (!student.active) throw new AppError(409, 'STUDENT_INACTIVE', 'Esse aluno está desativado.')

  const [found] = await tx
    .select({ level: studentLevels.level })
    .from(studentLevels)
    .where(and(eq(studentLevels.studentId, studentId), eq(studentLevels.sportId, group.sportId)))
  if (!found) {
    throw new AppError(
      409,
      'STUDENT_LEVEL_NOT_SET',
      'Defina o nível do aluno nessa modalidade antes de matricular.',
    )
  }
  if (found.level < group.minLevel || found.level > group.maxLevel) {
    throw new AppError(
      409,
      'STUDENT_LEVEL_MISMATCH',
      `A turma é para os níveis ${group.minLevel} a ${group.maxLevel}, e o aluno está no ${found.level}.`,
    )
  }
}

async function loadGroups(db: Db, arenaId: number, viewer: Viewer, where: SQL | undefined) {
  const rows = await db
    .select({
      id: classGroups.id,
      name: classGroups.name,
      teacher: { id: teachers.id, name: users.name },
      court: { id: courts.id, name: courts.name },
      sport: { id: sports.id, name: sports.name },
      minLevel: classGroups.minLevel,
      maxLevel: classGroups.maxLevel,
      capacity: classGroups.capacity,
      enrolled: db.$count(
        enrollments,
        and(eq(enrollments.classGroupId, classGroups.id), ne(enrollments.status, 'ended')),
      ),
      weekday: classGroups.weekday,
      startsAt: classGroups.startsAt,
      durationMinutes: classGroups.durationMinutes,
      active: classGroups.active,
      scheduledUntil: sql<Date | null>`(
        SELECT max(lower(${classSessions.period})) FROM ${classSessions}
        WHERE ${classSessions.classGroupId} = ${classGroups.id}
          AND ${classSessions.status} = 'scheduled' AND lower(${classSessions.period}) > now()
      )`.mapWith(bookings.createdAt),
    })
    .from(classGroups)
    .innerJoin(teachers, eq(teachers.id, classGroups.teacherId))
    .innerJoin(users, eq(users.id, teachers.userId))
    .innerJoin(courts, eq(courts.id, classGroups.courtId))
    .innerJoin(sports, eq(sports.id, classGroups.sportId))
    .where(
      and(
        eq(classGroups.arenaId, arenaId),
        viewer.isStaff ? undefined : eq(classGroups.teacherId, viewer.teacherId ?? 0),
        where,
      ),
    )
    .orderBy(asc(classGroups.weekday), asc(classGroups.startsAt), asc(classGroups.id))
  return rows.map((row) => ({
    ...row,
    startsAt: formatTime(row.startsAt),
    scheduledUntil: row.scheduledUntil?.toISOString() ?? null,
  }))
}

async function loadGroup(db: Db, arenaId: number, classGroupId: number, viewer: Viewer) {
  const [group] = await loadGroups(db, arenaId, viewer, eq(classGroups.id, classGroupId))
  if (!group) throw groupNotFound()
  return group
}

const selectEnrollments = (db: Db) =>
  db
    .select({
      id: enrollments.id,
      student: { id: students.id, name: studentName },
      plan: enrollments.plan,
      status: enrollments.status,
      startedOn: enrollments.startedOn,
      endedOn: enrollments.endedOn,
    })
    .from(enrollments)
    .innerJoin(students, eq(students.id, enrollments.studentId))
    .leftJoin(users, eq(users.id, students.userId))

async function loadEnrollment(db: Db, enrollmentId: number) {
  const [enrollment] = await selectEnrollments(db).where(eq(enrollments.id, enrollmentId))
  if (!enrollment) throw new Error('A matrícula gravada não foi encontrada')
  return enrollment
}

const groupNotFound = () => new AppError(404, 'CLASS_GROUP_NOT_FOUND', 'Turma não encontrada.')
