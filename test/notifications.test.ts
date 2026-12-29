import { asc, eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.ts'
import { bookings, notifications, users } from '../src/db/schema.ts'
import type { Email } from '../src/email.ts'
import { bookingLimits } from '../src/modules/bookings/limits.ts'
import { sendNotifications } from '../src/modules/notifications/send.ts'
import { nextWeek, setupApp } from './helpers.ts'

const { app, db, outbox, createFixture, createUser } = await setupApp()

const MINUTE = 60_000
const HOUR = 60 * MINUTE
type Person = { id: number; email: string; headers: { authorization: string } }

const at = (time: string) => `${nextWeek}T${time}:00-03:00`
/** `nextWeek` como sai nos textos. */
const day = nextWeek.split('-').reverse().join('/')

const post = (person: Person, url: string, payload?: object) =>
  app.inject({ method: 'POST', url, headers: person.headers, payload })
const book = (person: Person, arenaId: number, courtId: number, from = '18:00', to = '19:00') =>
  post(person, `/arenas/${arenaId}/bookings`, { courtId, startsAt: at(from), endsAt: at(to) })
const cancel = (person: Person, arenaId: number, id: number) =>
  post(person, `/arenas/${arenaId}/bookings/${id}/cancel`)
const createSeries = (person: Person, arenaId: number, courtId: number, customerEmail?: string) =>
  post(person, `/arenas/${arenaId}/recurring-bookings`, {
    courtId,
    startsAt: at('18:00'),
    endsAt: at('19:00'),
    weeks: 4,
    customerEmail,
  })
const list = async (person: Person, query = '') =>
  (await app.inject({ url: `/notifications${query}`, headers: person.headers })).json()
const setReminders = (person: Person, bookingReminders: boolean) =>
  app.inject({
    method: 'PUT',
    url: '/notifications/settings',
    headers: person.headers,
    payload: { bookingReminders },
  })

const sendEmail = async (email: Email) => {
  outbox.push(email)
}
const send = () => sendNotifications(db, sendEmail)
const failing = async () => {
  throw new Error('SMTP fora do ar')
}
const allNotices = () => db.select().from(notifications).orderBy(asc(notifications.id))
const kinds = async () => (await allNotices()).map((n) => [n.userId, n.kind])
const makeDue = () => db.update(notifications).set({ emailDueAt: sql`now()` })

/** Grava direto no banco, para poder escolher a hora do jogo e a da reserva. */
async function bookingIn(person: Person, arenaId: number, courtId: number, fromNow: number) {
  const start = Date.now() + fromNow
  const [booking] = await db
    .insert(bookings)
    .values({
      arenaId,
      courtId,
      kind: 'rental',
      status: 'confirmed',
      period: { start: new Date(start), end: new Date(start + 30 * MINUTE) },
      bookedBy: person.id,
      createdAt: new Date(Date.now() - 24 * HOUR),
    })
    .returning()
  if (!booking) throw new Error('Falha ao criar os dados de teste')
  return booking.id
}

describe('avisos de reserva', () => {
  it('avisa o cliente que reservou, com o horário da arena e o valor', async () => {
    const { arena, court, customer } = await createFixture()
    const booking = (await book(customer, arena.id, court.id)).json()
    const { unreadCount, notifications: notices } = await list(customer)
    expect(unreadCount).toBe(1)
    expect(notices).toEqual([
      {
        id: expect.any(Number),
        kind: 'booking_created',
        title: 'Reserva confirmada: Arena A',
        body: expect.stringMatching(
          new RegExp(`^Areia 1, \\S+, ${day}, das 18:00 às 19:00\\.\nValor: R\\$\\s100,00\\.$`),
        ),
        arenaId: arena.id,
        bookingId: booking.id,
        recurringBookingId: null,
        createdAt: expect.any(String),
        readAt: null,
      },
    ])
  })

  it('não avisa quando a reserva falha, nem a equipe do que ela mesma reservou', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await book(owner, arena.id, court.id)
    expect((await book(customer, arena.id, court.id)).statusCode).toBe(409)
    expect(await allNotices()).toEqual([])
  })

  it('o cancelamento do cliente avisa toda a equipe daquela arena, uma vez só', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const reception = await createUser('recepcao', { arenaId: arena.id, role: 'reception' })
    const { id } = (await book(customer, arena.id, court.id)).json()
    await Promise.all(Array.from({ length: 10 }, () => cancel(customer, arena.id, id)))
    const canceled = (await allNotices()).filter((n) => n.kind === 'booking_canceled')
    expect(canceled.map((n) => n.userId).toSorted()).toEqual([owner.id, reception.id].toSorted())
    expect(canceled[0]?.body).toMatch(/^cliente cancelou a reserva\.\nAreia 1, /)
  })

  it('o cancelamento da equipe avisa só o cliente', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const { id } = (await book(customer, arena.id, court.id)).json()
    await cancel(owner, arena.id, id)
    expect(await kinds()).toEqual([
      [customer.id, 'booking_created'],
      [customer.id, 'booking_canceled'],
    ])
  })

  it('a equipe não é avisada quando cancela a própria reserva', async () => {
    const { arena, court, owner } = await createFixture()
    const { id } = (await book(owner, arena.id, court.id)).json()
    await cancel(owner, arena.id, id)
    expect(await allNotices()).toEqual([])
  })

  it('limita as reservas por dia, contando só as que deram certo', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await book(owner, arena.id, court.id, '10:00', '11:00')
    for (let i = 0; i < bookingLimits.maxPerDay; i++) {
      expect((await book(customer, arena.id, court.id, '10:00', '11:00')).statusCode).toBe(409)
      const booking = await book(customer, arena.id, court.id)
      expect(booking.statusCode).toBe(201)
      await cancel(customer, arena.id, booking.json().id)
    }
    const extra = await book(customer, arena.id, court.id)
    expect(extra.statusCode).toBe(429)
    expect(extra.json().code).toBe('DAILY_BOOKING_LIMIT_REACHED')
    expect((await book(owner, arena.id, court.id)).statusCode).toBe(201)
  })
})

