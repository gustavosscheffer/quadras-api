import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { arenas, bookings, openingHours, priceRules, users } from '../src/db/schema.ts'
import { bookingLimits, recurringLimits } from '../src/modules/bookings/limits.ts'
import { nextWeek, PRICE_PER_HOUR, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser } = await setupApp()

const HOUR = 60 * 60_000
const WEEK = 7 * 24 * HOUR
type Person = { id: number; email: string; headers: { authorization: string } }

/** Instante em São Paulo, `weeks` semanas depois de `nextWeek`. */
const at = (time: string, weeks = 0) =>
  new Date(Date.parse(`${nextWeek}T${time}:00-03:00`) + weeks * WEEK).toISOString()

const create = (person: Person | null, arenaId: number, courtId: number, extra: object = {}) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/recurring-bookings`,
    headers: person?.headers,
    payload: { courtId, startsAt: at('18:00'), endsAt: at('19:00'), weeks: 4, ...extra },
  })

const book = (person: Person, arenaId: number, courtId: number, startsAt: string, endsAt: string) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/bookings`,
    headers: person.headers,
    payload: { courtId, startsAt, endsAt },
  })

const get = (person: Person | null, arenaId: number, id?: number) =>
  app.inject({
    url: `/arenas/${arenaId}/recurring-bookings${id === undefined ? '' : `/${id}`}`,
    headers: person?.headers,
  })

const cancel = (person: Person | null, arenaId: number, id: number) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/recurring-bookings/${id}/cancel`,
    headers: person?.headers,
  })

const cancelWeek = (person: Person, arenaId: number, bookingId: number) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/bookings/${bookingId}/cancel`,
    headers: person.headers,
  })

const startsOf = (rows: { startsAt: string }[]) => rows.map((row) => row.startsAt)

describe('criar', () => {
  it('reserva uma vez por semana no nome do cliente', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const response = await create(owner, arena.id, court.id, { customerEmail: customer.email })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({
      id: expect.any(Number),
      courtId: court.id,
      customerName: 'cliente',
      startsAt: at('18:00'),
      endsAt: at('19:00'),
      weeks: 4,
      bookings: [0, 1, 2, 3].map((week) => ({
        id: expect.any(Number),
        courtId: court.id,
        kind: 'rental',
        status: 'confirmed',
        startsAt: at('18:00', week),
        endsAt: at('19:00', week),
        priceCents: PRICE_PER_HOUR,
      })),
      skipped: [],
    })
    const rows = await db.select().from(bookings)
    expect(new Set(rows.map((row) => row.bookedBy))).toEqual(new Set([customer.id]))
  })

  it('sem cliente, fica no nome de quem criou', async () => {
    const { arena, court } = await createFixture()
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
    expect((await create(reception, arena.id, court.id)).json().customerName).toBe('recepcao')
  })

  it('só a equipe da própria arena cria', async () => {
    const { arena, court, otherCourt, owner, otherOwner, customer } = await createFixture()
    expect((await create(null, arena.id, court.id)).statusCode).toBe(401)
    for (const person of [customer, otherOwner]) {
      expect((await create(person, arena.id, court.id)).statusCode).toBe(403)
    }
    const response = await create(owner, arena.id, otherCourt.id)
    expect(response.statusCode).toBe(404)
    expect(response.json().code).toBe('COURT_NOT_FOUND')
  })

  it('pula as semanas ocupadas e diz quais foram', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await book(customer, arena.id, court.id, at('18:30', 1), at('19:30', 1))
    await book(customer, arena.id, court.id, at('19:00', 2), at('20:00', 2)) // só encosta

    const response = await create(owner, arena.id, court.id)
    expect(response.statusCode).toBe(201)
    expect(startsOf(response.json().bookings)).toEqual([0, 2, 3].map((w) => at('18:00', w)))
    expect(response.json().skipped).toEqual([{ startsAt: at('18:00', 1), endsAt: at('19:00', 1) }])
  })

  it('recusa e não grava nada se todas as semanas estão ocupadas', async () => {
    const { arena, court, owner } = await createFixture()
    await create(owner, arena.id, court.id)
    const response = await create(owner, arena.id, court.id)
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('BOOKING_CONFLICT')
    expect((await get(owner, arena.id)).json()).toHaveLength(1)
  })

  it('não duplica nem falha com pedidos simultâneos que se sobrepõem', async () => {
    const { arena, court, owner } = await createFixture()
    const starts = ['18:00', '18:10', '18:20', '18:30']
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? create(owner, arena.id, court.id, {
              startsAt: at(starts[i % 4] as string),
              endsAt: at('19:30'),
            })
          : book(owner, arena.id, court.id, at(starts[i % 4] as string, 1), at('19:30', 1)),
      ),
    )
    expect(responses.every((r) => [201, 409].includes(r.statusCode))).toBe(true)
    expect(await db.select().from(bookings)).toHaveLength(4)
  })

  it('confere funcionamento e preço, e desfaz tudo se faltar', async () => {
    const { arena, court, owner } = await createFixture()
    await db.delete(priceRules)
    expect((await create(owner, arena.id, court.id)).json().code).toBe('PRICE_NOT_SET')
    await db.delete(openingHours)
    expect((await create(owner, arena.id, court.id)).json().code).toBe('ARENA_CLOSED')
    expect((await get(owner, arena.id)).json()).toEqual([])
  })

  it('valida semanas, duração, início e cliente', async () => {
    const { arena, court, owner } = await createFixture()
    const { minWeeks, maxWeeks } = recurringLimits
    for (const weeks of [minWeeks - 1, maxWeeks + 1, 2.5]) {
      expect((await create(owner, arena.id, court.id, { weeks })).statusCode).toBe(400)
    }
    const tooLong = await create(owner, arena.id, court.id, { endsAt: at('21:01') })
    expect(tooLong.statusCode).toBe(400)
    const past = { startsAt: at('18:00', -2), endsAt: at('19:00', -2) }
    expect((await create(owner, arena.id, court.id, past)).json().code).toBe('BOOKING_IN_PAST')

    const nobody = await create(owner, arena.id, court.id, { customerEmail: 'x@exemplo.com' })
    expect(nobody.statusCode).toBe(422)
    expect(nobody.json().code).toBe('USER_NOT_FOUND')

    const longest = await create(owner, arena.id, court.id, { weeks: maxWeeks })
    expect(longest.json().bookings).toHaveLength(maxWeeks)
  })

  it('recusa em arena não aprovada', async () => {
    const { arena, court, owner } = await createFixture()
    await db.update(arenas).set({ status: 'pending' }).where(eq(arenas.id, arena.id))
    expect((await create(owner, arena.id, court.id)).json().code).toBe('ARENA_NOT_APPROVED')
  })

  it('mantém a hora local quando o horário de verão muda', async () => {
    const { arena, court, owner } = await createFixture()
    await db.update(arenas).set({ timezone: 'America/New_York' }).where(eq(arenas.id, arena.id))
    // Nova York atrasa o relógio todo mês de novembro.
    const october = `${new Date().getFullYear() + 1}-10-15`
    const response = await create(owner, arena.id, court.id, {
      startsAt: `${october}T18:00:00-04:00`,
      endsAt: `${october}T19:00:00-04:00`,
      weeks: 8,
    })
    const starts: string[] = startsOf(response.json().bookings)
    const hourIn = (timeZone: string) =>
      new Set(starts.map((s) => new Date(s).toLocaleTimeString('pt-BR', { timeZone })))
    expect(hourIn('America/New_York').size).toBe(1)
    expect(hourIn('UTC').size).toBe(2)
  })
})

