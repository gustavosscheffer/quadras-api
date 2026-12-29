import { describe, expect, it } from 'vitest'
import { nextWeek, setupApp } from './helpers.ts'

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

describe('editar e desativar', () => {
  type Person = { headers: { authorization: string } }
  const change = (person: Person | null, arenaId: number, courtId: number, payload: object) =>
    app.inject({
      method: 'PATCH',
      url: `/arenas/${arenaId}/courts/${courtId}`,
      headers: person?.headers,
      payload,
    })
  const book = (person: Person, arenaId: number, courtId: number, hour = 18) =>
    app.inject({
      method: 'POST',
      url: `/arenas/${arenaId}/bookings`,
      headers: person.headers,
      payload: {
        courtId,
        startsAt: `${nextWeek}T${hour}:00:00Z`,
        endsAt: `${nextWeek}T${hour + 1}:00:00Z`,
      },
    })

  it('muda só o que foi enviado', async () => {
    const { arena, court, sport, owner } = await createFixture()
    const response = await change(owner, arena.id, court.id, { name: ' Central ' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      id: court.id,
      name: 'Central',
      covered: false,
      active: true,
      sportIds: [],
      upcomingBookings: 0,
    })
    const both = await change(owner, arena.id, court.id, { covered: true, sportIds: [sport.id] })
    expect(both.json()).toMatchObject({ name: 'Central', covered: true, sportIds: [sport.id] })
    // Mandar outro campo não desfaz os que já mudaram.
    await change(owner, arena.id, court.id, { name: 'Areia 1' })
    const [listed] = (await app.inject(`/arenas/${arena.id}/courts`)).json()
    expect(listed).toMatchObject({ name: 'Areia 1', covered: true, sportIds: [sport.id] })
  })

  it('desativada, não recebe reservas novas e mantém as que tem', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const { id } = (await book(customer, arena.id, court.id)).json()
    const response = await change(owner, arena.id, court.id, { active: false })
    expect(response.json()).toMatchObject({ active: false, upcomingBookings: 1 })

    for (const person of [customer, owner]) {
      const refused = await book(person, arena.id, court.id, 20)
      expect(refused.statusCode).toBe(409)
      expect(refused.json().code).toBe('COURT_INACTIVE')
    }
    const series = await app.inject({
      method: 'POST',
      url: `/arenas/${arena.id}/recurring-bookings`,
      headers: owner.headers,
      payload: {
        courtId: court.id,
        startsAt: `${nextWeek}T20:00:00Z`,
        endsAt: `${nextWeek}T21:00:00Z`,
        weeks: 2,
      },
    })
    expect(series.json().code).toBe('COURT_INACTIVE')
    const mine = await app.inject({ url: '/bookings', headers: customer.headers })
    expect(mine.json()).toMatchObject([{ id, status: 'confirmed' }])

    await change(owner, arena.id, court.id, { active: true })
    expect((await book(customer, arena.id, court.id, 20)).statusCode).toBe(201)
  })

  it('só a equipe vê as desativadas, quando pede', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await change(owner, arena.id, court.id, { active: false })
    const list = (person: Person | null, query = '') =>
      app.inject({ url: `/arenas/${arena.id}/courts${query}`, headers: person?.headers })
    expect((await list(owner)).json()).toEqual([])
    const all = '?includeInactive=true'
    expect((await list(owner, all)).json()).toMatchObject([{ id: court.id, active: false }])
    expect((await list(null, all)).statusCode).toBe(401)
    expect((await list(customer, all)).statusCode).toBe(403)
  })

  it('rejeita nome repetido, dados inválidos e quadra de outra arena', async () => {
    const { arena, court, otherCourt, sport, owner } = await createFixture()
    const payload = { name: 'Areia 2', sportIds: [sport.id] }
    const url = `/arenas/${arena.id}/courts`
    await app.inject({ method: 'POST', url, headers: owner.headers, payload })
    const repeated = await change(owner, arena.id, court.id, { name: 'Areia 2' })
    expect(repeated.statusCode).toBe(409)
    expect(repeated.json().code).toBe('COURT_NAME_TAKEN')
    for (const wrong of [{}, { name: ' ' }, { sportIds: [] }, { active: null }]) {
      expect((await change(owner, arena.id, court.id, wrong)).statusCode).toBe(400)
    }
    expect((await change(owner, arena.id, court.id, { sportIds: [999] })).statusCode).toBe(422)
    const elsewhere = await change(owner, arena.id, otherCourt.id, { name: 'X' })
    expect(elsewhere.statusCode).toBe(404)
    expect(elsewhere.json().code).toBe('COURT_NOT_FOUND')
  })

  it('só dono e gerente mudam', async () => {
    const { arena, court, otherOwner, customer } = await createFixture()
    const manager = await createUser('gerente', { arenaId: arena.id, role: 'manager' })
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
    const payload = { active: false }
    expect((await change(null, arena.id, court.id, payload)).statusCode).toBe(401)
    for (const person of [reception, otherOwner, customer]) {
      expect((await change(person, arena.id, court.id, payload)).statusCode).toBe(403)
    }
    expect((await change(manager, arena.id, court.id, payload)).statusCode).toBe(200)
  })
})