describe('avisos de reserva fixa', () => {
  it('manda um aviso pela série, com as datas e as semanas puladas', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await book(owner, arena.id, court.id)
    const series = (await createSeries(owner, arena.id, court.id, customer.email)).json()
    const notices = await allNotices()
    expect(notices).toMatchObject([
      { userId: customer.id, kind: 'recurring_booking_created', recurringBookingId: series.id },
    ])
    expect(notices[0]?.body).toContain('Datas (3): ')
    expect(notices[0]?.body).toMatch(/Valor total: R\$\s300,00\./)
    expect(notices[0]?.body).toContain(`já estava ocupado: ${day}.`)
  })

  it('não avisa a equipe da série que ela fez para si', async () => {
    const { arena, court, owner } = await createFixture()
    await createSeries(owner, arena.id, court.id)
    expect(await allNotices()).toEqual([])
  })

  it('cancelar a série também manda um aviso só, e repetir não manda outro', async () => {
    const { arena, court, owner, customer } = await createFixture()
    for (const [actor, recipient] of [
      [owner, customer],
      [customer, owner],
    ] as const) {
      const { id } = (await createSeries(owner, arena.id, court.id, customer.email)).json()
      await db.delete(notifications)
      const url = `/arenas/${arena.id}/recurring-bookings/${id}/cancel`
      for (const _ of [1, 2]) expect((await post(actor, url)).statusCode).toBe(200)
      const notices = await allNotices()
      expect(notices).toMatchObject([
        { userId: recipient.id, kind: 'recurring_booking_canceled', recurringBookingId: id },
      ])
      expect(notices[0]?.body).toContain('Datas canceladas (4): ')
    }
  })
})

