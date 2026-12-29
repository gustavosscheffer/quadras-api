// Convites para entrar em uma arena, na equipe, como professor ou como aluno. Ninguém entra sem
// aceitar. Não confunda com `invitations`, que é o convite para uma vaga em aula.
import { and, asc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  authenticate,
  bearerAuth,
  findConfirmedUser,
  findRole,
  forbidden,
  type Role,
  unauthenticated,
} from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import {
  accessInvitations,
  accessRole,
  arenaMembers,
  arenas,
  arenaTeachers,
  students,
  teachers,
  users,
} from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { hitRateLimit } from '../../rate-limit.ts'
import { notifyInvitationAnswered, notifyInvited } from '../notifications/notify.ts'
import { studentNotFound } from '../students/routes.ts'

const EXPIRES_IN_DAYS = 7

type AccessRole = (typeof accessRole.enumValues)[number]
type Invitation = typeof accessInvitations.$inferSelect
type Tx = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>

/** Quem pode convidar para o quê. Vale também para retirar o convite. */
const canInvite: Record<Role, readonly AccessRole[]> = {
  owner: accessRole.enumValues,
  manager: ['teacher', 'student'],
  reception: ['student'],
}

// Cada convite manda um e-mail a alguém que não o pediu.
const limits = {
  byInviter: (userId: number) => ({ key: `invite:from:${userId}`, max: 60, minutes: 60 }),
  byPerson: (arenaId: number, userId: number) => ({
    key: `invite:to:${arenaId}:${userId}`,
    max: 5,
    minutes: 24 * 60,
  }),
}

const id = z.coerce.number().int().positive()
const arenaParamsSchema = z.object({ arenaId: id })
const invitationParamsSchema = z.object({ invitationId: id })

const role = z.enum(accessRole.enumValues)
const createSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email()),
    role,
    studentId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Aluno cadastrado sem conta, para ligá-lo à conta de quem aceitar'),
  })
  .refine((body) => body.studentId === undefined || body.role === 'student', {
    path: ['studentId'],
    message: 'Só vale no convite de aluno.',
  })

const sentSchema = z.object({
  id: z.number(),
  role,
  name: z.string(),
  email: z.string(),
  student: z
    .object({ id: z.number(), name: z.string() })
    .nullable()
    .describe('O cadastro sem conta que será ligado'),
  expiresAt: z.iso.datetime(),
})
const receivedSchema = z.object({
  id: z.number(),
  role,
  arena: z.object({ id: z.number(), name: z.string() }),
  expiresAt: z.iso.datetime(),
})

export async function arenaAccessInvitationRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Convites'],
        summary: 'Lista os convites abertos da arena que você pode fazer (equipe da arena)',
        security: bearerAuth,
        params: arenaParamsSchema,
        response: { 200: z.array(sentSchema) },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      const allowed = await findInvitableRoles(db, arenaId, user.id)
      const rows = await loadSent(db, arenaId)
      return rows.filter((row) => allowed.includes(row.role))
    },
  )

  app.post(
    '/',
    {
      schema: {
        tags: ['Convites'],
        summary: 'Convida alguém que já tem conta para a equipe, para dar aula ou para ser aluno',
        description: `O dono convida para qualquer papel, o gerente chama professores e alunos, e a recepção, alunos. A pessoa recebe um aviso e só entra se aceitar, em até ${EXPIRES_IN_DAYS} dias.`,
        security: bearerAuth,
        params: arenaParamsSchema,
        body: createSchema,
        response: { 201: sentSchema },
      },
    },
    async (request, reply) => {
      const { arenaId } = request.params
      const { email, role, studentId } = request.body
      const user = await authenticate(db, request)
      const allowed = await findInvitableRoles(db, arenaId, user.id)
      if (!allowed.includes(role)) throw forbidden()

      await hitRateLimit(db, limits.byInviter(user.id))
      const person = await findConfirmedUser(db, email)
      if (studentId) await assertWithoutAccount(db, arenaId, studentId)
      await assertNotInside(db, arenaId, person.id, role)
      await hitRateLimit(db, limits.byPerson(arenaId, person.id))

      try {
        const invitationId = await db.transaction(async (tx) => {
          // Os vencidos ainda ocupam os índices únicos.
          await tx
            .delete(accessInvitations)
            .where(
              and(
                eq(accessInvitations.arenaId, arenaId),
                or(
                  eq(accessInvitations.userId, person.id),
                  studentId ? eq(accessInvitations.studentId, studentId) : undefined,
                ),
                lte(accessInvitations.expiresAt, sql`now()`),
              ),
            )
          const [created] = await tx
            .insert(accessInvitations)
            .values({
              arenaId,
              userId: person.id,
              role,
              studentId,
              invitedBy: user.id,
              expiresAt: new Date(Date.now() + EXPIRES_IN_DAYS * 24 * 60 * 60 * 1000),
            })
            .returning()
          if (!created) throw new Error('INSERT não devolveu o convite')
          await notifyInvited(tx, created, { days: EXPIRES_IN_DAYS })
          return created.id
        })
        const [invitation] = await loadSent(db, arenaId, invitationId)
        if (!invitation) throw invitationNotFound()
        return reply.status(201).send(invitation)
      } catch (error) {
        if (
          violatesConstraint(error, 'access_invitations_open_key') ||
          violatesConstraint(error, 'access_invitations_student_key')
        ) {
          throw new AppError(
            409,
            'INVITATION_PENDING',
            'Já existe um convite esperando resposta. Retire-o antes de fazer outro.',
          )
        }
        throw error
      }
    },
  )

  app.delete(
    '/:invitationId',
    {
      schema: {
        tags: ['Convites'],
        summary: 'Retira um convite que ainda não foi respondido (quem pode fazê-lo)',
        security: bearerAuth,
        params: arenaParamsSchema.extend(invitationParamsSchema.shape),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const { arenaId, invitationId } = request.params
      const user = await authenticate(db, request)
      const allowed = await findInvitableRoles(db, arenaId, user.id)
      const isInvitation = and(
        eq(accessInvitations.id, invitationId),
        eq(accessInvitations.arenaId, arenaId),
      )
      const [invitation] = await db
        .select({ role: accessInvitations.role })
        .from(accessInvitations)
        .where(isInvitation)
      if (!invitation) throw invitationNotFound()
      if (!allowed.includes(invitation.role)) throw forbidden()
      const deleted = await db
        .delete(accessInvitations)
        .where(isInvitation)
        .returning({ id: accessInvitations.id })
      // Foi respondido neste meio tempo.
      if (deleted.length === 0) throw invitationNotFound()
      return reply.status(204).send(null)
    },
  )
}

