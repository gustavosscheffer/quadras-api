import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { authenticate, bearerAuth } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import {
  arenaStatus,
  arenas,
  attendanceStatus,
  attendances,
  bookings,
  classGroups,
  classSessions,
  courts,
  enrollmentStatus,
  enrollments,
  sessionStatus,
  sports,
  studentLevels,
  students,
  teachers,
  users,
} from '../../db/schema.ts'

const PAGE_SIZE = 50

const teacherUsers = alias(users, 'teacher_users')

const learningSchema = z.array(
  z.object({
    studentId: z.number(),
    arena: z.object({
      id: z.number(),
      name: z.string(),
      timezone: z.string(),
      status: z.enum(arenaStatus.enumValues),
    }),
    levels: z
      .array(z.object({ sportName: z.string(), level: z.number() }))
      .describe('1 é iniciante e 5, avançado'),
    classGroups: z.array(
      z.object({
        id: z.number(),
        name: z.string(),
        sportName: z.string(),
        teacherName: z.string(),
        courtName: z.string(),
        weekday: z.number().describe('0 = domingo, 6 = sábado'),
        startsAt: z.string().describe('No fuso da arena'),
        durationMinutes: z.number(),
        enrollmentStatus: z.enum(enrollmentStatus.enumValues),
      }),
    ),
  }),
)

const lessonSchema = z.object({
  sessionId: z.number(),
  arena: z.object({ id: z.number(), name: z.string(), timezone: z.string() }),
  classGroup: z.object({ id: z.number(), name: z.string() }),
  teacherName: z.string(),
  courtName: z.string(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  status: z.enum(sessionStatus.enumValues),
  attendance: z.enum(attendanceStatus.enumValues).describe('`expected` enquanto não é marcada'),
})

/** O que o aluno vê dele mesmo, em todas as arenas. Nunca mostra os outros alunos. */
export async function learningRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Área do aluno'],
        summary: 'Mostra as arenas em que você é aluno, com seus níveis e turmas',
        security: bearerAuth,
        response: { 200: learningSchema },
      },
    },
    async (request) => {
      const user = await authenticate(db, request)
      const rows = await db
        .select({
          studentId: students.id,
          arena: {
            id: arenas.id,
            name: arenas.name,
            timezone: arenas.timezone,
            status: arenas.status,
          },
        })
        .from(students)
        .innerJoin(arenas, eq(arenas.id, students.arenaId))
        .where(and(eq(students.userId, user.id), eq(students.active, true)))
        .orderBy(asc(arenas.name), asc(arenas.id))
      const ids = rows.map((row) => row.studentId)

      const levels = await db
        .select({
          studentId: studentLevels.studentId,
          sportName: sports.name,
          level: studentLevels.level,
        })
        .from(studentLevels)
        .innerJoin(sports, eq(sports.id, studentLevels.sportId))
        .where(inArray(studentLevels.studentId, ids))
        .orderBy(asc(sports.name))

      const groups = await db
        .select({
          studentId: enrollments.studentId,
          id: classGroups.id,
          name: classGroups.name,
          sportName: sports.name,
          teacherName: teacherUsers.name,
          courtName: courts.name,
          weekday: classGroups.weekday,
          startsAt: classGroups.startsAt,
          durationMinutes: classGroups.durationMinutes,
          enrollmentStatus: enrollments.status,
        })
        .from(enrollments)
        .innerJoin(classGroups, eq(classGroups.id, enrollments.classGroupId))
        .innerJoin(sports, eq(sports.id, classGroups.sportId))
        .innerJoin(courts, eq(courts.id, classGroups.courtId))
        .innerJoin(teachers, eq(teachers.id, classGroups.teacherId))
        .innerJoin(teacherUsers, eq(teacherUsers.id, teachers.userId))
        .where(and(inArray(enrollments.studentId, ids), ne(enrollments.status, 'ended')))
        .orderBy(asc(classGroups.weekday), asc(classGroups.startsAt), asc(classGroups.id))

      return rows.map((row) => ({
        ...row,
        levels: levels.filter((level) => level.studentId === row.studentId),
        classGroups: groups
          .filter((group) => group.studentId === row.studentId)
          .map((group) => ({ ...group, startsAt: group.startsAt.slice(0, 5) })),
      }))
    },
  )

  app.get(
    '/lessons',
    {
      schema: {
        tags: ['Área do aluno'],
        summary: 'Lista as suas aulas e a sua presença em cada uma',
        description: `\`upcoming\` traz as que ainda não terminaram, da mais próxima para a mais distante, e \`past\`, da mais recente para a mais antiga. As canceladas aparecem com \`status\` \`canceled\`. Cada página tem até ${PAGE_SIZE}, e uma página vazia indica o fim.`,
        security: bearerAuth,
        querystring: z.object({
          when: z.enum(['upcoming', 'past']).default('upcoming'),
          page: z.coerce.number().int().min(1).max(10_000).default(1),
        }),
        response: { 200: z.array(lessonSchema) },
      },
    },
    async (request) => {
      const { when, page } = request.query
      const user = await authenticate(db, request)
      const order = when === 'upcoming' ? asc : desc
      const hasEnded = sql`upper(${classSessions.period}) <= now()`
      const rows = await db
        .select({
          sessionId: classSessions.id,
          arena: { id: arenas.id, name: arenas.name, timezone: arenas.timezone },
          classGroup: { id: classGroups.id, name: classGroups.name },
          teacherName: teacherUsers.name,
          courtName: courts.name,
          period: classSessions.period,
          status: classSessions.status,
          attendance: attendances.status,
        })
        .from(attendances)
        .innerJoin(students, eq(students.id, attendances.studentId))
        .innerJoin(classSessions, eq(classSessions.id, attendances.sessionId))
        .innerJoin(classGroups, eq(classGroups.id, classSessions.classGroupId))
        .innerJoin(arenas, eq(arenas.id, classSessions.arenaId))
        .innerJoin(bookings, eq(bookings.id, classSessions.bookingId))
        .innerJoin(courts, eq(courts.id, bookings.courtId))
        .innerJoin(teachers, eq(teachers.id, classSessions.teacherId))
        .innerJoin(teacherUsers, eq(teacherUsers.id, teachers.userId))
        .where(
          and(eq(students.userId, user.id), when === 'past' ? hasEnded : sql`NOT (${hasEnded})`),
        )
        .orderBy(order(sql`lower(${classSessions.period})`), order(classSessions.id))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE)
      return rows.map(({ period, ...lesson }) => ({
        ...lesson,
        startsAt: period.start.toISOString(),
        endsAt: period.end.toISOString(),
      }))
    },
  )
}
