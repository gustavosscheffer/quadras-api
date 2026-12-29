import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { hashPassword } from '../src/auth.ts'
import {
  accessInvitations,
  arenaMembers,
  bookings,
  classGroups,
  notifications,
  sessions,
  students,
  teacherStudents,
  users,
} from '../src/db/schema.ts'
import { nextWeek, setupApp } from './helpers.ts'

const { app, db, outbox, createFixture, createUser, addStudent, addTeacher } = await setupApp()

type Person = { id: number; email: string; headers: { authorization: string } }

const password = 'praia-2027'
const passwordHash = await hashPassword(password)
const setPassword = (person: Person) =>
  db.update(users).set({ passwordHash }).where(eq(users.id, person.id))

const post = (person: Person | null, path: string, payload?: object) =>
  app.inject({ method: 'POST', url: `/auth/${path}`, headers: person?.headers, payload })
const me = (person: Person) => app.inject({ url: '/auth/me', headers: person.headers })
const login = (email: string) => post(null, 'login', { email, password })
const remove = (person: Person) => post(person, 'delete', { password })
const lastCode = () => /\d{6}/.exec(outbox.at(-1)?.text ?? '')?.[0] as string

it('muda o nome', async () => {
  const { customer } = await createFixture()
  const change = (payload: object) =>
    app.inject({ method: 'PATCH', url: '/auth/me', headers: customer.headers, payload })
  expect((await change({ name: ' Ana Lima ' })).json().name).toBe('Ana Lima')
  expect((await change({ name: ' ' })).statusCode).toBe(400)
  expect((await me(customer)).json().name).toBe('Ana Lima')
})

it('troca o e-mail só depois do código que foi para o novo', async () => {
  const { customer } = await createFixture()
  await setPassword(customer)
  const other = (await login(customer.email)).json().token
  const newEmail = 'nova@exemplo.com'

  expect((await post(null, 'email', { email: newEmail, password })).statusCode).toBe(401)
  const wrong = await post(customer, 'email', { email: newEmail, password: 'errada' })
  expect(wrong.statusCode).toBe(403)
  expect(wrong.json().code).toBe('WRONG_PASSWORD')
  expect(outbox).toEqual([])

  expect((await post(customer, 'email', { email: ' Nova@Exemplo.com', password })).statusCode).toBe(
    204,
  )
  expect(outbox.at(-1)?.to).toBe(newEmail)
  expect((await me(customer)).json().email).toBe(customer.email)
  const code = lastCode()
  const bad = await post(customer, 'email/confirm', {
    code: code === '000000' ? '1'.repeat(6) : '000000',
  })
  expect(bad.json().code).toBe('INVALID_CODE')

  const changed = await post(customer, 'email/confirm', { code })
  expect(changed.statusCode).toBe(200)
  expect(changed.json()).toMatchObject({ email: newEmail, emailVerified: true })
  // Quem tinha o endereço antigo fica sabendo.
  expect(outbox.at(-1)).toMatchObject({ to: customer.email, subject: 'Seu e-mail foi trocado' })
  expect((await me(customer)).json().email).toBe(newEmail)
  const otherDevice = { headers: { authorization: `Bearer ${other}` } }
  expect((await app.inject({ url: '/auth/me', ...otherDevice })).statusCode).toBe(401)
  expect((await login(customer.email)).statusCode).toBe(401)
  expect((await login(newEmail)).statusCode).toBe(200)
  expect((await post(customer, 'email/confirm', { code })).statusCode).toBe(422)
})

it('não troca para o e-mail de outra conta, nem se ela for confirmada no meio', async () => {
  const { customer, owner } = await createFixture()
  await setPassword(customer)
  const taken = await post(customer, 'email', { email: owner.email, password })
  expect(taken.statusCode).toBe(409)
  expect(taken.json().code).toBe('EMAIL_TAKEN')

  await post(customer, 'email', { email: 'nova@exemplo.com', password })
  const code = lastCode()
  const late = await createUser('nova')
  expect((await post(customer, 'email/confirm', { code })).json().code).toBe('EMAIL_TAKEN')
  // Quem não confirmou não segura o endereço.
  await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, late.id))
  expect((await post(customer, 'email/confirm', { code })).statusCode).toBe(200)
})

