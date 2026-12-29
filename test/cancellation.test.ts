import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { bookings } from '../src/db/schema.ts'
import { setupApp } from './helpers.ts'

const { app, db, createFixture, createUser } = await setupApp()

const MINUTE = 60_000
const HOUR = 60 * MINUTE

type Person = { id: number; headers: { authorization: string } }

const policyUrl = (arenaId: number) => `/arenas/${arenaId}/cancellation-policy`
const setNotice = (person: Person | null, arenaId: number, noticeHours: unknown) =>
  app.inject({
    method: 'PUT',
    url: policyUrl(arenaId),
    headers: person?.headers,
    payload: { noticeHours },
  })

const cancel = (person: Person, arenaId: number, bookingId: number) =>
  app.inject({
    method: 'POST',
    url: `/arenas/${arenaId}/bookings/${bookingId}/cancel`,
    headers: person.headers,
  })

/** Grava direto no banco, porque a API não cria reserva que já começou. */
async function bookingIn(person: Person, arenaId: number, courtId: number, fromNow: number) {
  const start = Date.now() + fromNow
  const [booking] = await db
    .insert(bookings)
    .values({
      arenaId,
      courtId,
      kind: 'rental',
      status: 'confirmed',
      period: { start: new Date(start), end: new Date(start + HOUR) },
      bookedBy: person.id,
    })
    .returning()
  if (!booking) throw new Error('Falha ao criar os dados de teste')
  return booking.id
}

const findBooking = async (id: number) =>
  (await db.select().from(bookings).where(eq(bookings.id, id)))[0]

describe('definir o prazo', () => {
  it('começa em 24 horas e muda só na própria arena', async () => {
    const { arena, otherArena, owner } = await createFixture()
    expect((await app.inject(policyUrl(arena.id))).json()).toEqual({ noticeHours: 24 })

    const response = await setNotice(owner, arena.id, 6)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ noticeHours: 6 })
    expect((await app.inject(policyUrl(arena.id))).json()).toEqual({ noticeHours: 6 })
    expect((await app.inject(policyUrl(otherArena.id))).json()).toEqual({ noticeHours: 24 })
  })

  it('aceita de 0 a 720 horas inteiras', async () => {
    const { arena, owner } = await createFixture()
    for (const hours of [0, 720]) {
      expect((await setNotice(owner, arena.id, hours)).statusCode).toBe(200)
    }
    for (const hours of [-1, 721, 1.5, '24', null]) {
      const response = await setNotice(owner, arena.id, hours)
      expect(response.statusCode).toBe(400)
      expect(response.json().code).toBe('VALIDATION_ERROR')
    }
  })

  it('só dono e gerente da própria arena mudam', async () => {
    const { arena, otherOwner, customer } = await createFixture()
    const manager = await createUser('gerente', { arenaId: arena.id, role: 'manager' })
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })

    expect((await setNotice(null, arena.id, 6)).statusCode).toBe(401)
    for (const person of [reception, otherOwner, customer]) {
      expect((await setNotice(person, arena.id, 6)).statusCode).toBe(403)
    }
    expect((await setNotice(manager, arena.id, 6)).statusCode).toBe(200)
  })

  it('responde 404 para arena inexistente', async () => {
    const { owner } = await createFixture()
    for (const response of [await app.inject(policyUrl(999)), await setNotice(owner, 999, 6)]) {
      expect(response.statusCode).toBe(404)
      expect(response.json().code).toBe('ARENA_NOT_FOUND')
    }
  })
})

describe('cancelar dentro do prazo', () => {
  it('usa o prazo de cada arena', async () => {
    const { arena, otherArena, court, otherCourt, owner, customer } = await createFixture()
    await setNotice(owner, arena.id, 6)

    const inTime = await bookingIn(customer, arena.id, court.id, 6 * HOUR + MINUTE)
    expect((await cancel(customer, arena.id, inTime)).statusCode).toBe(200)

    const late = await bookingIn(customer, arena.id, court.id, 6 * HOUR - MINUTE)
    const response = await cancel(customer, arena.id, late)
    expect(response.statusCode).toBe(422)
    expect(response.json()).toEqual({
      code: 'CANCELLATION_TOO_LATE',
      message: 'O prazo para cancelar era até 6 horas antes do início. Fale com a arena.',
    })
    expect(await findBooking(late)).toMatchObject({ status: 'confirmed', canceledAt: null })

    const other = await bookingIn(customer, otherArena.id, otherCourt.id, 6 * HOUR + MINUTE)
    expect((await cancel(customer, otherArena.id, other)).statusCode).toBe(422)
  })

  it('com prazo 0, o cliente cancela até o início', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await setNotice(owner, arena.id, 0)
    const next = await bookingIn(customer, arena.id, court.id, MINUTE)
    expect((await cancel(customer, arena.id, next)).statusCode).toBe(200)

    const started = await bookingIn(customer, arena.id, court.id, -MINUTE)
    expect((await cancel(customer, arena.id, started)).json().code).toBe('CANCELLATION_TOO_LATE')
  })

  it('a equipe cancela a qualquer momento, mesmo a própria reserva', async () => {
    const { arena, court, customer } = await createFixture()
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
    for (const person of [customer, reception]) {
      const id = await bookingIn(person, arena.id, court.id, -MINUTE)
      expect((await cancel(reception, arena.id, id)).statusCode).toBe(200)
    }
  })
})

