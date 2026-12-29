import { expect, it } from 'vitest'
import { bookings } from '../src/db/schema.ts'
import { setupApp } from './helpers.ts'

const { app, db, createFixture } = await setupApp()

const HOUR = 60 * 60_000
type Person = { id: number; headers: { authorization: string } }

const list = async (person: Person, query = '') => {
  const response = await app.inject({ url: `/bookings${query}`, headers: person.headers })
  expect(response.statusCode).toBe(200)
  return response.json() as { id: number }[]
}
const ids = async (person: Person, query = '') => (await list(person, query)).map((b) => b.id)

/** Grava direto no banco, para poder escolher horários que já passaram. */
async function bookingIn(person: Person, court: { id: number; arenaId: number }, hours: number) {
  const start = Date.now() + hours * HOUR
  const [booking] = await db
    .insert(bookings)
    .values({
      arenaId: court.arenaId,
      courtId: court.id,
      kind: 'rental',
      status: 'confirmed',
      period: { start: new Date(start), end: new Date(start + HOUR) },
      bookedBy: person.id,
      priceCents: 5000,
    })
    .returning()
  if (!booking) throw new Error('Falha ao criar os dados de teste')
  return booking
}

it('junta as reservas de todas as arenas, da mais próxima para a mais distante', async () => {
  const { arena, court, otherCourt, customer, otherOwner } = await createFixture()
  const far = await bookingIn(customer, court, 72)
  const near = await bookingIn(customer, otherCourt, 48)
  const playing = await bookingIn(customer, court, -0.5)
  await bookingIn(otherOwner, court, 24)

  const rows = await list(customer)
  expect(rows.map((b) => b.id)).toEqual([playing.id, near.id, far.id])
  expect(rows[2]).toEqual({
    id: far.id,
    courtId: court.id,
    kind: 'rental',
    status: 'confirmed',
    startsAt: far.period.start.toISOString(),
    endsAt: far.period.end.toISOString(),
    priceCents: 5000,
    arena: { id: arena.id, name: 'Arena A', timezone: 'America/Sao_Paulo' },
    courtName: 'Areia 1',
    recurringBookingId: null,
    canceledAt: null,
  })
})

it('separa as que passaram e as canceladas, da mais recente para a mais antiga', async () => {
  const { arena, court, customer } = await createFixture()
  const [old, recent] = [
    await bookingIn(customer, court, -72),
    await bookingIn(customer, court, -48),
  ]
  const canceled = await bookingIn(customer, court, 48)
  await app.inject({
    method: 'POST',
    url: `/arenas/${arena.id}/bookings/${canceled.id}/cancel`,
    headers: customer.headers,
  })
  expect(await ids(customer)).toEqual([])
  expect(await ids(customer, '?when=past')).toEqual([recent.id, old.id])
  expect(await list(customer, '?when=canceled')).toMatchObject([
    { id: canceled.id, status: 'canceled', canceledAt: expect.any(String) },
  ])
})

it('divide em páginas de 50', async () => {
  const { court, customer } = await createFixture()
  for (let i = 1; i <= 51; i++) await bookingIn(customer, court, i * 2)
  const pages = [
    await ids(customer),
    await ids(customer, '?page=2'),
    await ids(customer, '?page=3'),
  ]
  expect(pages.map((page) => page.length)).toEqual([50, 1, 0])
  expect(new Set(pages.flat()).size).toBe(51)
})

it('exige login e filtro válido', async () => {
  const { customer } = await createFixture()
  expect((await app.inject('/bookings')).statusCode).toBe(401)
  const wrong = await app.inject({ url: '/bookings?when=x', headers: customer.headers })
  expect(wrong.statusCode).toBe(400)
})
