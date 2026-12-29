import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { bookings, courts, notifications, users } from '../src/db/schema.ts'
import { nextWeek, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, setPrice } = await setupApp()

type Person = { headers: { authorization: string } }

const at = (time: string) => `${nextWeek}T${time}:00-03:00`

const post = (person: Person | null, url: string, payload?: object) =>
  app.inject({ method: 'POST', url, headers: person?.headers, payload })
const block = (person: Person | null, arenaId: number, courtIds: number[], payload: object = {}) =>
  post(person, `/arenas/${arenaId}/blocks`, {
    courtIds,
    title: 'Troca da rede',
    startsAt: at('08:00'),
    endsAt: at('20:00'),
    ...payload,
  })
const book = (person: Person, arenaId: number, courtId: number, from = '18:00', to = '19:00') =>
  post(person, `/arenas/${arenaId}/bookings`, { courtId, startsAt: at(from), endsAt: at(to) })
const cancel = (person: Person, arenaId: number, id: number) =>
  post(person, `/arenas/${arenaId}/bookings/${id}/cancel`)
const list = (person: Person | null, arenaId: number) =>
  app.inject({ url: `/arenas/${arenaId}/blocks`, headers: person?.headers })

/** A arena do cenário, com uma segunda quadra. */
async function createTwoCourts() {
  const fixture = await createFixture()
  const [second] = await db
    .insert(courts)
    .values({ arenaId: fixture.arena.id, name: 'Areia 2' })
    .returning()
  if (!second) throw new Error('Falha ao criar os dados de teste')
  await setPrice(second.id)
  return { ...fixture, second }
}

it('fecha várias quadras, que deixam de receber reservas até o cancelamento', async () => {
  const { arena, court, second, owner, customer } = await createTwoCourts()
  const response = await block(owner, arena.id, [second.id, court.id, court.id], {
    kind: 'tournament',
    title: 'Copa de Verão',
  })
  expect(response.statusCode).toBe(201)
  expect(response.json()).toEqual(
    [court, second].map(({ id }) => ({
      id: expect.any(Number),
      courtId: id,
      kind: 'tournament',
      title: 'Copa de Verão',
      startsAt: `${nextWeek}T11:00:00.000Z`,
      endsAt: `${nextWeek}T23:00:00.000Z`,
    })),
  )
  expect((await list(owner, arena.id)).json()).toEqual(response.json())
  expect((await book(customer, arena.id, court.id)).json().code).toBe('BOOKING_CONFLICT')
  expect((await book(customer, arena.id, court.id, '20:00', '21:00')).statusCode).toBe(201)

  const [first] = response.json()
  expect((await cancel(customer, arena.id, first.id)).statusCode).toBe(403)
  expect((await cancel(owner, arena.id, first.id)).statusCode).toBe(200)
  expect((await list(owner, arena.id)).json()).toMatchObject([{ courtId: second.id }])
  expect((await book(customer, arena.id, court.id)).statusCode).toBe(201)
  const canceled = await app.inject({
    url: `/arenas/${arena.id}/cancellations`,
    headers: owner.headers,
  })
  expect(canceled.json()).toMatchObject([
    {
      kind: 'tournament',
      title: 'Copa de Verão',
      customerName: null,
      canceledBy: { name: 'dona', isCustomer: false },
    },
  ])
})

it('com reserva no caminho, não grava nada e mostra quais são', async () => {
  const { arena, court, second, owner, customer } = await createTwoCourts()
  const late = (await book(customer, arena.id, second.id, '19:00', '20:00')).json()
  const early = (await book(customer, arena.id, second.id, '07:30', '08:30')).json()
  await book(customer, arena.id, court.id, '20:00', '21:00') // começa quando o bloqueio termina
  const response = await block(owner, arena.id, [court.id, second.id])
  expect(response.statusCode).toBe(409)
  expect(response.json()).toEqual({
    code: 'BLOCK_CONFLICT',
    message: expect.any(String),
    conflictCount: 2,
    conflicts: [early, late].map(({ id, startsAt, endsAt }) => ({
      id,
      courtId: second.id,
      kind: 'rental',
      title: null,
      startsAt,
      endsAt,
      courtName: 'Areia 2',
      customerName: 'cliente',
    })),
  })
  expect((await list(owner, arena.id)).json()).toEqual([])
  expect(await db.$count(bookings, eq(bookings.status, 'confirmed'))).toBe(3)

  for (const { id } of [early, late]) await cancel(owner, arena.id, id)
  expect((await block(owner, arena.id, [court.id, second.id])).statusCode).toBe(201)
})

