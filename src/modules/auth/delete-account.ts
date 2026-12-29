import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { unauthenticated } from '../../auth.ts'
import type { Db } from '../../db/client.ts'
import {
  accessInvitations,
  arenaMembers,
  arenas,
  arenaTeachers,
  bookings,
  classGroups,
  emailCodes,
  notifications,
  sessions,
  students,
  teacherStudents,
  teachers,
  users,
} from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { lockAdmins } from '../admin/routes.ts'
import { endEnrollments } from '../class-groups/enrollments.ts'

const DELETED_NAME = 'Conta excluída'

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

/**
 * Tira os dados e os acessos da pessoa e deixa a linha de `users`, para reservas, aulas e
 * cancelamentos antigos continuarem no histórico das arenas. Recusa quando a saída deixaria
 * alguém na mão: jogo marcado, arena sem dono ou turma sem professor.
 */
export async function deleteAccount(db: Db, userId: number) {
  await db.transaction(async (tx) => {
    // Antes da conta, porque `lockAdmins` trava várias em ordem, e a desta pessoa é uma delas.
    await leaveAdministration(tx, userId)
    const [account] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .for('no key update')
    if (!account) throw unauthenticated()

    await assertNoUpcomingBookings(tx, userId)
    // Turma, arena, professor e aluno: a ordem das travas do projeto.
    const registrations = await tx
      .select({ id: students.id, arenaId: students.arenaId })
      .from(students)
      .where(eq(students.userId, userId))
      .orderBy(asc(students.id))
    for (const { id, arenaId } of registrations) await endEnrollments(tx, arenaId, id)
    await leaveTeams(tx, userId)
    await stopTeaching(tx, userId)
    await tx
      .update(students)
      .set({ name: DELETED_NAME, phone: null, active: false, acceptsInvites: false })
      .where(eq(students.userId, userId))
    const studentIds = registrations.map(({ id }) => id)
    await tx
      .update(teacherStudents)
      .set({ notes: null })
      .where(inArray(teacherStudents.studentId, studentIds))

    await tx
      .delete(accessInvitations)
      .where(or(eq(accessInvitations.userId, userId), eq(accessInvitations.invitedBy, userId)))
    await tx.delete(notifications).where(eq(notifications.userId, userId))
    await tx.delete(emailCodes).where(eq(emailCodes.userId, userId))
    await tx.delete(sessions).where(eq(sessions.userId, userId))
    await tx
      .update(users)
      .set({
        name: DELETED_NAME,
        // Sem @, nenhuma rota aceita este e-mail, e o de verdade fica livre para outro cadastro.
        email: `conta-excluida-${userId}`,
        passwordHash: 'conta excluída',
        phone: null,
        birthDate: null,
        emailVerifiedAt: null,
        platformAdmin: false,
        deletedAt: sql`now()`,
      })
      .where(eq(users.id, userId))
  })
}

async function leaveAdministration(tx: Tx, userId: number) {
  const [user] = await tx
    .select({ platformAdmin: users.platformAdmin })
    .from(users)
    .where(eq(users.id, userId))
  if (!user?.platformAdmin) return
  const admins = await lockAdmins(tx)
  if (admins.length === 1 && admins[0]?.id === userId) {
    throw new AppError(409, 'LAST_ADMIN', 'A plataforma precisa ter pelo menos um administrador.')
  }
}

async function assertNoUpcomingBookings(tx: Tx, userId: number) {
  const upcoming = await tx.$count(
    bookings,
    and(
      eq(bookings.bookedBy, userId),
      eq(bookings.kind, 'rental'),
      inArray(bookings.status, ['pending', 'confirmed']),
      sql`upper(${bookings.period}) > now()`,
    ),
  )
  if (upcoming === 0) return
  throw new AppError(
    409,
    'HAS_UPCOMING_BOOKINGS',
    'Você ainda tem reservas pela frente. Cancele-as antes, ou espere elas passarem.',
  )
}

async function leaveTeams(tx: Tx, userId: number) {
  const teams = await tx
    .select({ arenaId: arenaMembers.arenaId })
    .from(arenaMembers)
    .where(eq(arenaMembers.userId, userId))
  const ids = teams.map(({ arenaId }) => arenaId)
  // A mesma trava de quem muda a equipe: dois donos saindo juntos deixariam a arena sem dono.
  const locked = await tx
    .select({ id: arenas.id, name: arenas.name })
    .from(arenas)
    .where(inArray(arenas.id, ids))
    .orderBy(asc(arenas.id))
    .for('no key update')
  await tx.delete(arenaMembers).where(eq(arenaMembers.userId, userId))
  const owned = await tx
    .select({ arenaId: arenaMembers.arenaId })
    .from(arenaMembers)
    .where(and(inArray(arenaMembers.arenaId, ids), eq(arenaMembers.role, 'owner')))
  const orphans = locked.filter((arena) => !owned.some(({ arenaId }) => arenaId === arena.id))
  if (orphans.length === 0) return
  throw new AppError(
    409,
    'LAST_OWNER',
    'Você é o único dono de uma arena. Passe-a para outra pessoa antes.',
    {},
    { arenas: orphans },
  )
}

async function stopTeaching(tx: Tx, userId: number) {
  const [teacher] = await tx.select().from(teachers).where(eq(teachers.userId, userId))
  if (!teacher) return
  // Primeiro o UPDATE: ele espera quem estiver criando uma turma para este professor.
  await tx
    .update(arenaTeachers)
    .set({ active: false })
    .where(eq(arenaTeachers.teacherId, teacher.id))
  const isActiveGroup = and(eq(classGroups.teacherId, teacher.id), eq(classGroups.active, true))
  if ((await tx.$count(classGroups, isActiveGroup)) > 0) {
    throw new AppError(
      409,
      'TEACHER_HAS_CLASSES',
      'Você ainda dá aula em alguma turma. Peça à arena para trocar o professor ou encerrá-la.',
    )
  }
  // As observações só o professor lia, e ninguém mais vai poder ler.
  await tx
    .update(teacherStudents)
    .set({ notes: null, endedAt: sql`coalesce(${teacherStudents.endedAt}, current_date)` })
    .where(eq(teacherStudents.teacherId, teacher.id))
  await tx.update(teachers).set({ bio: null }).where(eq(teachers.id, teacher.id))
}
