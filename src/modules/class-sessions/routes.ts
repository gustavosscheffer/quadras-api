// As aulas de cada data. Quem agenda é a turma, em class-groups, e quem cancela é a reserva.
import { and, asc, eq, inArray, type SQL, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { authenticate, bearerAuth, findViewer, type Viewer } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { formatPeriod } from '../../db/period.ts'
import { plain } from '../../db/plain.ts'
import {
  attendances,
  bookings,
  classGroups,
  classSessions,
  courts,
  students,
  teachers,
  users,
} from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { studentName } from '../students/routes.ts'
import {
  classSessionSchema,
  listSessionsSchema,
  markAttendanceSchema,
  sessionDetailSchema,
  sessionParamsSchema,
} from './schemas.ts'

export async function classSessionRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Aulas'],
        summary: 'Mostra a agenda de aulas da arena (equipe) ou a sua (professor)',
        description: 'Traz as aulas que tocam o intervalo, inclusive as canceladas.',
        security: bearerAuth,
        params: sessionParamsSchema.pick({ arenaId: true }),
        querystring: listSessionsSchema,
        response: { 200: z.array(classSessionSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const { from, to, classGroupId, teacherId } = request.query
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)
      const interval = formatPeriod({ start: new Date(from), end: new Date(to) })
      return loadSessions(
        db,
        arenaId,
        viewer,
        and(
          sql`${classSessions.period} && ${interval}::tstzrange`,
          classGroupId ? eq(classSessions.classGroupId, classGroupId) : undefined,
          teacherId ? eq(classSessions.teacherId, teacherId) : undefined,
        ),
      )
    },
  )

  app.get(
    '/:sessionId',
    {
      schema: {
        tags: ['Aulas'],
        summary: 'Mostra uma aula e a lista de alunos (equipe da arena e professor da aula)',
        security: bearerAuth,
        params: sessionParamsSchema,
        response: { 200: sessionDetailSchema },
      },
    },
    async (request) => {
      const { arenaId, sessionId } = request.params
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)
      return loadDetail(db, arenaId, sessionId, viewer)
    },
  )

  app.put(
    '/:sessionId/attendance',
    {
      schema: {
        tags: ['Aulas'],
        summary: 'Marca a presença (equipe da arena e professor da aula)',
        description:
          'A partir do início da aula. Pode ser mandada aos poucos e corrigida depois: quem não aparece no pedido fica como estava.',
        security: bearerAuth,
        params: sessionParamsSchema,
        body: markAttendanceSchema,
        response: { 200: sessionDetailSchema },
      },
    },
    async (request) => {
      const { arenaId, sessionId } = request.params
      const marks = request.body
      const user = await authenticate(db, request)
      const viewer = await findViewer(db, arenaId, user.id)

      await db.transaction(async (tx) => {
        // Com a aula travada, ela não é cancelada no meio, e duas marcações não se cruzam.
        const [session] = await tx
          .select()
          .from(classSessions)
          .where(
            and(
              eq(classSessions.id, sessionId),
              eq(classSessions.arenaId, arenaId),
              isVisibleTo(viewer),
            ),
          )
          .for('no key update')
        if (!session) throw sessionNotFound()
        if (session.status === 'canceled') {
          throw new AppError(409, 'CLASS_SESSION_CANCELED', 'Essa aula foi cancelada.')
        }
        if (session.period.start.getTime() > Date.now()) {
          throw new AppError(422, 'CLASS_SESSION_NOT_STARTED', 'Essa aula ainda não começou.')
        }

        for (const status of ['present', 'absent'] as const) {
          const ids = marks.filter((mark) => mark.status === status).map((mark) => mark.studentId)
          const updated = await tx
            .update(attendances)
            .set({ status, updatedAt: new Date() })
            .where(and(eq(attendances.sessionId, sessionId), inArray(attendances.studentId, ids)))
            .returning({ studentId: attendances.studentId })
          if (updated.length !== ids.length) {
            throw new AppError(
              422,
              'STUDENT_NOT_IN_SESSION',
              'Há um aluno que não está na lista dessa aula.',
            )
          }
        }
        await tx
          .update(classSessions)
          .set({ status: 'done' })
          .where(eq(classSessions.id, sessionId))
      })
      return loadDetail(db, arenaId, sessionId, viewer)
    },
  )
}

/** A equipe vê todas as aulas. O professor, só as que ele dá. */
const isVisibleTo = ({ isStaff, teacherId }: Viewer) =>
  isStaff ? undefined : eq(classSessions.teacherId, teacherId ?? 0)

export async function loadSessions(
  db: Pick<Db, 'select'>,
  arenaId: number,
  viewer: Viewer,
  where: SQL | undefined,
) {
  const rows = await db
    .select({
      id: classSessions.id,
      bookingId: classSessions.bookingId,
      classGroup: { id: classGroups.id, name: classGroups.name },
      teacher: { id: teachers.id, name: users.name },
      court: { id: courts.id, name: courts.name },
      period: classSessions.period,
      capacity: classSessions.capacity,
      status: classSessions.status,
    })
    .from(classSessions)
    .innerJoin(classGroups, eq(classGroups.id, classSessions.classGroupId))
    .innerJoin(bookings, eq(bookings.id, classSessions.bookingId))
    .innerJoin(courts, eq(courts.id, bookings.courtId))
    .innerJoin(teachers, eq(teachers.id, classSessions.teacherId))
    .innerJoin(users, eq(users.id, teachers.userId))
    .where(and(eq(classSessions.arenaId, arenaId), isVisibleTo(viewer), where))
    .orderBy(asc(sql`lower(${classSessions.period})`), asc(classSessions.id))
  return rows.map(({ period, ...session }) => ({
    ...session,
    startsAt: period.start.toISOString(),
    endsAt: period.end.toISOString(),
  }))
}

async function loadDetail(db: Db, arenaId: number, sessionId: number, viewer: Viewer) {
  const [session] = await loadSessions(db, arenaId, viewer, eq(classSessions.id, sessionId))
  if (!session) throw sessionNotFound()
  const rows = await db
    .select({
      id: students.id,
      name: studentName,
      origin: attendances.origin,
      status: attendances.status,
    })
    .from(attendances)
    .innerJoin(students, eq(students.id, attendances.studentId))
    .leftJoin(users, eq(users.id, students.userId))
    .where(eq(attendances.sessionId, sessionId))
    .orderBy(asc(plain(studentName)), asc(students.id))
  return { ...session, students: rows }
}

const sessionNotFound = () => new AppError(404, 'CLASS_SESSION_NOT_FOUND', 'Aula não encontrada.')