it('vale fora do horário, por vários dias, já começado e em quadra desativada', async () => {
  const { arena, court, owner } = await createFixture()
  await db.update(courts).set({ active: false }).where(eq(courts.id, court.id))
  const response = await block(owner, arena.id, [court.id], {
    startsAt: new Date(Date.now() - 60_000).toISOString(),
    endsAt: at('20:00'),
  })
  expect(response.statusCode).toBe(201)
  expect(await db.$count(notifications)).toBe(0)
})

it('rejeita período terminado, longo demais ou invertido e dados inválidos', async () => {
  const { arena, court, otherCourt, owner } = await createFixture()
  const past = await block(owner, arena.id, [court.id], {
    startsAt: '2026-01-01T08:00:00Z',
    endsAt: '2026-01-01T09:00:00Z',
  })
  expect(past.statusCode).toBe(422)
  expect(past.json().code).toBe('BOOKING_IN_PAST')
  for (const wrong of [
    { courtIds: [] },
    { title: ' ' },
    { kind: 'rental' },
    { endsAt: at('07:00') },
    { endsAt: new Date(Date.now() + 400 * 24 * 60 * 60 * 1000).toISOString() },
  ]) {
    expect((await block(owner, arena.id, [court.id], wrong)).statusCode).toBe(400)
  }
  const elsewhere = await block(owner, arena.id, [court.id, otherCourt.id])
  expect(elsewhere.statusCode).toBe(404)
  expect(elsewhere.json().code).toBe('COURT_NOT_FOUND')
  expect(await db.$count(bookings)).toBe(0)
})

it('só a equipe da arena bloqueia e vê', async () => {
  const { arena, court, customer, otherOwner } = await createFixture()
  const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
  expect((await block(null, arena.id, [court.id])).statusCode).toBe(401)
  expect((await list(null, arena.id)).statusCode).toBe(401)
  for (const person of [customer, otherOwner]) {
    expect((await block(person, arena.id, [court.id])).statusCode).toBe(403)
    expect((await list(person, arena.id)).statusCode).toBe(403)
  }
  expect((await block(reception, arena.id, [court.id])).statusCode).toBe(201)
  // A lista pública mostra que está ocupado, mas não o motivo.
  const all = await app.inject({
    url: `/arenas/${arena.id}/bookings`,
    query: { from: at('00:00'), to: at('23:00') },
  })
  expect(all.json()).toMatchObject([{ kind: 'block' }])
  expect(all.body).not.toContain('Troca da rede')
})

it('o bloqueio não conta como reserva de quem o criou', async () => {
  const { arena, court, owner } = await createFixture()
  await db.update(users).set({ phone: '+5511987654321' })
  const [{ id }] = (await block(owner, arena.id, [court.id])).json()
  expect((await app.inject({ url: '/bookings', headers: owner.headers })).json()).toEqual([])
  const contact = await app.inject({
    url: `/arenas/${arena.id}/bookings/${id}/contact`,
    headers: owner.headers,
  })
  expect(contact.statusCode).toBe(404)
})

it('com bloqueios e reservas simultâneos, um só ocupa cada horário', async () => {
  const { arena, court, second, owner } = await createTwoCourts()
  const responses = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      i % 4 === 0
        ? book(owner, arena.id, i % 8 ? court.id : second.id)
        : block(owner, arena.id, i % 2 ? [court.id, second.id] : [second.id, court.id], {
            startsAt: at(`0${i % 4}:00`),
          }),
    ),
  )
  expect(new Set(responses.map((r) => r.statusCode))).toEqual(new Set([201, 409]))
  for (const { id } of [court, second]) {
    expect(await db.$count(bookings, eq(bookings.courtId, id))).toBe(1)
  }
})
