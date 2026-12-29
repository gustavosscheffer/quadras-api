import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { arenas, bookings } from '../src/db/schema.ts'
import { nextWeek, PRICE_PER_HOUR, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser } = await setupApp()

type Person = { headers: { authorization: string } }

const weekday = new Date(`${nextWeek}T12:00:00Z`).getUTCDay()
const nextWeekday = (weekday + 1) % 7
const dayAfter = new Date(Date.parse(`${nextWeek}T12:00:00Z`) + 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10)

const hoursUrl = (arenaId: number) => `/arenas/${arenaId}/opening-hours`
const pricesUrl = (arenaId: number, courtId: number) =>
  `/arenas/${arenaId}/courts/${courtId}/prices`

const put = (person: Person | null, url: string, payload: object[]) =>
  app.inject({ method: 'PUT', url, headers: person?.headers, payload })

const hours = (opensAt: string, closesAt: string, day = weekday) => ({
  weekday: day,
  opensAt,
  closesAt,
})
const price = (startsAt: string, endsAt: string, pricePerHourCents: number, day = weekday) => ({
  weekday: day,
  startsAt,
  endsAt,
  pricePerHourCents,
})

/** Horários no fuso de São Paulo, a não ser que `offset` diga outro. */
const book = (
  person: Person,
  arenaId: number,
  courtId: number,
  start: string,
  end: string,
  { endDate = nextWeek, offset = '-03:00' } = {},
) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/bookings`,
    headers: person.headers,
    payload: {
      courtId,
      startsAt: `${nextWeek}T${start}:00${offset}`,
      endsAt: `${endDate}T${end}:00${offset}`,
    },
  })

describe('cadastrar', () => {
  it('troca o horário da semana inteira e devolve em ordem', async () => {
    const { arena, otherArena, owner } = await createFixture()
    const url = hoursUrl(arena.id)
    const week = [
      hours('06:00', '12:00', 1),
      hours('14:00', '24:00', 1),
      hours('08:00', '12:00', 6),
    ]

    const response = await put(owner, url, week.toReversed())
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(week)
    expect((await app.inject(url)).json()).toEqual(week)
    expect((await app.inject(hoursUrl(otherArena.id))).json()).toHaveLength(7)

    expect((await put(owner, url, [])).json()).toEqual([])
  })

  it('troca os preços da quadra', async () => {
    const { arena, otherArena, court, otherCourt, owner } = await createFixture()
    const url = pricesUrl(arena.id, court.id)
    const prices = [price('06:00', '17:00', 8000, 1), price('17:00', '23:00', 12000, 1)]

    const response = await put(owner, url, prices)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(prices)
    expect((await app.inject(url)).json()).toEqual(prices)
    expect((await app.inject(pricesUrl(otherArena.id, otherCourt.id))).json()).toHaveLength(7)
  })

  it('rejeita faixa invertida, sobreposta ou fora do formato', async () => {
    const { arena, court, owner } = await createFixture()
    const invalid = [
      [hours('18:00', '08:00')],
      [hours('08:00', '08:00')],
      [hours('14:00', '20:00'), hours('08:00', '14:01')],
      [hours('8:00', '12:00')],
      [hours('24:00', '24:00')],
      [hours('08:00', '12:00', 7)],
    ]
    for (const payload of invalid) {
      const response = await put(owner, hoursUrl(arena.id), payload)
      expect(response.statusCode).toBe(400)
      expect(response.json().code).toBe('VALIDATION_ERROR')
    }
    const url = pricesUrl(arena.id, court.id)
    const overlap = [price('08:00', '12:00', 1), price('11:00', '13:00', 1)]
    expect((await put(owner, url, overlap)).statusCode).toBe(400)
    expect((await put(owner, url, [price('08:00', '12:00', -1)])).statusCode).toBe(400)
    expect((await put(owner, url, [price('08:00', '12:00', 1.5)])).statusCode).toBe(400)
  })

  it('só dono e gerente da própria arena mudam', async () => {
    const { arena, court, otherOwner, customer } = await createFixture()
    const manager = await createUser('gerente', { arenaId: arena.id, role: 'manager' })
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })

    for (const url of [hoursUrl(arena.id), pricesUrl(arena.id, court.id)]) {
      expect((await put(null, url, [])).statusCode).toBe(401)
      for (const person of [reception, otherOwner, customer]) {
        expect((await put(person, url, [])).statusCode).toBe(403)
      }
      expect((await put(manager, url, [])).statusCode).toBe(200)
    }
  })

  it('responde 404 para arena inexistente e quadra de outra arena', async () => {
    const { arena, otherCourt, owner } = await createFixture()
    const missing = await app.inject(hoursUrl(999))
    expect(missing.statusCode).toBe(404)
    expect(missing.json().code).toBe('ARENA_NOT_FOUND')

    const url = pricesUrl(arena.id, otherCourt.id)
    for (const response of [await app.inject(url), await put(owner, url, [])]) {
      expect(response.statusCode).toBe(404)
      expect(response.json().code).toBe('COURT_NOT_FOUND')
    }
  })

  it('não mistura as faixas de trocas simultâneas', async () => {
    const { arena, court, owner } = await createFixture()
    const times = Array.from({ length: 20 }, (_, i) => i)
    await Promise.all(
      times.flatMap((i) => [
        put(owner, hoursUrl(arena.id), [hours('08:00', `${10 + (i % 10)}:00`)]),
        put(owner, pricesUrl(arena.id, court.id), [price('08:00', '12:00', i)]),
      ]),
    )
    expect((await app.inject(hoursUrl(arena.id))).json()).toHaveLength(1)
    expect((await app.inject(pricesUrl(arena.id, court.id))).json()).toHaveLength(1)
  })
})

describe('reservar', () => {
  it('só aceita horário em que a arena está aberta, também para a equipe', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await put(owner, hoursUrl(arena.id), [hours('08:00', '12:00'), hours('14:00', '22:00')])

    const closed = [
      ['07:30', '08:30'],
      ['11:30', '14:30'],
      ['12:30', '13:30'],
      ['21:30', '22:30'],
    ] as const
    for (const person of [customer, owner]) {
      for (const [start, end] of closed) {
        const response = await book(person, arena.id, court.id, start, end)
        expect(response.statusCode).toBe(422)
        expect(response.json().code).toBe('ARENA_CLOSED')
      }
    }
    expect((await book(customer, arena.id, court.id, '08:00', '09:00')).statusCode).toBe(201)
    expect((await book(customer, arena.id, court.id, '21:00', '22:00')).statusCode).toBe(201)
  })

  it('recusa quando a arena não cadastrou horário', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await put(owner, hoursUrl(arena.id), [])
    const response = await book(customer, arena.id, court.id, '18:00', '19:00')
    expect(response.statusCode).toBe(422)
    expect(response.json().code).toBe('ARENA_CLOSED')
  })

  it('recusa quando falta preço em qualquer parte do horário', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await put(owner, pricesUrl(arena.id, court.id), [price('08:00', '18:00', 8000)])
    for (const [start, end] of [
      ['17:30', '18:30'],
      ['19:00', '20:00'],
    ] as const) {
      const response = await book(customer, arena.id, court.id, start, end)
      expect(response.statusCode).toBe(422)
      expect(response.json().code).toBe('PRICE_NOT_SET')
    }
    expect(await db.$count(bookings)).toBe(0)
  })

  it('cobra cada trecho pelo preço da sua faixa', async () => {
    const { arena, court, owner } = await createFixture()
    await put(owner, pricesUrl(arena.id, court.id), [
      price('08:00', '17:00', 8000),
      price('17:00', '23:00', 12000),
      price('23:00', '24:00', 0),
    ])
    const priceOf = async (start: string, end: string) =>
      (await book(owner, arena.id, court.id, start, end)).json().priceCents

    expect(await priceOf('09:00', '10:30')).toBe(12000)
    expect(await priceOf('16:30', '18:00')).toBe(4000 + 12000)
    expect(await priceOf('20:00', '20:50')).toBe(10000)
    expect(await priceOf('23:00', '23:30')).toBe(0)
  })

  it('arredonda o total para o centavo mais próximo', async () => {
    const { arena, court, owner } = await createFixture()
    await put(owner, pricesUrl(arena.id, court.id), [price('08:00', '18:00', 9999)])
    const response = await book(owner, arena.id, court.id, '09:00', '09:50')
    expect(response.json().priceCents).toBe(8333) // 8332,5
  })

  it('atravessa a meia-noite usando as faixas dos dois dias', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await put(owner, hoursUrl(arena.id), [
      hours('18:00', '24:00'),
      hours('00:00', '01:00', nextWeekday),
    ])
    await put(owner, pricesUrl(arena.id, court.id), [
      price('18:00', '24:00', 10000),
      price('00:00', '01:00', 20000, nextWeekday),
    ])
    const endDate = dayAfter
    const late = await book(customer, arena.id, court.id, '23:00', '01:30', { endDate })
    expect(late.json().code).toBe('ARENA_CLOSED')
    const response = await book(customer, arena.id, court.id, '23:00', '01:00', { endDate })
    expect(response.statusCode).toBe(201)
    expect(response.json().priceCents).toBe(30000)
  })

  it('usa o dia e a hora do fuso da arena', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await db.update(arenas).set({ timezone: 'Asia/Tokyo' }).where(eq(arenas.id, arena.id))
    // 23h em UTC já são 8h do dia seguinte em Tóquio.
    await put(owner, hoursUrl(arena.id), [hours('08:00', '09:00', nextWeekday)])
    const inUtc = { offset: 'Z' }
    const closed = await book(customer, arena.id, court.id, '08:00', '09:00', inUtc)
    expect(closed.json().code).toBe('ARENA_CLOSED')
    const open = await book(customer, arena.id, court.id, '23:00', '23:59', inUtc)
    expect(open.statusCode).toBe(201)
  })

  it('mantém o valor da reserva quando o preço muda', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const { id } = (await book(customer, arena.id, court.id, '18:00', '19:00')).json()
    await put(owner, pricesUrl(arena.id, court.id), [price('08:00', '20:00', 1)])
    const canceled = await app.inject({
      method: 'POST',
      url: `/arenas/${arena.id}/bookings/${id}/cancel`,
      headers: customer.headers,
    })
    expect(canceled.json().priceCents).toBe(PRICE_PER_HOUR)
  })
})
