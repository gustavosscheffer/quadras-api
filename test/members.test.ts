import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { users } from '../src/db/schema.ts'
import { setupApp } from './helpers.ts'

const { app, db, createFixture, createUser } = await setupApp()

type Person = { headers: { authorization: string } }

const request = (
  person: Person | null,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  payload?: object,
) => app.inject({ method, url: `/arenas/${path}`, headers: person?.headers, payload })

it('o dono adiciona, muda o papel e tira alguém da equipe', async () => {
  const { arena, owner, customer } = await createFixture()
  const team = `${arena.id}/members`

  const added = await request(owner, 'POST', team, { email: customer.email, role: 'reception' })
  expect(added.statusCode).toBe(201)
  expect(added.json()).toEqual({
    userId: customer.id,
    name: 'cliente',
    email: customer.email,
    role: 'reception',
  })

  const changed = await request(owner, 'PATCH', `${team}/${customer.id}`, { role: 'manager' })
  expect(changed.json()).toEqual({ ...added.json(), role: 'manager' })
  // O gerente vê a equipe, mas não mexe nela.
  expect((await request(customer, 'GET', team)).json()).toHaveLength(2)
  const promote = await request(customer, 'PATCH', `${team}/${customer.id}`, { role: 'owner' })
  expect(promote.statusCode).toBe(403)

  expect((await request(owner, 'DELETE', `${team}/${customer.id}`)).statusCode).toBe(204)
  expect((await request(customer, 'GET', team)).statusCode).toBe(403)
})

it('exige login e papel na própria arena', async () => {
  const { arena, owner, otherOwner, customer } = await createFixture()
  const team = `${arena.id}/members`
  const payload = { email: customer.email, role: 'owner' }

  expect((await request(null, 'GET', team)).statusCode).toBe(401)
  for (const person of [otherOwner, customer]) {
    expect((await request(person, 'GET', team)).statusCode).toBe(403)
    expect((await request(person, 'POST', team, payload)).statusCode).toBe(403)
    expect((await request(person, 'DELETE', `${team}/${owner.id}`)).statusCode).toBe(403)
  }
})

it('rejeita e-mail sem conta, pessoa repetida e pessoa de outra arena', async () => {
  const { arena, owner, otherOwner } = await createFixture()
  const team = `${arena.id}/members`
  const add = (email: string) => request(owner, 'POST', team, { email, role: 'manager' })

  const unknown = await add('ninguem@exemplo.com')
  expect(unknown.statusCode).toBe(422)
  expect(unknown.json().code).toBe('USER_NOT_FOUND')

  const repeated = await add(owner.email)
  expect(repeated.statusCode).toBe(409)
  expect(repeated.json().code).toBe('ALREADY_MEMBER')

  const outsider = await request(owner, 'DELETE', `${team}/${otherOwner.id}`)
  expect(outsider.statusCode).toBe(404)
  expect(outsider.json().code).toBe('MEMBER_NOT_FOUND')
})

it('nunca deixa a arena sem dono, nem com dois saindo ao mesmo tempo', async () => {
  const { arena, owner } = await createFixture()
  const team = `${arena.id}/members`
  const alone = await request(owner, 'PATCH', `${team}/${owner.id}`, { role: 'manager' })
  expect(alone.statusCode).toBe(409)
  expect(alone.json().code).toBe('LAST_OWNER')

  const partner = await createUser('socio', { arenaId: arena.id, role: 'owner' })
  const responses = await Promise.all([
    request(owner, 'DELETE', `${team}/${owner.id}`),
    request(partner, 'DELETE', `${team}/${partner.id}`),
  ])
  expect(responses.map((r) => r.statusCode).sort()).toEqual([204, 409])
})

it('não põe na equipe quem não confirmou o e-mail', async () => {
  const { arena, owner, customer } = await createFixture()
  await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, customer.id))
  const response = await request(owner, 'POST', `${arena.id}/members`, {
    email: customer.email,
    role: 'manager',
  })
  expect(response.statusCode).toBe(422)
  expect(response.json().code).toBe('USER_NOT_FOUND')
})