describe('regras das reservas avulsas', () => {
  it('não gasta o limite de reservas ativas do cliente', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await create(owner, arena.id, court.id, { customerEmail: customer.email })
    const { maxActivePerCustomer } = bookingLimits
    const statuses: number[] = []
    for (let i = 0; i <= maxActivePerCustomer; i++) {
      const [from, to] = [at(`${10 + i}:00`), at(`${11 + i}:00`)]
      statuses.push((await book(customer, arena.id, court.id, from, to)).statusCode)
    }
    expect(statuses).toEqual([...Array(maxActivePerCustomer).fill(201), 409])
  })

  it('some dos horários livres, e volta ao cancelar a semana', async () => {
    const { arena, court, owner } = await createFixture()
    const { bookings: weeks } = (await create(owner, arena.id, court.id)).json()
    const isFree = async () => {
      const date = at('12:00', 1).slice(0, 10)
      const response = await app.inject(`/arenas/${arena.id}/free-slots?date=${date}`)
      return startsOf(response.json()[0].slots).includes(at('18:00', 1))
    }
    expect(await isFree()).toBe(false)
    await cancelWeek(owner, arena.id, weeks[1].id)
    expect(await isFree()).toBe(true)
  })

  it('não mostra à equipe o telefone de quem nunca reservou sozinho', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await db.update(users).set({ phone: '+5511987654321' }).where(eq(users.id, customer.id))
    const series = await create(owner, arena.id, court.id, { customerEmail: customer.email })
    const contact = async () =>
      (
        await app.inject({
          url: `/arenas/${arena.id}/bookings/${series.json().bookings[0].id}/contact`,
          headers: owner.headers,
        })
      ).json()
    expect(await contact()).toEqual({ name: 'cliente', phone: null })

    await book(customer, arena.id, court.id, at('10:00'), at('11:00'))
    expect(await contact()).toEqual({ name: 'cliente', phone: '+5511987654321' })
  })
})