describe('avisos de arena', () => {
  it('avisa os administradores da arena nova e da corrigida, e os donos do resultado', async () => {
    await createFixture()
    const admin = await createUser('admin')
    await db.update(users).set({ platformAdmin: true }).where(eq(users.id, admin.id))
    const founder = await createUser('fundadora')
    const { id } = (
      await post(founder, '/arenas', {
        name: 'Praia Norte',
        slug: 'praia-norte',
        address: 'Rua da Praia, 10',
        city: 'Santos',
        state: 'SP',
        phone: '(13) 3456-7890',
        document: '11.222.333/0001-81',
      })
    ).json()
    await post(admin, `/admin/arenas/${id}/reject`, { reason: 'Endereço incompleto' })
    const fix = () =>
      app.inject({
        method: 'PATCH',
        url: `/arenas/${id}/registration`,
        headers: founder.headers,
        payload: { address: 'Rua da Praia, 10, Centro' },
      })
    await fix()
    await fix() // já está na fila: não avisa de novo
    for (const _ of [1, 2]) await post(admin, `/admin/arenas/${id}/approve`)

    expect(await kinds()).toEqual([
      [admin.id, 'arena_submitted'],
      [founder.id, 'arena_rejected'],
      [admin.id, 'arena_submitted'],
      [founder.id, 'arena_approved'],
    ])
    const [submitted, rejected] = await allNotices()
    expect(submitted?.body).toContain('Praia Norte (Santos, SP)')
    expect(submitted?.body).not.toContain('11222333000181')
    expect(rejected?.body).toContain('Endereço incompleto')
  })
})

describe('lista de avisos', () => {
  it('exige login e mostra só os próprios', async () => {
    const { arena, court, owner, customer } = await createFixture()
    await book(customer, arena.id, court.id)
    expect((await app.inject('/notifications')).statusCode).toBe(401)
    expect(await list(owner)).toEqual({ unreadCount: 0, notifications: [] })
    const [notice] = await allNotices()
    const response = await post(owner, `/notifications/${notice?.id}/read`)
    expect(response.statusCode).toBe(404)
    expect(response.json().code).toBe('NOTIFICATION_NOT_FOUND')
  })

  it('marca um e depois todos como lidos', async () => {
    const { arena, court, customer } = await createFixture()
    for (const hour of [10, 11, 12]) {
      await book(customer, arena.id, court.id, `${hour}:00`, `${hour + 1}:00`)
    }
    const ids = async (query = '') =>
      (await list(customer, query)).notifications.map((n: { id: number }) => n.id)
    const [newest, middle, oldest] = await ids()
    expect(newest).toBeGreaterThan(middle)

    const first = (await post(customer, `/notifications/${middle}/read`)).json()
    expect(first.readAt).not.toBeNull()
    expect((await post(customer, `/notifications/${middle}/read`)).json()).toEqual(first)
    expect(await ids('?unread=true')).toEqual([newest, oldest])
    expect((await list(customer)).unreadCount).toBe(2)
    expect(await ids('?page=2')).toEqual([])

    expect((await post(customer, '/notifications/read-all')).statusCode).toBe(204)
    expect(await list(customer, '?unread=true')).toEqual({ unreadCount: 0, notifications: [] })
    expect(await ids()).toHaveLength(3)
  })
})

