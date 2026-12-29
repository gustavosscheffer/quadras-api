import { expect, it } from 'vitest'
import { setupApp } from './helpers.ts'

const { app, createFixture, createUser } = await setupApp()

type Person = { headers: { authorization: string } }

const request = (
  person: Person | null,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  payload?: object,
) => app.inject({ method, url: `/arenas/${path}`, headers: person?.headers, payload })

/** Convida e aceita. */
async function join(arenaId: number, owner: Person, person: Person & { email: string }) {
  const payload = { email: person.email, role: 'reception' }
  const invited = await request(owner, 'POST', `${arenaId}/access-invitations`, payload)
  expect(invited.statusCode).toBe(201)
  return app.inject({
    method: 'POST',
    url: `/access-invitations/${invited.json().id}/accept`,
    headers: person.headers,
  })
}

it('o dono convida, muda o papel e tira alguém da equipe', async () => {
  const { arena, owner, customer } = await createFixture()
  const team = `${arena.id}/members`

  expect((await join(arena.id, owner, customer)).statusCode).toBe(200)
  const added = { userId: customer.id, name: 'cliente', email: customer.email, role: 'reception' }
  expect((await request(owner, 'GET', team)).json()).toContainEqual(added)

  const changed = await request(owner, 'PATCH', `${team}/${customer.id}`, { role: 'manager' })
  expect(changed.json()).toEqual({ ...added, role: 'manager' })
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

  expect((await request(null, 'GET', team)).statusCode).toBe(401)
  for (const person of [otherOwner, customer]) {
    expect((await request(person, 'GET', team)).statusCode).toBe(403)
    expect((await request(person, 'DELETE', `${team}/${owner.id}`)).statusCode).toBe(403)
  }
})

it('não alcança pessoa de outra arena', async () => {
  const { arena, owner, otherOwner } = await createFixture()
  const outsider = await request(owner, 'DELETE', `${arena.id}/members/${otherOwner.id}`)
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