describe('ver', () => {
  it('a equipe vê todas e o cliente só as dele', async () => {
    const { arena, otherArena, court, owner, otherOwner, customer } = await createFixture()
    const mine = await create(owner, arena.id, court.id, { customerEmail: customer.email })
    const staff = await create(owner, arena.id, court.id, {
      startsAt: at('20:00'),
      endsAt: at('21:00'),
    })
    const ids = async (person: Person) =>
      (await get(person, arena.id)).json().map((s: { id: number }) => s.id)
    expect(await ids(owner)).toEqual([mine.json().id, staff.json().id])
    expect(await ids(customer)).toEqual([mine.json().id])
    expect(await ids(otherOwner)).toEqual([])
    expect((await get(null, arena.id)).statusCode).toBe(401)

    const { skipped, ...expected } = mine.json()
    expect((await get(customer, arena.id, mine.json().id)).json()).toEqual(expected)
    expect((await get(customer, arena.id, staff.json().id)).statusCode).toBe(403)
    const elsewhere = await get(otherOwner, otherArena.id, mine.json().id)
    expect(elsewhere.statusCode).toBe(404)
    expect(elsewhere.json().code).toBe('RECURRING_BOOKING_NOT_FOUND')
  })
})

describe('cancelar', () => {
  /** Série com a semana 0 no passado, a 1 daqui a `fromNow` e a 2 uma semana depois. */
  async function seriesAround(fromNow: number) {
    const fixture = await createFixture()
    const { arena, court, owner, customer } = fixture
    const response = await create(owner, arena.id, court.id, {
      customerEmail: customer.email,
      weeks: 3,
    })
    const { id, bookings: rows } = response.json()
    for (const [week, row] of rows.entries()) {
      const start = Date.now() + fromNow + (week - 1) * WEEK
      await db
        .update(bookings)
        .set({ period: { start: new Date(start), end: new Date(start + HOUR) } })
        .where(eq(bookings.id, row.id))
    }
    return { ...fixture, id, weeks: rows.map((row: { id: number }) => row.id) as number[] }
  }
  const idsOf = (rows: { id: number }[]) => rows.map((row) => row.id)

  it('o cliente cancela uma semana e as outras continuam', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const series = await create(owner, arena.id, court.id, { customerEmail: customer.email })
    const { id, bookings: weeks } = series.json()
    expect((await cancelWeek(customer, arena.id, weeks[1].id)).statusCode).toBe(200)
    const detail = (await get(customer, arena.id, id)).json()
    expect(detail.bookings.map((b: { status: string }) => b.status)).toEqual([
      'confirmed',
      'canceled',
      'confirmed',
      'confirmed',
    ])
  })

  it('para o cliente, mantém a semana que já passou do prazo', async () => {
    const { arena, customer, id, weeks } = await seriesAround(2 * HOUR)
    const response = await cancel(customer, arena.id, id)
    expect(response.statusCode).toBe(200)
    expect(idsOf(response.json().canceled)).toEqual([weeks[2]])
    expect(idsOf(response.json().kept)).toEqual([weeks[1]])

    // Só sobrou a semana fora do prazo.
    const again = await cancel(customer, arena.id, id)
    expect(again.statusCode).toBe(422)
    expect(again.json().code).toBe('CANCELLATION_TOO_LATE')
  })

  it('a equipe cancela todas as próximas, sem mexer nas passadas, e pode repetir', async () => {
    const { arena, owner, id, weeks } = await seriesAround(2 * HOUR)
    const response = await cancel(owner, arena.id, id)
    expect(idsOf(response.json().canceled)).toEqual([weeks[1], weeks[2]])
    expect(response.json().kept).toEqual([])
    const rows = await db.select().from(bookings).orderBy(bookings.id)
    expect(rows.map((b) => b.status)).toEqual(['confirmed', 'canceled', 'canceled'])
    expect(rows.map((b) => b.canceledBy)).toEqual([null, owner.id, owner.id])

    const again = await cancel(owner, arena.id, id)
    expect(again.statusCode).toBe(200)
    expect(again.json()).toEqual({ canceled: [], kept: [] })
    expect((await get(owner, arena.id)).json()).toEqual([])
  })

  it('só o cliente e a equipe da arena cancelam', async () => {
    const { arena, otherArena, otherOwner, id } = await seriesAround(48 * HOUR)
    const stranger = await createUser('estranho')
    expect((await cancel(null, arena.id, id)).statusCode).toBe(401)
    expect((await cancel(stranger, arena.id, id)).statusCode).toBe(403)
    expect((await cancel(otherOwner, otherArena.id, id)).statusCode).toBe(404)
  })

  it('não falha com cancelamentos simultâneos da série e das semanas', async () => {
    const { arena, owner, customer, id, weeks } = await seriesAround(48 * HOUR)
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? cancel(i % 4 === 1 ? owner : customer, arena.id, id)
          : cancelWeek(owner, arena.id, weeks[1 + (i % 4) / 2] as number),
      ),
    )
    expect(responses.map((r) => r.statusCode)).toEqual(Array(20).fill(200))
  })
})
