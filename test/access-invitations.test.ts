import { and, eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import {
  accessInvitations,
  arenaMembers,
  notifications,
  students,
  users,
} from '../src/db/schema.ts'
import { setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, addStudent, addTeacher } = await setupApp()

type Person = { id: number; email: string; headers: { authorization: string } }
type Method = 'GET' | 'POST' | 'DELETE'

async function setup() {
  const fixture = await createFixture()
  const { arena } = fixture
  const request = (person: Person | null, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, headers: person?.headers, payload })
  const url = `/arenas/${arena.id}/access-invitations`
  const invite = (from: Person | null, to: { email: string }, role: string, more: object = {}) =>
    request(from, 'POST', url, { email: to.email, role, ...more })
  const answer = (person: Person | null, id: number, action: 'accept' | 'decline') =>
    request(person, 'POST', `/access-invitations/${id}/${action}`)
  return {
    ...fixture,
    request,
    url,
    invite,
    answer,
    manager: await createUser('gerente', { arenaId: arena.id, role: 'manager' }),
    reception: await createUser('recepcao', { arenaId: arena.id, role: 'reception' }),
  }
}

it('a pessoa só entra na equipe depois de aceitar', async () => {
  const { arena, owner, customer, request, url, invite, answer } = await setup()
  const invited = await invite(owner, { email: ' Cliente@Exemplo.com ' }, 'reception')
  expect(invited.statusCode).toBe(201)
  expect(invited.json()).toEqual({
    id: expect.any(Number),
    role: 'reception',
    name: 'cliente',
    email: customer.email,
    student: null,
    expiresAt: expect.any(String),
  })
  expect((await request(owner, 'GET', url)).json()).toEqual([invited.json()])
  expect((await request(customer, 'GET', url)).statusCode).toBe(403)

  const { id, expiresAt } = invited.json()
  const received = await request(customer, 'GET', '/access-invitations')
  const place = { id: arena.id, name: 'Arena A' }
  expect(received.json()).toEqual([{ id, role: 'reception', arena: place, expiresAt }])

  const accepted = await answer(customer, id, 'accept')
  expect(accepted.statusCode).toBe(200)
  expect(accepted.json()).toEqual({ role: 'reception', arena: place })
  expect((await request(customer, 'GET', url)).statusCode).toBe(200)
  // O convite não serve duas vezes.
  expect((await answer(customer, id, 'accept')).json().code).toBe('INVITATION_NOT_FOUND')

  const notices = await db.select().from(notifications)
  expect(notices).toMatchObject([
    { userId: customer.id, kind: 'access_invitation', title: 'Convite: Arena A' },
    { userId: owner.id, kind: 'access_invitation_answered', title: 'Convite aceito: Arena A' },
  ])
})

it('o professor e o aluno também precisam aceitar', async () => {
  const { arena, manager, reception, customer, request, invite, answer } = await setup()
  const teacher = await createUser('professora')
  const asTeacher = await invite(manager, teacher, 'teacher')
  const asStudent = await invite(reception, customer, 'student')
  const list = (path: string) => request(reception, 'GET', `/arenas/${arena.id}/${path}`)
  expect((await list('teachers')).json()).toEqual([])
  expect((await list('students')).json()).toEqual([])

  await answer(teacher, asTeacher.json().id, 'accept')
  await answer(customer, asStudent.json().id, 'accept')
  expect((await list('teachers')).json()).toMatchObject([{ email: teacher.email, active: true }])
  expect((await list('students')).json()).toMatchObject([
    { name: 'cliente', accountEmail: customer.email, active: true },
  ])
  // O aluno é avisado do que a arena vai ver.
  const [notice] = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, customer.id), eq(notifications.kind, 'access_invitation')))
  expect(notice?.body).toContain('data de nascimento')
})

it('liga o aluno cadastrado sem conta a quem aceitar, sem perder o cadastro', async () => {
  const { arena, otherArena, reception, customer, sport, request, invite, answer } = await setup()
  const levels = [{ sportId: sport.id, level: 3 }]
  const old = await addStudent({ arenaId: arena.id, name: 'Ana', active: false, levels })
  const invited = await invite(reception, customer, 'student', { studentId: old })
  expect(invited.json().student).toEqual({ id: old, name: 'Ana' })
  // O mesmo cadastro não vai para duas pessoas.
  const guest = await createUser('visitante')
  const second = await invite(reception, guest, 'student', { studentId: old })
  expect(second.json().code).toBe('INVITATION_PENDING')

  await answer(customer, invited.json().id, 'accept')
  const shown = await request(reception, 'GET', `/arenas/${arena.id}/students/${old}`)
  expect(shown.json()).toMatchObject({ name: 'cliente', active: true, levels: [{ level: 3 }] })

  const linked = await invite(reception, guest, 'student', { studentId: old })
  expect(linked.statusCode).toBe(409)
  expect(linked.json().code).toBe('STUDENT_HAS_ACCOUNT')
  const outsider = await addStudent({ arenaId: otherArena.id, name: 'Zeca' })
  const wrongArena = await invite(reception, guest, 'student', { studentId: outsider })
  expect(wrongArena.statusCode).toBe(422)
  expect(wrongArena.json().code).toBe('STUDENT_NOT_FOUND')
  expect((await invite(reception, guest, 'student', { studentId: 0 })).statusCode).toBe(400)
})

