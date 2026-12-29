import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach } from 'vitest'
import { buildApp } from '../src/app.ts'
import { createSession, type Role } from '../src/auth.ts'
import { createDb } from '../src/db/client.ts'
import {
  arenaMembers,
  arenas,
  arenaTeachers,
  courts,
  openingHours,
  priceRules,
  sports,
  studentLevels,
  students,
  teacherStudents,
  teachers,
  users,
} from '../src/db/schema.ts'
import type { Email } from '../src/email.ts'

/** Data (AAAA-MM-DD) daqui a uma semana: sempre futura e dentro da antecedência permitida. */
export const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

/** Preço por hora que `setPrice` usa em toda a semana. */
export const PRICE_PER_HOUR = 10_000
const week = [0, 1, 2, 3, 4, 5, 6]

/** Sobe a aplicação contra o banco de teste, que é limpo antes de cada teste. */
export async function setupApp() {
  const { db, close } = createDb(process.env.TEST_DATABASE_URL as string)
  /** E-mails "enviados" no teste atual. */
  const outbox: Email[] = []
  const sendEmail = async (email: Email) => {
    outbox.push(email)
  }
  const app = await buildApp({ db, sendEmail, logLevel: 'silent' })

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE arenas, sports, users, rate_limits RESTART IDENTITY CASCADE`)
    outbox.length = 0
  })
  afterAll(async () => {
    await app.close()
    await close()
  })

  /** Conta confirmada e já logada: passe `headers` no `app.inject`. */
  async function createUser(name: string, member?: { arenaId: number; role: Role }) {
    const [user] = await db
      .insert(users)
      .values({
        name,
        email: `${name}@exemplo.com`,
        passwordHash: 'sem senha',
        emailVerifiedAt: new Date(),
      })
      .returning()
    if (!user) throw new Error('Falha ao criar os dados de teste')
    if (member) await db.insert(arenaMembers).values({ ...member, userId: user.id })
    const { token } = await createSession(db, user.id)
    return { id: user.id, email: user.email, headers: { authorization: `Bearer ${token}` } }
  }

  /** Professor já aceito na arena. O caminho do convite está em access-invitations.test.ts. */
  async function addTeacher(arenaId: number, userId: number) {
    await db.insert(teachers).values({ userId }).onConflictDoNothing()
    const [teacher] = await db.select().from(teachers).where(eq(teachers.userId, userId))
    if (!teacher) throw new Error('Falha ao criar os dados de teste')
    await db.insert(arenaTeachers).values({ arenaId, teacherId: teacher.id })
    return teacher.id
  }

  type NewStudent = typeof students.$inferInsert & {
    levels?: { sportId: number; level: number }[]
    teacherId?: number
  }
  /** Aluno já aceito. Sem `userId`, é um dos cadastrados antes de a conta ser obrigatória. */
  async function addStudent({ levels = [], teacherId, ...values }: NewStudent) {
    const [student] = await db.insert(students).values(values).returning()
    if (!student) throw new Error('Falha ao criar os dados de teste')
    const studentId = student.id
    if (levels.length > 0) {
      await db.insert(studentLevels).values(levels.map((level) => ({ ...level, studentId })))
    }
    if (teacherId) {
      const since = new Date().toISOString().slice(0, 10)
      await db
        .insert(teacherStudents)
        .values({ arenaId: values.arenaId, teacherId, studentId, since })
    }
    return studentId
  }

  /** Dá às quadras o mesmo preço em qualquer dia e hora. */
  async function setPrice(...courtIds: number[]) {
    await db.insert(priceRules).values(
      courtIds.flatMap((courtId) =>
        week.map((weekday) => ({
          courtId,
          weekday,
          startsAt: '00:00',
          endsAt: '24:00',
          pricePerHourCents: PRICE_PER_HOUR,
        })),
      ),
    )
  }

  /** Duas arenas com uma quadra e um dono cada, e um cliente sem vínculo com elas. Abrem 24 horas. */
  async function createFixture() {
    const [arena, otherArena] = await db
      .insert(arenas)
      .values([
        { name: 'Arena A', slug: 'a', status: 'approved' },
        { name: 'Arena B', slug: 'b', status: 'approved' },
      ])
      .returning()
    const [sport] = await db.insert(sports).values({ name: 'Beach tennis' }).returning()
    if (!arena || !otherArena || !sport) throw new Error('Falha ao criar os dados de teste')
    const [court, otherCourt] = await db
      .insert(courts)
      .values([
        { arenaId: arena.id, name: 'Areia 1' },
        { arenaId: otherArena.id, name: 'Areia 1' },
      ])
      .returning()
    if (!court || !otherCourt) throw new Error('Falha ao criar os dados de teste')
    await db
      .insert(openingHours)
      .values(
        [arena.id, otherArena.id].flatMap((arenaId) =>
          week.map((weekday) => ({ arenaId, weekday, opensAt: '00:00', closesAt: '24:00' })),
        ),
      )
    await setPrice(court.id, otherCourt.id)
    const owner = await createUser('dona', { arenaId: arena.id, role: 'owner' })
    const otherOwner = await createUser('outra-dona', { arenaId: otherArena.id, role: 'owner' })
    const customer = await createUser('cliente')
    return { arena, otherArena, sport, court, otherCourt, owner, otherOwner, customer }
  }

  return { app, db, outbox, createFixture, createUser, setPrice, addTeacher, addStudent }
}
