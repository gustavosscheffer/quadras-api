import { expect, it } from 'vitest'
import { setupApp } from './helpers.ts'

const { app, createFixture, createUser } = await setupApp()

it('responde o health check', async () => {
  const response = await app.inject('/health')
  expect(response.json()).toEqual({ status: 'ok' })
})

it('cadastra e lista uma quadra', async () => {
  const { arena, sport, owner } = await createFixture()
  const url = `/arenas/${arena.id}/courts`

  const created = await app.inject({
    method: 'POST',
    url,
    headers: owner.headers,
    payload: { name: 'Areia 2', covered: true, sportIds: [sport.id] },
  })
  expect(created.statusCode).toBe(201)

  const list = await app.inject(url)
  expect(list.json()).toHaveLength(2)
  expect(list.json()).toContainEqual(created.json())
})

it('rejeita nome repetido na mesma arena', async () => {
  const { arena, sport, owner } = await createFixture()
  const response = await app.inject({
    method: 'POST',
    url: `/arenas/${arena.id}/courts`,
    headers: owner.headers,
    payload: { name: 'Areia 1', sportIds: [sport.id] },
  })
  expect(response.statusCode).toBe(409)
  expect(response.json().code).toBe('COURT_NAME_TAKEN')
})

it('rejeita dados inválidos, modalidade e arena inexistentes', async () => {
  const { arena, owner } = await createFixture()
  const post = (arenaId: number, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/arenas/${arenaId}/courts`,
      headers: owner.headers,
      payload,
    })

  const invalid = await post(arena.id, { name: '' })
  expect(invalid.statusCode).toBe(400)
  expect(invalid.json().code).toBe('VALIDATION_ERROR')
  expect((await post(arena.id, { name: 'X', sportIds: [999] })).statusCode).toBe(422)
  expect((await post(999, { name: 'X', sportIds: [1] })).statusCode).toBe(404)
})

it('só dono e gerente da própria arena cadastram quadra', async () => {
  const { arena, sport, otherOwner, customer } = await createFixture()
  const manager = await createUser('gerente', { arenaId: arena.id, role: 'manager' })
  const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
  const post = (headers?: { authorization: string }) =>
    app.inject({
      method: 'POST',
      url: `/arenas/${arena.id}/courts`,
      headers,
      payload: { name: 'Areia 2', sportIds: [sport.id] },
    })

  expect((await post()).statusCode).toBe(401)
  for (const person of [reception, otherOwner, customer]) {
    const response = await post(person.headers)
    expect(response.statusCode).toBe(403)
    expect(response.json().code).toBe('FORBIDDEN')
  }
  expect((await post(manager.headers)).statusCode).toBe(201)
})
