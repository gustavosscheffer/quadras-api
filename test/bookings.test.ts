import { describe, expect, it } from 'vitest'
import { bookings } from '../src/db/schema.ts'
import { setupApp } from './helpers.ts'

const { app, db, createFixture, createUser } = await setupApp()

const at = (time: string) => `2027-01-05T${time}:00-03:00`

type Person = { headers: { authorization: string } }

const book = (
  person: Person | null,
  arenaId: number,
  courtId: number,
  start: string,
  end: string,
) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/bookings`,
    headers: person?.headers,
    payload: { courtId, startsAt: at(start), endsAt: at(end) },
  })

const cancel = (person: Person | null, arenaId: number, bookingId: number) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/bookings/${bookingId}/cancel`,
    headers: person?.headers,
  })

const list = (arenaId: number, from: string, to: string, courtId?: number) =>
  app.inject({
    url: `/arenas/${arenaId}/bookings`,
    query: { from: at(from), to: at(to), ...(courtId && { courtId: String(courtId) }) },
  })

describe('criar', () => {
  it('cria uma reserva confirmada', async () => {
    const { arena, court, customer } = await createFixture()
    const response = await book(customer, arena.id, court.id, '18:00', '19:00')
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({
      id: expect.any(Number),
      courtId: court.id,
      status: 'confirmed',
      startsAt: '2027-01-05T21:00:00.000Z',
      endsAt: '2027-01-05T22:00:00.000Z',
    })
  })

  it('exige login e guarda quem reservou', async () => {
    const { arena, court, customer } = await createFixture()
    const anonymous = await book(null, arena.id, court.id, '18:00', '19:00')
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.json().code).toBe('UNAUTHENTICATED')

    await book(customer, arena.id, court.id, '18:00', '19:00')
    expect(await db.select().from(bookings)).toMatchObject([{ bookedBy: customer.id }])
  })

  it('rejeita horário sobreposto e aceita o horário seguinte', async () => {
    const { arena, court, customer } = await createFixture()
    await book(customer, arena.id, court.id, '18:00', '19:00')

    const overlap = await book(customer, arena.id, court.id, '18:30', '19:30')
    expect(overlap.statusCode).toBe(409)
    expect(overlap.json().code).toBe('BOOKING_CONFLICT')
    expect((await book(customer, arena.id, court.id, '19:00', '20:00')).statusCode).toBe(201)
  })

  it('aceita só uma entre 50 reservas simultâneas', async () => {
    const { arena, court, customer } = await createFixture()
    const responses = await Promise.all(
      Array.from({ length: 50 }, () => book(customer, arena.id, court.id, '18:00', '19:00')),
    )
    const count = (status: number) => responses.filter((r) => r.statusCode === status).length
    expect(count(201)).toBe(1)
    expect(count(409)).toBe(49)
  })

  it('não falha quando reservas simultâneas se sobrepõem em parte', async () => {
    const { arena, court, customer } = await createFixture()
    const starts = ['18:00', '18:10', '18:20', '18:30']
    const responses = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        book(customer, arena.id, court.id, starts[i % 4] as string, '19:30'),
      ),
    )
    const count = (status: number) => responses.filter((r) => r.statusCode === status).length
    expect(count(201)).toBe(1)
    expect(count(409)).toBe(39)
  })

  it('não deixa reservar a quadra de outra arena', async () => {
    const { arena, otherCourt, customer } = await createFixture()
    const response = await book(customer, arena.id, otherCourt.id, '18:00', '19:00')
    expect(response.statusCode).toBe(404)
    expect(response.json().code).toBe('COURT_NOT_FOUND')
  })

  it('rejeita fim antes do início', async () => {
    const { arena, court, customer } = await createFixture()
    expect((await book(customer, arena.id, court.id, '19:00', '18:00')).statusCode).toBe(400)
  })
})

describe('listar', () => {
  it('traz só as reservas ativas que tocam o intervalo, em ordem', async () => {
    const { arena, otherArena, court, otherCourt, customer } = await createFixture()
    const late = (await book(customer, arena.id, court.id, '20:00', '21:00')).json()
    const early = (await book(customer, arena.id, court.id, '18:00', '19:00')).json()
    const canceled = (await book(customer, arena.id, court.id, '19:00', '20:00')).json()
    await cancel(customer, arena.id, canceled.id)
    await book(customer, arena.id, court.id, '21:00', '22:00') // começa quando o intervalo termina
    await book(customer, otherArena.id, otherCourt.id, '18:00', '19:00')

    const response = await list(arena.id, '18:30', '21:00')
    expect(response.json()).toEqual([early, late])
    expect((await list(arena.id, '18:30', '21:00', otherCourt.id)).json()).toEqual([])
  })

  it('rejeita intervalo invertido', async () => {
    const { arena } = await createFixture()
    const response = await list(arena.id, '21:00', '18:00')
    expect(response.statusCode).toBe(400)
    expect(response.json().code).toBe('VALIDATION_ERROR')
  })
})

describe('cancelar', () => {
  it('libera o horário e pode ser repetido', async () => {
    const { arena, court, customer } = await createFixture()
    const { id } = (await book(customer, arena.id, court.id, '18:00', '19:00')).json()

    const first = await cancel(customer, arena.id, id)
    expect(first.statusCode).toBe(200)
    expect(first.json().status).toBe('canceled')
    expect((await cancel(customer, arena.id, id)).json()).toEqual(first.json())
    expect((await book(customer, arena.id, court.id, '18:00', '19:00')).statusCode).toBe(201)
  })

  it('não cancela a reserva de outra arena', async () => {
    const { arena, otherArena, court, customer, otherOwner } = await createFixture()
    const { id } = (await book(customer, arena.id, court.id, '18:00', '19:00')).json()
    const response = await cancel(otherOwner, otherArena.id, id)
    expect(response.statusCode).toBe(404)
    expect(response.json().code).toBe('BOOKING_NOT_FOUND')
  })
  it('exige login, e só quem reservou ou a equipe da arena cancela', async () => {
    const { arena, court, customer, otherOwner } = await createFixture()
    const stranger = await createUser('estranho')
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
    const { id } = (await book(customer, arena.id, court.id, '18:00', '19:00')).json()

    expect((await cancel(null, arena.id, id)).statusCode).toBe(401)
    expect((await cancel(stranger, arena.id, id)).statusCode).toBe(403)
    expect((await cancel(otherOwner, arena.id, id)).statusCode).toBe(403)
    expect((await book(stranger, arena.id, court.id, '18:00', '19:00')).statusCode).toBe(409)
    expect((await cancel(reception, arena.id, id)).statusCode).toBe(200)
  })

  it('não deixa o cliente cancelar o que não é locação', async () => {
    const { arena, court, customer, owner } = await createFixture()
    const { id } = (await book(customer, arena.id, court.id, '18:00', '19:00')).json()
    await db.update(bookings).set({ kind: 'block' })

    expect((await cancel(customer, arena.id, id)).statusCode).toBe(403)
    expect((await cancel(owner, arena.id, id)).statusCode).toBe(200)
  })
})
