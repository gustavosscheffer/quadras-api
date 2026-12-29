import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { arenas, bookings, courts, openingHours, priceRules } from '../src/db/schema.ts'
import { nextWeek, PRICE_PER_HOUR, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, setPrice } = await setupApp()

type Person = { headers: { authorization: string } }
type Slot = { startsAt: string; endsAt: string; priceCents: number }

const DAY = 24 * 60 * 60 * 1000
const weekday = new Date(`${nextWeek}T12:00:00Z`).getUTCDay()
/** Data (AAAA-MM-DD) em São Paulo daqui a tantos dias. */
const dateIn = (days: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(
    Date.now() + days * DAY,
  )
const at = (time: string, date = nextWeek) => new Date(`${date}T${time}:00-03:00`)

const search = (arenaId: number, query: Record<string, string>, person?: Person) =>
  app.inject({ url: `/arenas/${arenaId}/free-slots`, query, headers: person?.headers })

/** Horários livres da primeira quadra da resposta. */
async function slotsOf(arenaId: number, query: Record<string, string>, person?: Person) {
  const response = await search(arenaId, query, person)
  expect(response.statusCode).toBe(200)
  return response.json()[0].slots as Slot[]
}
/** Só a hora de início, no fuso de São Paulo. */
const startTimes = (slots: Slot[]) =>
  slots.map((s) =>
    new Date(Date.parse(s.startsAt) - 3 * 60 * 60 * 1000).toISOString().slice(11, 16),
  )

/** Troca o horário e o preço da fixture por faixas só no dia do teste. */
async function setDay(
  arenaId: number,
  courtId: number,
  hours: [string, string][],
  prices: [string, string, number][],
) {
  await db.delete(openingHours).where(eq(openingHours.arenaId, arenaId))
  await db.delete(priceRules).where(eq(priceRules.courtId, courtId))
  await db
    .insert(openingHours)
    .values(hours.map(([opensAt, closesAt]) => ({ arenaId, weekday, opensAt, closesAt })))
  await db.insert(priceRules).values(
    prices.map(([startsAt, endsAt, pricePerHourCents]) => ({
      courtId,
      weekday,
      startsAt,
      endsAt,
      pricePerHourCents,
    })),
  )
}

it('lista por quadra os horários abertos, com o preço de cada um', async () => {
  const { arena, court } = await createFixture()
  await setDay(
    arena.id,
    court.id,
    [
      ['08:00', '10:00'],
      ['16:00', '18:00'],
    ],
    [
      ['08:00', '17:00', 8000],
      ['17:00', '18:00', 12000],
    ],
  )
  const response = await search(arena.id, { date: nextWeek })
  expect(response.statusCode).toBe(200)
  const slot = (start: string, end: string, priceCents: number) => ({
    startsAt: at(start).toISOString(),
    endsAt: at(end).toISOString(),
    priceCents,
  })
  expect(response.json()).toEqual([
    {
      courtId: court.id,
      courtName: 'Areia 1',
      slots: [
        slot('08:00', '09:00', 8000),
        slot('08:30', '09:30', 8000),
        slot('09:00', '10:00', 8000),
        slot('16:00', '17:00', 8000),
        slot('16:30', '17:30', 10000),
        slot('17:00', '18:00', 12000),
      ],
    },
  ])
})

it('usa a duração pedida e omite horário sem preço', async () => {
  const { arena, court } = await createFixture()
  await setDay(arena.id, court.id, [['08:00', '12:00']], [['08:00', '10:00', 8000]])
  const times = async (minutes: string) =>
    startTimes(await slotsOf(arena.id, { date: nextWeek, minutes }))
  expect(await times('30')).toEqual(['08:00', '08:30', '09:00', '09:30'])
  expect(await times('90')).toEqual(['08:00', '08:30'])
  expect(await times('180')).toEqual([])
})

it('tira o que está ocupado, de qualquer tipo, e devolve o que foi cancelado', async () => {
  const { arena, court } = await createFixture()
  await setDay(arena.id, court.id, [['08:00', '14:00']], [['08:00', '14:00', 8000]])
  const booking = { arenaId: arena.id, courtId: court.id }
  await db.insert(bookings).values([
    {
      ...booking,
      kind: 'rental',
      status: 'confirmed',
      period: { start: at('09:00'), end: at('10:00') },
    },
    {
      ...booking,
      kind: 'block',
      status: 'pending',
      period: { start: at('11:15'), end: at('12:00') },
    },
    {
      ...booking,
      kind: 'rental',
      status: 'canceled',
      period: { start: at('12:00'), end: at('13:00') },
    },
    {
      ...booking,
      kind: 'rental',
      status: 'expired',
      period: { start: at('13:00'), end: at('14:00') },
    },
  ])
  expect(startTimes(await slotsOf(arena.id, { date: nextWeek }))).toEqual([
    '08:00',
    '10:00',
    '12:00',
    '12:30',
    '13:00',
  ])
})

it('todo horário listado pode ser reservado, pelo mesmo preço, e depois some', async () => {
  const { arena, court, owner } = await createFixture()
  await setDay(
    arena.id,
    court.id,
    [['20:00', '24:00']],
    [
      ['20:00', '22:15', 9999],
      ['22:15', '24:00', 7000],
    ],
  )
  // A cada volta reserva o primeiro horário livre, até acabar.
  const booked: string[] = []
  for (;;) {
    const [first] = await slotsOf(arena.id, { date: nextWeek, minutes: '50' })
    if (!first) break
    const response = await app.inject({
      method: 'POST',
      url: `/arenas/${arena.id}/bookings`,
      headers: owner.headers,
      payload: { courtId: court.id, startsAt: first.startsAt, endsAt: first.endsAt },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject(first)
    booked.push(...startTimes([first]))
  }
  expect(booked).toEqual(['20:00', '21:00', '22:00', '23:00'])
})

it('inclui horário que começa no dia e termina depois da meia-noite', async () => {
  const { arena } = await createFixture()
  const slots = await slotsOf(arena.id, { date: nextWeek })
  expect(slots).toHaveLength(48)
  expect(startTimes(slots).at(-1)).toBe('23:30')
  expect(slots.at(-1)?.priceCents).toBe(PRICE_PER_HOUR)
})

it('usa o dia do fuso da arena, também quando o horário de verão muda', async () => {
  const { arena, owner } = await createFixture()
  await db.update(arenas).set({ timezone: 'America/New_York' }).where(eq(arenas.id, arena.id))
  // Dias em que o relógio de Nova York adianta e atrasa. A equipe vê além de 30 dias.
  const spring = await slotsOf(arena.id, { date: '2035-03-11', minutes: '30' }, owner)
  expect(spring).toHaveLength(46)
  expect(spring[0]?.startsAt).toBe('2035-03-11T05:00:00.000Z')
  const autumn = await slotsOf(arena.id, { date: '2035-11-04', minutes: '30' }, owner)
  expect(new Set(autumn.map((s) => s.startsAt)).size).toBe(50)
})

it('não mostra horário que já passou', async () => {
  const { arena } = await createFixture()
  expect(await slotsOf(arena.id, { date: dateIn(-1) })).toEqual([])
  const before = Date.now()
  const today = await slotsOf(arena.id, { date: dateIn(0) })
  expect(today.every((s) => Date.parse(s.startsAt) >= before)).toBe(true)
})

it('além de 30 dias, só a equipe da própria arena vê', async () => {
  const { arena, owner, otherOwner, customer } = await createFixture()
  const latest = Date.now() + 30 * DAY
  const lastDay = await slotsOf(arena.id, { date: dateIn(30) })
  expect(lastDay.every((s) => Date.parse(s.startsAt) <= latest + 60_000)).toBe(true)

  const date = dateIn(32)
  for (const person of [undefined, customer, otherOwner]) {
    expect(await slotsOf(arena.id, { date }, person)).toEqual([])
  }
  const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
  expect(await slotsOf(arena.id, { date }, owner)).toHaveLength(48)
  expect(await slotsOf(arena.id, { date }, reception)).toHaveLength(48)

  const invalid = { headers: { authorization: 'Bearer invalido' } }
  expect((await search(arena.id, { date }, invalid)).statusCode).toBe(401)
})

it('mostra só as quadras ativas da arena e filtra por quadra', async () => {
  const { arena, court, otherCourt } = await createFixture()
  const [second, inactive] = await db
    .insert(courts)
    .values([
      { arenaId: arena.id, name: 'Areia 2' },
      { arenaId: arena.id, name: 'Areia 3', active: false },
    ])
    .returning()
  if (!second || !inactive) throw new Error('Falha ao criar os dados de teste')
  await setPrice(inactive.id)

  type Court = { courtId: number; slots: Slot[] }
  const all: Court[] = (await search(arena.id, { date: nextWeek })).json()
  // Quadra sem preço aparece, mas sem horário.
  expect(all.map((c) => [c.courtId, c.slots.length])).toEqual([
    [court.id, 48],
    [second.id, 0],
  ])
  const one: Court[] = (
    await search(arena.id, { date: nextWeek, courtId: String(court.id) })
  ).json()
  expect(one.map((c) => c.courtId)).toEqual([court.id])

  for (const { id } of [otherCourt, inactive]) {
    const response = await search(arena.id, { date: nextWeek, courtId: String(id) })
    expect(response.statusCode).toBe(404)
    expect(response.json().code).toBe('COURT_NOT_FOUND')
  }
})

it('responde vazio para arena sem quadra e 404 para arena inexistente', async () => {
  const [empty] = await db
    .insert(arenas)
    .values({ name: 'Vazia', slug: 'vazia', status: 'approved' })
    .returning()
  expect((await search(empty?.id ?? 0, { date: nextWeek })).json()).toEqual([])
  const response = await search(999, { date: nextWeek })
  expect(response.statusCode).toBe(404)
  expect(response.json().code).toBe('ARENA_NOT_FOUND')
})

it('rejeita data e duração inválidas', async () => {
  const { arena } = await createFixture()
  const invalid: Record<string, string>[] = [
    {},
    { date: '05/01/2027' },
    { date: '2027-02-30' },
    { date: '0000-01-01' },
    { date: nextWeek, minutes: '29' },
    { date: nextWeek, minutes: '181' },
    { date: nextWeek, minutes: '45.5' },
  ]
  for (const query of invalid) {
    const response = await search(arena.id, query)
    expect(response.statusCode).toBe(400)
    expect(response.json().code).toBe('VALIDATION_ERROR')
  }
})