it('limita as tentativas de senha de quem achou um aparelho logado', async () => {
  const { customer } = await createFixture()
  await setPassword(customer)
  for (let i = 0; i < 10; i++) {
    expect((await post(customer, 'delete', { password: 'errada' })).statusCode).toBe(403)
  }
  expect((await remove(customer)).statusCode).toBe(429)
})

it('exclui a conta, apaga os dados pessoais e guarda o histórico da arena', async () => {
  const { arena, court, sport, owner, customer } = await createFixture()
  await setPassword(customer)
  await db
    .update(users)
    .set({ phone: '+5511987654321', birthDate: '2015-08-10' })
    .where(eq(users.id, customer.id))
  const hour = 60 * 60_000
  const period = { start: new Date(Date.now() - 3 * hour), end: new Date(Date.now() - 2 * hour) }
  const [booking] = await db
    .insert(bookings)
    .values({
      arenaId: arena.id,
      courtId: court.id,
      kind: 'rental',
      status: 'confirmed',
      period,
      bookedBy: customer.id,
    })
    .returning()
  const teacher = await createUser('professora')
  const teacherId = await addTeacher(arena.id, teacher.id)
  const levels = [{ sportId: sport.id, level: 2 }]
  const studentId = await addStudent({
    arenaId: arena.id,
    name: 'cliente',
    phone: '+5511987654321',
    userId: customer.id,
    levels,
    teacherId,
  })
  await db.update(teacherStudents).set({ notes: 'Dor no joelho' })
  const request = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
    app.inject({ method, url: `/arenas/${arena.id}/${path}`, headers: owner.headers, payload })
  await request('POST', 'access-invitations', { email: customer.email, role: 'manager' })

  expect((await post(customer, 'delete', { password: 'errada' })).statusCode).toBe(403)
  expect((await post(null, 'delete', { password })).statusCode).toBe(401)
  const removed = await remove(customer)
  expect(removed.statusCode).toBe(204)
  expect(outbox.at(-1)).toMatchObject({ to: customer.email, subject: 'Sua conta foi excluída' })

  const [row] = await db.select().from(users).where(eq(users.id, customer.id))
  expect(row).toMatchObject({ name: 'Conta excluída', phone: null, birthDate: null })
  expect(JSON.stringify(row)).not.toContain('cliente')
  const [student] = await db.select().from(students).where(eq(students.id, studentId))
  expect(student).toMatchObject({ name: 'Conta excluída', phone: null, active: false })
  expect(await db.$count(teacherStudents, eq(teacherStudents.notes, 'Dor no joelho'))).toBe(0)
  for (const table of [sessions, notifications, accessInvitations] as const) {
    expect(await db.$count(table, eq(table.userId, customer.id))).toBe(0)
  }
  expect((await me(customer)).statusCode).toBe(401)
  expect((await login(customer.email)).statusCode).toBe(401)

  const contact = await request('GET', `bookings/${booking?.id}/contact`)
  expect(contact.json()).toEqual({ name: 'Conta excluída', phone: null })
  const listed = await request('GET', 'students?includeInactive=true')
  expect(listed.json()).toMatchObject([
    { name: 'Conta excluída', phone: null, birthDate: null, accountEmail: null },
  ])
  const back = await request('PATCH', `students/${studentId}`, { active: true })
  expect(back.json().code).toBe('STUDENT_WITHOUT_ACCOUNT')
  // Cancelar uma reserva antiga não tenta avisar quem não existe mais.
  expect((await request('POST', `bookings/${booking?.id}/cancel`)).statusCode).toBe(200)
  expect(await db.$count(notifications, eq(notifications.userId, customer.id))).toBe(0)

  // O e-mail fica livre.
  const again = await post(null, 'signup', {
    name: 'Ana',
    email: customer.email,
    phone: '11987654321',
    birthDate: '1992-02-29',
    password,
  })
  expect(again.statusCode).toBe(201)
  expect(again.json().user.id).not.toBe(customer.id)
})

it('não exclui quem tem reserva pela frente', async () => {
  const { arena, court, customer } = await createFixture()
  await setPassword(customer)
  const booked = await app.inject({
    method: 'POST',
    url: `/arenas/${arena.id}/bookings`,
    headers: customer.headers,
    payload: {
      courtId: court.id,
      startsAt: `${nextWeek}T18:00:00Z`,
      endsAt: `${nextWeek}T19:00:00Z`,
    },
  })
  const refused = await remove(customer)
  expect(refused.statusCode).toBe(409)
  expect(refused.json().code).toBe('HAS_UPCOMING_BOOKINGS')
  expect((await me(customer)).json().name).toBe('cliente')

  const url = `/arenas/${arena.id}/bookings/${booked.json().id}/cancel`
  await app.inject({ method: 'POST', url, headers: customer.headers })
  expect((await remove(customer)).statusCode).toBe(204)
})