it('cada papel convida e retira só o que pode', async () => {
  const { owner, manager, reception, otherOwner, customer, request, url, invite } = await setup()
  for (const [person, allowed] of [
    [owner, ['owner', 'teacher', 'student']],
    [manager, ['teacher', 'student']],
    [reception, ['student']],
    [otherOwner, []],
    [customer, []],
  ] as const) {
    for (const role of ['owner', 'teacher', 'student'] as const) {
      const guest = await createUser(`convidado-${person.id}-${role}`)
      const response = await invite(person, guest, role)
      expect(response.statusCode).toBe((allowed as readonly string[]).includes(role) ? 201 : 403)
    }
  }
  expect((await invite(null, customer, 'student')).statusCode).toBe(401)

  const all = (await request(owner, 'GET', url)).json() as { id: number; role: string }[]
  expect(all).toHaveLength(6)
  expect((await request(manager, 'GET', url)).json()).toHaveLength(5)
  expect((await request(reception, 'GET', url)).json()).toHaveLength(3)
  const asOwner = all.find(({ role }) => role === 'owner')
  expect((await request(manager, 'DELETE', `${url}/${asOwner?.id}`)).statusCode).toBe(403)
  expect((await request(owner, 'DELETE', `${url}/${asOwner?.id}`)).statusCode).toBe(204)
  expect((await request(owner, 'DELETE', `${url}/${asOwner?.id}`)).statusCode).toBe(404)
})

it('só a pessoa convidada responde, e a arena retira só os convites dela', async () => {
  const { otherArena, owner, otherOwner, customer, request, invite, answer } = await setup()
  const { id } = (await invite(owner, customer, 'owner')).json()
  for (const action of ['accept', 'decline'] as const) {
    expect((await answer(null, id, action)).statusCode).toBe(401)
    expect((await answer(otherOwner, id, action)).statusCode).toBe(404)
  }
  const fromOther = `/arenas/${otherArena.id}/access-invitations/${id}`
  expect((await request(otherOwner, 'DELETE', fromOther)).statusCode).toBe(404)

  expect((await answer(customer, id, 'decline')).statusCode).toBe(204)
  expect((await answer(customer, id, 'accept')).statusCode).toBe(404)
  expect(await db.$count(arenaMembers, eq(arenaMembers.userId, customer.id))).toBe(0)
  const [notice] = await db.select().from(notifications).where(eq(notifications.userId, owner.id))
  expect(notice?.body).toBe('cliente recusou o convite para entrar como dono.')
})

it('recusa e-mail sem conta confirmada, quem já entrou e convite repetido', async () => {
  const { arena, owner, reception, customer, invite } = await setup()
  const code = async (to: { email: string }, role: string) =>
    (await invite(owner, to, role)).json().code
  expect(await code({ email: 'ninguem@exemplo.com' }, 'teacher')).toBe('USER_NOT_FOUND')
  expect(await code(reception, 'manager')).toBe('ALREADY_MEMBER')
  await addTeacher(arena.id, reception.id)
  expect(await code(reception, 'teacher')).toBe('ALREADY_TEACHER')
  await addStudent({ arenaId: arena.id, name: 'x', userId: reception.id })
  expect(await code(reception, 'student')).toBe('ALREADY_STUDENT')

  // Dois papéis de equipe disputam o mesmo lugar. Equipe, professor e aluno não.
  const roles = ['reception', 'manager']
  const same = await Promise.all(roles.map((role) => invite(owner, customer, role)))
  expect(same.map((r) => r.statusCode).sort()).toEqual([201, 409])
  expect((await invite(owner, customer, 'teacher')).statusCode).toBe(201)
  expect((await invite(owner, customer, 'student')).statusCode).toBe(201)

  await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, customer.id))
  expect(await code(customer, 'manager')).toBe('USER_NOT_FOUND')
})

it('o convite vencido não vale, e dá lugar a outro', async () => {
  const { owner, customer, request, url, invite, answer } = await setup()
  const { id } = (await invite(owner, customer, 'manager')).json()
  await db.update(accessInvitations).set({ expiresAt: new Date(Date.now() - 1000) })
  expect((await answer(customer, id, 'accept')).statusCode).toBe(404)
  expect((await request(customer, 'GET', '/access-invitations')).json()).toEqual([])
  expect((await request(owner, 'GET', url)).json()).toEqual([])
  expect((await invite(owner, customer, 'manager')).statusCode).toBe(201)
})

it('aceitar várias vezes ao mesmo tempo entra uma vez só', async () => {
  const { owner, customer, invite, answer } = await setup()
  const { id } = (await invite(owner, customer, 'student')).json()
  const responses = await Promise.all([1, 2, 3].map(() => answer(customer, id, 'accept')))
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 404, 404])
  expect(await db.$count(students)).toBe(1)
})

it('retirar e convidar de novo não serve para encher a caixa de ninguém', async () => {
  const { owner, customer, request, url, invite } = await setup()
  for (let i = 0; i < 5; i++) {
    const { id } = (await invite(owner, customer, 'manager')).json()
    expect((await request(owner, 'DELETE', `${url}/${id}`)).statusCode).toBe(204)
  }
  expect((await invite(owner, customer, 'manager')).statusCode).toBe(429)
})