describe('envio', () => {
  it('envia cada aviso uma vez, mesmo com vários envios ao mesmo tempo', async () => {
    const { arena, court, customer } = await createFixture()
    for (const hour of [10, 11, 12]) {
      await book(customer, arena.id, court.id, `${hour}:00`, `${hour + 1}:00`)
    }
    expect(outbox).toEqual([]) // a rota não envia
    await Promise.all(Array.from({ length: 8 }, send))
    expect(outbox).toHaveLength(3)
    expect(outbox[0]).toMatchObject({ to: customer.email, subject: 'Reserva confirmada: Arena A' })
    expect(await send()).toEqual({ sent: 0, failed: 0 })
  })

  it('depois de uma falha espera, tenta de novo e continua com os outros', async () => {
    const { arena, court, customer } = await createFixture()
    await book(customer, arena.id, court.id, '10:00', '11:00')
    await book(customer, arena.id, court.id, '11:00', '12:00')
    let calls = 0
    const failFirst = async (email: Email) => {
      if (++calls === 1) return failing()
      return sendEmail(email)
    }
    expect(await sendNotifications(db, failFirst)).toEqual({ sent: 1, failed: 1 })
    const [failed] = await allNotices()
    expect(failed).toMatchObject({ emailAttempts: 1, emailedAt: null })
    expect(failed?.emailError).toContain('SMTP fora do ar')
    expect(failed?.emailDueAt?.getTime()).toBeGreaterThan(Date.now() + MINUTE)

    expect(await send()).toEqual({ sent: 0, failed: 0 }) // ainda não é hora
    await db.update(notifications).set({ emailDueAt: sql`now()` }).where(sql`emailed_at IS NULL`)
    expect(await send()).toEqual({ sent: 1, failed: 0 })
    expect((await allNotices())[0]).toMatchObject({ emailDueAt: null, emailError: null })
  })

  it('desiste do e-mail depois de 6 tentativas, mas o aviso fica na lista', async () => {
    const { arena, court, customer } = await createFixture()
    await book(customer, arena.id, court.id)
    for (let i = 0; i < 6; i++) {
      if (i > 0) await makeDue()
      expect(await sendNotifications(db, failing)).toEqual({ sent: 0, failed: 1 })
    }
    expect((await allNotices())[0]).toMatchObject({ emailDueAt: null, emailedAt: null })
    expect((await list(customer)).unreadCount).toBe(1)
  })

  it('por URL, só com o segredo, e sem segredo configurado a rota não existe', async () => {
    const { arena, court, customer } = await createFixture()
    await book(customer, arena.id, court.id)
    const url = '/notifications/send'
    expect((await app.inject(url)).statusCode).toBe(404)

    const cronSecret = 'um-segredo-bem-comprido'
    const withCron = await buildApp({ db, sendEmail, logLevel: 'silent', cronSecret })
    for (const authorization of ['', 'Bearer outro', customer.headers.authorization]) {
      expect((await withCron.inject({ url, headers: { authorization } })).statusCode).toBe(401)
    }
    expect(outbox).toEqual([])
    const headers = { authorization: `Bearer ${cronSecret}` }
    expect((await withCron.inject({ url, headers })).json()).toEqual({ sent: 1, failed: 0 })
    await withCron.close()
  })
})

describe('lembrete', () => {
  it('sai uma vez para jogos nas próximas 3 horas', async () => {
    const { arena, court, customer } = await createFixture()
    const soon = await bookingIn(customer, arena.id, court.id, 3 * HOUR - MINUTE)
    await bookingIn(customer, arena.id, court.id, 4 * HOUR)
    await bookingIn(customer, arena.id, court.id, -10 * MINUTE)
    await Promise.all(Array.from({ length: 8 }, send))
    await send()
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.subject).toMatch(/^Seu jogo começa às \d\d:\d\d: Arena A$/)
    expect((await list(customer)).notifications).toMatchObject([
      { kind: 'booking_reminder', bookingId: soon },
    ])
  })

  it('não sai para cancelada, para a equipe nem para quem reservou em cima da hora', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const canceled = await bookingIn(customer, arena.id, court.id, HOUR)
    await db.update(bookings).set({ status: 'canceled' }).where(eq(bookings.id, canceled))
    await bookingIn(owner, arena.id, court.id, HOUR)
    const lastMinute = await bookingIn(customer, arena.id, court.id, 2 * HOUR)
    await db.update(bookings).set({ createdAt: new Date() }).where(eq(bookings.id, lastMinute))
    await send()
    expect(await allNotices()).toEqual([])
  })

  it('o cliente desliga e liga, e os outros avisos continuam', async () => {
    const { arena, court, customer } = await createFixture()
    const settings = async () =>
      (await app.inject({ url: '/notifications/settings', headers: customer.headers })).json()
    expect(await settings()).toEqual({ bookingReminders: true })
    expect((await setReminders(customer, false)).statusCode).toBe(200)
    expect(await settings()).toEqual({ bookingReminders: false })

    await bookingIn(customer, arena.id, court.id, HOUR)
    await book(customer, arena.id, court.id)
    await send()
    expect(await kinds()).toEqual([[customer.id, 'booking_created']])

    await setReminders(customer, true)
    await send()
    expect((await kinds()).at(-1)).toEqual([customer.id, 'booking_reminder'])
  })

  it('atrasado por falha, não sai se a reserva foi cancelada nesse meio-tempo', async () => {
    const { arena, court, owner, customer } = await createFixture()
    const id = await bookingIn(customer, arena.id, court.id, 2 * HOUR)
    await sendNotifications(db, failing)
    await cancel(owner, arena.id, id)
    await makeDue()
    await send()
    expect(outbox.map((email) => email.subject)).toEqual(['Reserva cancelada: Arena A'])
  })
})