it('nunca deixa a arena sem dono, nem com dois excluindo a conta ao mesmo tempo', async () => {
  const { arena, owner } = await createFixture()
  await setPassword(owner)
  const alone = await remove(owner)
  expect(alone.statusCode).toBe(409)
  expect(alone.json()).toMatchObject({
    code: 'LAST_OWNER',
    arenas: [{ id: arena.id, name: 'Arena A' }],
  })
  expect(await db.$count(arenaMembers, eq(arenaMembers.userId, owner.id))).toBe(1)

  const partner = await createUser('socio', { arenaId: arena.id, role: 'owner' })
  await setPassword(partner)
  const responses = await Promise.all([remove(owner), remove(partner)])
  expect(responses.map((r) => r.statusCode).sort()).toEqual([204, 409])
  expect(await db.$count(arenaMembers, eq(arenaMembers.arenaId, arena.id))).toBe(1)
})

it('nunca deixa a plataforma sem administrador', async () => {
  const { customer } = await createFixture()
  const other = await createUser('admin')
  const admins = [customer, other]
  for (const admin of admins) {
    await setPassword(admin)
    await db.update(users).set({ platformAdmin: true }).where(eq(users.id, admin.id))
  }
  const responses = await Promise.all(admins.map(remove))
  expect(responses.map((r) => r.statusCode).sort()).toEqual([204, 409])
  expect(responses.find((r) => r.statusCode === 409)?.json().code).toBe('LAST_ADMIN')
  expect(await db.$count(users, eq(users.platformAdmin, true))).toBe(1)
})

it('o professor sai depois que as turmas dele têm outro', async () => {
  const { arena, court, sport, owner } = await createFixture()
  const teacher = await createUser('professora')
  await setPassword(teacher)
  const teacherId = await addTeacher(arena.id, teacher.id)
  await addStudent({ arenaId: arena.id, name: 'Ana', teacherId })
  await db.update(teacherStudents).set({ notes: 'Canhota' })
  const [group] = await db
    .insert(classGroups)
    .values({
      arenaId: arena.id,
      teacherId,
      courtId: court.id,
      sportId: sport.id,
      name: 'Turma',
      minLevel: 1,
      maxLevel: 5,
      capacity: 4,
      weekday: 1,
      startsAt: '18:00',
    })
    .returning()
  expect((await remove(teacher)).json().code).toBe('TEACHER_HAS_CLASSES')

  await db
    .update(classGroups)
    .set({ active: false })
    .where(eq(classGroups.id, group?.id ?? 0))
  expect((await remove(teacher)).statusCode).toBe(204)
  const url = `/arenas/${arena.id}/teachers`
  const listed = await app.inject({ url: `${url}?includeInactive=true`, headers: owner.headers })
  expect(listed.json()).toEqual([])
  const back = await app.inject({
    method: 'PATCH',
    url: `${url}/${teacherId}`,
    headers: owner.headers,
    payload: { active: true },
  })
  expect(back.statusCode).toBe(404)
  const [link] = await db.select().from(teacherStudents)
  expect(link).toMatchObject({ notes: null, endedAt: expect.any(String) })
})

it('excluir a conta e aceitar um convite ao mesmo tempo não deixa acesso para trás', async () => {
  const { arena, owner, customer } = await createFixture()
  await setPassword(customer)
  const invited = await app.inject({
    method: 'POST',
    url: `/arenas/${arena.id}/access-invitations`,
    headers: owner.headers,
    payload: { email: customer.email, role: 'manager' },
  })
  const [removed, accepted] = await Promise.all([
    remove(customer),
    app.inject({
      method: 'POST',
      url: `/access-invitations/${invited.json().id}/accept`,
      headers: customer.headers,
    }),
  ])
  expect(removed.statusCode).toBe(204)
  expect([200, 401, 404]).toContain(accepted.statusCode)
  expect(await db.$count(arenaMembers, eq(arenaMembers.userId, customer.id))).toBe(0)
})
