import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { bookings, courts, users } from '../src/db/schema.ts'
import { bookingLimits } from '../src/modules/bookings/limits.ts'
import { nextWeek, PRICE_PER_HOUR, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, setPrice } = await setupApp()

const at = (time: string) => `${nextWeek}T${time}:00-03:00`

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
      kind: 'rental',
      status: 'confirmed',
      startsAt: `${nextWeek}T21:00:00.000Z`,
      endsAt: `${nextWeek}T22:00:00.000Z`,
      priceCents: PRICE_PER_HOUR,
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

describe('limites', () => {
  const MINUTE = 60_000
  const DAY = 24 * 60 * MINUTE
  const { minMinutes, maxMinutes, maxDaysAhead, maxActivePerCustomer } = bookingLimits

  /** Reserva que começa daqui a `fromNow` milissegundos. */
  const bookIn = (
    person: Person,
    arenaId: number,
    courtId: number,
    fromNow: number,
    minutes = 60,
  ) => {
    const start = Date.now() + fromNow
    return app.inject({
      method: 'POST',
      url: `/arenas/${arenaId}/bookings`,
      headers: person.headers,
      payload: {
        courtId,
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(start + minutes * MINUTE).toISOString(),
      },
    })
  }

  /** Ocupa todas as reservas ativas que o cliente pode ter, uma por dia. */
  const fillLimit = async (person: Person, arenaId: number, courtId: number) => {
    const ids: number[] = []
    for (let day = 1; day <= maxActivePerCustomer; day++) {
      const response = await bookIn(person, arenaId, courtId, day * DAY)
      expect(response.statusCode).toBe(201)
      ids.push(response.json().id)
    }
    return ids
  }

  it('aceita só durações entre o mínimo e o máximo', async () => {
    const { arena, court, customer, owner } = await createFixture()
    const tryMinutes = async (person: Person, day: number, minutes: number) =>
      (await bookIn(person, arena.id, court.id, day * DAY, minutes)).statusCode

    expect(await tryMinutes(customer, 1, minMinutes - 1)).toBe(400)
    expect(await tryMinutes(customer, 1, maxMinutes + 1)).toBe(400)
    expect(await tryMinutes(owner, 1, maxMinutes + 1)).toBe(400)
    expect(await tryMinutes(customer, 1, minMinutes)).toBe(201)
    expect(await tryMinutes(customer, 2, maxMinutes)).toBe(201)
  })

  it('não reserva no passado, nem para a equipe', async () => {
    const { arena, court, customer, owner } = await createFixture()
    for (const person of [customer, owner]) {
      const response = await bookIn(person, arena.id, court.id, -MINUTE)
      expect(response.statusCode).toBe(422)
      expect(response.json().code).toBe('BOOKING_IN_PAST')
    }
  })

  it('limita a antecedência do cliente, mas não a da equipe', async () => {
    const { arena, court, customer, owner } = await createFixture()
    const limit = maxDaysAhead * DAY
    const tooFar = await bookIn(customer, arena.id, court.id, limit + MINUTE)
    expect(tooFar.statusCode).toBe(422)
    expect(tooFar.json().code).toBe('BOOKING_TOO_FAR_AHEAD')

    expect((await bookIn(owner, arena.id, court.id, limit + DAY)).statusCode).toBe(201)
    expect((await bookIn(customer, arena.id, court.id, limit - MINUTE)).statusCode).toBe(201)
  })

  it('limita as reservas ativas do cliente, e cancelar libera uma', async () => {
    const { arena, court, customer } = await createFixture()
    // A primeira começa em 24 horas, já no limite do prazo de cancelamento.
    const last = (await fillLimit(customer, arena.id, court.id)).at(-1)

    const extra = await bookIn(customer, arena.id, court.id, 10 * DAY)
    expect(extra.statusCode).toBe(409)
    expect(extra.json().code).toBe('BOOKING_LIMIT_REACHED')

    await cancel(customer, arena.id, last as number)
    expect((await bookIn(customer, arena.id, court.id, 10 * DAY)).statusCode).toBe(201)
  })

  it('não conta reservas que já terminaram, de outra arena ou de outra pessoa', async () => {
    const { arena, otherArena, court, otherCourt, customer } = await createFixture()
    const other = await createUser('outro-cliente')
    await fillLimit(customer, otherArena.id, otherCourt.id)
    await fillLimit(other, arena.id, court.id)
    const start = Date.now() - 2 * DAY
    await db.insert(bookings).values({
      arenaId: arena.id,
      courtId: court.id,
      kind: 'rental',
      status: 'confirmed',
      period: { start: new Date(start), end: new Date(start + 60 * MINUTE) },
      bookedBy: customer.id,
    })

    for (let day = 11; day < 11 + maxActivePerCustomer; day++) {
      expect((await bookIn(customer, arena.id, court.id, day * DAY)).statusCode).toBe(201)
    }
  })

  it('não limita as reservas ativas da equipe', async () => {
    const { arena, court } = await createFixture()
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
    await fillLimit(reception, arena.id, court.id)
    expect((await bookIn(reception, arena.id, court.id, 10 * DAY)).statusCode).toBe(201)
  })

  it('mantém o limite com reservas simultâneas em quadras diferentes', async () => {
    const { arena, customer } = await createFixture()
    const rows = await db
      .insert(courts)
      .values(Array.from({ length: 20 }, (_, i) => ({ arenaId: arena.id, name: `Extra ${i}` })))
      .returning()
    await setPrice(...rows.map((court) => court.id))
    const responses = await Promise.all(
      rows.map((court) => bookIn(customer, arena.id, court.id, DAY)),
    )
    const count = (status: number) => responses.filter((r) => r.statusCode === status).length
    expect(count(201)).toBe(maxActivePerCustomer)
    expect(count(409)).toBe(20 - maxActivePerCustomer)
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

it('só a equipe da arena vê o contato de quem reservou', async () => {
  const { arena, otherArena, court, customer, owner, otherOwner } = await createFixture()
  await db.update(users).set({ phone: '+5511987654321' }).where(eq(users.id, customer.id))
  const created = await app.inject({
    method: 'POST',
    url: `/arenas/${arena.id}/bookings`,
    headers: customer.headers,
    payload: {
      courtId: court.id,
      startsAt: `${nextWeek}T18:00:00Z`,
      endsAt: `${nextWeek}T19:00:00Z`,
    },
  })
  const contact = (headers: Record<string, string>, arenaId = arena.id) =>
    app.inject({ url: `/arenas/${arenaId}/bookings/${created.json().id}/contact`, headers })

  const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
  for (const { headers } of [owner, reception]) {
    const response = await contact(headers)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ name: 'cliente', phone: '+5511987654321' })
  }
  expect((await contact({})).statusCode).toBe(401)
  for (const { headers } of [customer, otherOwner]) {
    expect((await contact(headers)).statusCode).toBe(403)
  }
  const elsewhere = await contact(otherOwner.headers, otherArena.id)
  expect(elsewhere.statusCode).toBe(404)
  expect(elsewhere.json().code).toBe('BOOKING_NOT_FOUND')
})