describe('registrar quem cancelou', () => {
  it('guarda a pessoa e a hora, e repetir não muda', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const id = await bookingIn(customer, arena.id, court.id, HOUR)
    await cancel(owner, arena.id, id)
    const first = await findBooking(id)
    expect(first).toMatchObject({ canceledBy: owner.id, canceledAt: expect.any(Date) })

    // O cliente está fora do prazo, mas a reserva já está cancelada.
    expect((await cancel(customer, arena.id, id)).statusCode).toBe(200)
    expect(await findBooking(id)).toEqual(first)
  })

  it('guarda uma pessoa só quando os cancelamentos são simultâneos', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const id = await bookingIn(customer, arena.id, court.id, 48 * HOUR)
    const people = Array.from({ length: 20 }, (_, i) => (i % 2 ? owner : customer))
    const seen = await Promise.all(
      people.map(async (person) => {
        const response = await cancel(person, arena.id, id)
        expect(response.statusCode).toBe(200)
        return (await findBooking(id))?.canceledBy
      }),
    )
    expect(new Set(seen).size).toBe(1)
  })
})

describe('lista de cancelamentos', () => {
  const list = (person: Person | null, arenaId: number, query = '') =>
    app.inject({ url: `/arenas/${arenaId}/cancellations${query}`, headers: person?.headers })

  it('mostra à equipe quem cancelou e quando, do mais novo para o mais antigo', async () => {
    const { arena, otherArena, court, otherCourt, customer, owner, otherOwner } =
      await createFixture()
    const first = await bookingIn(customer, arena.id, court.id, 48 * HOUR)
    const second = await bookingIn(customer, arena.id, court.id, 72 * HOUR)
    await bookingIn(customer, arena.id, court.id, 96 * HOUR)
    const elsewhere = await bookingIn(customer, otherArena.id, otherCourt.id, 48 * HOUR)
    await cancel(owner, arena.id, second)
    await cancel(customer, arena.id, first)
    await cancel(otherOwner, otherArena.id, elsewhere)

    const response = await list(owner, arena.id)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject([
      {
        id: first,
        status: 'canceled',
        courtName: 'Areia 1',
        customerName: 'cliente',
        canceledAt: (await findBooking(first))?.canceledAt?.toISOString(),
        canceledBy: { name: 'cliente', isCustomer: true },
      },
      { id: second, customerName: 'cliente', canceledBy: { name: 'dona', isCustomer: false } },
    ])
    expect((await list(owner, arena.id, '?page=2')).json()).toEqual([])
  })

  it('os cancelamentos antigos, sem data, ficam por último', async () => {
    const { arena, court, customer, owner } = await createFixture()
    const recent = await bookingIn(customer, arena.id, court.id, 48 * HOUR)
    const old = await bookingIn(customer, arena.id, court.id, 72 * HOUR)
    await db.update(bookings).set({ status: 'canceled' }).where(eq(bookings.id, old))
    await cancel(customer, arena.id, recent)
    expect((await list(owner, arena.id)).json()).toMatchObject([
      { id: recent },
      { id: old, canceledAt: null, canceledBy: null },
    ])
  })

  it('só a equipe da arena vê', async () => {
    const { arena, customer, otherOwner } = await createFixture()
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
    expect((await list(null, arena.id)).statusCode).toBe(401)
    expect((await list(customer, arena.id)).statusCode).toBe(403)
    expect((await list(otherOwner, arena.id)).statusCode).toBe(403)
    expect((await list(reception, arena.id)).statusCode).toBe(200)
  })
})