/** Os convites que a pessoa logada recebeu. */
export async function accessInvitationRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Convites'],
        summary: 'Lista os convites que você recebeu e ainda pode responder',
        security: bearerAuth,
        response: { 200: z.array(receivedSchema) },
      },
    },
    async (request) => {
      const user = await authenticate(db, request)
      const rows = await db
        .select({
          id: accessInvitations.id,
          role: accessInvitations.role,
          arena: { id: arenas.id, name: arenas.name },
          expiresAt: accessInvitations.expiresAt,
        })
        .from(accessInvitations)
        .innerJoin(arenas, eq(arenas.id, accessInvitations.arenaId))
        .where(and(eq(accessInvitations.userId, user.id), isOpen))
        .orderBy(asc(accessInvitations.id))
      return rows.map((row) => ({ ...row, expiresAt: row.expiresAt.toISOString() }))
    },
  )

  app.post(
    '/:invitationId/accept',
    {
      schema: {
        tags: ['Convites'],
        summary: 'Aceita um convite e entra na arena',
        description:
          'Quem aceita ser aluno mostra à equipe da arena o nome, o e-mail, o telefone e a data de nascimento da conta. O professor dele vê o nome e o telefone.',
        security: bearerAuth,
        params: invitationParamsSchema,
        response: { 200: receivedSchema.pick({ role: true, arena: true }) },
      },
    },
    async (request) => {
      const user = await authenticate(db, request)
      try {
        return await db.transaction(async (tx) => {
          const invitation = await takeInvitation(tx, request.params.invitationId, user.id)
          await grantAccess(tx, invitation, user.name)
          await notifyInvitationAnswered(tx, invitation, user.name, true)
          const [arena] = await tx
            .select({ id: arenas.id, name: arenas.name })
            .from(arenas)
            .where(eq(arenas.id, invitation.arenaId))
          if (!arena) throw invitationNotFound()
          return { role: invitation.role, arena }
        })
      } catch (error) {
        // Entrou por outro caminho depois do convite, como dono da arena que criou.
        if (violatesConstraint(error, 'arena_members_pkey')) throw alreadyInside('staff')
        if (violatesConstraint(error, 'arena_teachers_pkey')) throw alreadyInside('teacher')
        if (violatesConstraint(error, 'students_arena_id_user_id_key')) {
          throw alreadyInside('student')
        }
        throw error
      }
    },
  )

  app.post(
    '/:invitationId/decline',
    {
      schema: {
        tags: ['Convites'],
        summary: 'Recusa um convite',
        security: bearerAuth,
        params: invitationParamsSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const user = await authenticate(db, request)
      await db.transaction(async (tx) => {
        const invitation = await takeInvitation(tx, request.params.invitationId, user.id)
        await notifyInvitationAnswered(tx, invitation, user.name, false)
      })
      return reply.status(204).send(null)
    },
  )
}

const isOpen = gt(accessInvitations.expiresAt, sql`now()`)

async function findInvitableRoles(db: Db, arenaId: number, userId: number) {
  const role = await findRole(db, arenaId, userId)
  if (!role) throw forbidden()
  return canInvite[role]
}

async function loadSent(db: Db, arenaId: number, invitationId?: number) {
  const rows = await db
    .select({
      id: accessInvitations.id,
      role: accessInvitations.role,
      name: users.name,
      email: users.email,
      studentId: students.id,
      studentName: students.name,
      expiresAt: accessInvitations.expiresAt,
    })
    .from(accessInvitations)
    .innerJoin(users, eq(users.id, accessInvitations.userId))
    .leftJoin(students, eq(students.id, accessInvitations.studentId))
    .where(
      and(
        eq(accessInvitations.arenaId, arenaId),
        isOpen,
        invitationId ? eq(accessInvitations.id, invitationId) : undefined,
      ),
    )
    .orderBy(asc(accessInvitations.id))
  return rows.map(({ studentId, studentName, expiresAt, ...row }) => ({
    ...row,
    student: studentId === null ? null : { id: studentId, name: studentName ?? '' },
    expiresAt: expiresAt.toISOString(),
  }))
}

/** Apaga o convite aberto e o devolve. Só um pedido consegue, mesmo com vários ao mesmo tempo. */
async function takeInvitation(tx: Tx, invitationId: number, userId: number): Promise<Invitation> {
  // Espera uma exclusão da conta em andamento, para não dar acesso a quem acabou de sair.
  const [account] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .for('no key update')
  if (!account) throw unauthenticated()
  const [invitation] = await tx
    .delete(accessInvitations)
    .where(
      and(eq(accessInvitations.id, invitationId), eq(accessInvitations.userId, userId), isOpen),
    )
    .returning()
  if (!invitation) throw invitationNotFound()
  return invitation
}

async function grantAccess(tx: Tx, invitation: Invitation, name: string) {
  const { arenaId, userId, role, studentId } = invitation
  if (role === 'teacher') {
    // O cadastro pode já existir, feito por outra arena.
    await tx.insert(teachers).values({ userId }).onConflictDoNothing()
    const [teacher] = await tx.select().from(teachers).where(eq(teachers.userId, userId))
    if (!teacher) throw new Error('INSERT não gravou o professor')
    await tx.insert(arenaTeachers).values({ arenaId, teacherId: teacher.id })
    return
  }
  if (role !== 'student') {
    await tx.insert(arenaMembers).values({ arenaId, userId, role })
    return
  }
  if (studentId === null) {
    await tx.insert(students).values({ arenaId, userId, name })
    return
  }
  const linked = await tx
    .update(students)
    .set({ userId, active: true })
    .where(and(eq(students.id, studentId), eq(students.arenaId, arenaId), isNull(students.userId)))
    .returning({ id: students.id })
  if (linked.length === 0) throw studentHasAccount()
}

/** Só para responder cedo e com clareza. Quem garante são as constraints, no aceite. */
async function assertNotInside(db: Db, arenaId: number, userId: number, role: AccessRole) {
  if (role === 'teacher') {
    const found = await db
      .select({ id: teachers.id })
      .from(arenaTeachers)
      .innerJoin(teachers, eq(teachers.id, arenaTeachers.teacherId))
      .where(and(eq(arenaTeachers.arenaId, arenaId), eq(teachers.userId, userId)))
    if (found.length > 0) throw alreadyInside('teacher')
  } else if (role === 'student') {
    const isStudent = and(eq(students.arenaId, arenaId), eq(students.userId, userId))
    if ((await db.$count(students, isStudent)) > 0) throw alreadyInside('student')
  } else {
    const isMember = and(eq(arenaMembers.arenaId, arenaId), eq(arenaMembers.userId, userId))
    if ((await db.$count(arenaMembers, isMember)) > 0) throw alreadyInside('staff')
  }
}

async function assertWithoutAccount(db: Db, arenaId: number, studentId: number) {
  const [student] = await db
    .select({ userId: students.userId })
    .from(students)
    .where(and(eq(students.id, studentId), eq(students.arenaId, arenaId)))
  if (!student) throw studentNotFound(422)
  if (student.userId !== null) throw studentHasAccount()
}

function alreadyInside(as: 'staff' | 'teacher' | 'student') {
  if (as === 'staff') {
    return new AppError(409, 'ALREADY_MEMBER', 'Essa pessoa já faz parte da equipe.')
  }
  return as === 'teacher'
    ? new AppError(
        409,
        'ALREADY_TEACHER',
        'Essa pessoa já é professor da arena. Se estiver desativada, reative-a.',
      )
    : new AppError(
        409,
        'ALREADY_STUDENT',
        'Essa pessoa já é aluno da arena. Se estiver desativada, reative-a.',
      )
}

const studentHasAccount = () =>
  new AppError(409, 'STUDENT_HAS_ACCOUNT', 'Esse aluno já está ligado a uma conta.')

const invitationNotFound = () =>
  new AppError(404, 'INVITATION_NOT_FOUND', 'Esse convite não existe mais ou venceu.')
