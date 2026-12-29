import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { arenas, openingHours, users } from '../src/db/schema.ts'
import { nextWeek, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, setPrice } = await setupApp()

type Person = { id: number; email: string; headers: { authorization: string } }

const request = (
  person: Person | null,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: object,
) => app.inject({ method, url, headers: person?.headers, payload })

const create = (person: Person | null, payload: object = { name: 'Praia Norte', slug: 'norte' }) =>
  request(person, 'POST', '/arenas', payload)
const approve = (person: Person | null, arenaId: number) =>
  request(person, 'POST', `/admin/arenas/${arenaId}/approve`)
const reject = (person: Person | null, arenaId: number, reason = 'Endereço não confere') =>
  request(person, 'POST', `/admin/arenas/${arenaId}/reject`, { reason })

async function createAdmin(name = 'admin') {
  const user = await createUser(name)
  await db.update(users).set({ platformAdmin: true }).where(eq(users.id, user.id))
  return user
}

/** Arena pendente, já com quadra, horário e preço: só falta a aprovação para receber reservas. */
async function createPending() {
  const { sport, customer, otherOwner } = await createFixture()
  const owner = await createUser('nova-dona')
  const arenaId: number = (await create(owner)).json().id
  const court = await request(owner, 'POST', `/arenas/${arenaId}/courts`, {
    name: 'Areia 1',
    sportIds: [sport.id],
  })
  expect(court.statusCode).toBe(201)
  const courtId: number = court.json().id
  await setPrice(courtId)
  await db.insert(openingHours).values(
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      arenaId,
      weekday,
      opensAt: '00:00',
      closesAt: '24:00',
    })),
  )
  const book = (person: Person) =>
    request(person, 'POST', `/arenas/${arenaId}/bookings`, {
      courtId,
      startsAt: `${nextWeek}T18:00:00Z`,
      endsAt: `${nextWeek}T19:00:00Z`,
    })
  const publicUrls = [
    'courts',
    'opening-hours',
    'cancellation-policy',
    `courts/${courtId}/prices`,
    `free-slots?date=${nextWeek}`,
    `bookings?from=${nextWeek}T00:00:00Z&to=${nextWeek}T23:00:00Z`,
  ].map((path) => `/arenas/${arenaId}/${path}`)
  return { arenaId, owner, customer, otherOwner, book, publicUrls }
}

describe('criar arena', () => {
  it('nasce pendente, com quem criou como dono', async () => {
    const ana = await createUser('ana')
    const response = await create(ana, { name: ' Praia Norte ', slug: 'Praia-Norte' })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({
      id: expect.any(Number),
      name: 'Praia Norte',
      slug: 'praia-norte',
      timezone: 'America/Sao_Paulo',
      status: 'pending',
    })
    expect((await request(ana, 'GET', '/auth/me')).json().arenas).toEqual([
      {
        id: response.json().id,
        name: 'Praia Norte',
        role: 'owner',
        status: 'pending',
        rejectionReason: null,
      },
    ])
  })

  it('exige login e e-mail confirmado', async () => {
    const ana = await createUser('ana')
    await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, ana.id))
    expect((await create(null)).statusCode).toBe(401)
    const response = await create(ana)
    expect(response.statusCode).toBe(403)
    expect(response.json().code).toBe('EMAIL_NOT_VERIFIED')
  })

  it('não deixa quem cria escolher a situação', async () => {
    const ana = await createUser('ana')
    const response = await create(ana, { name: 'X', slug: 'praia', status: 'approved' })
    expect(response.json().status).toBe('pending')
  })

  it('rejeita dados inválidos', async () => {
    const ana = await createUser('ana')
    for (const wrong of [
      { name: ' ' },
      { slug: 'a' },
      { slug: 'praia norte' },
      { slug: '-praia' },
      { slug: 'açaí' },
      { timezone: 'Brasil' },
      { timezone: '+03:00' },
    ]) {
      const response = await create(ana, { name: 'Praia', slug: 'praia', ...wrong })
      expect(response.statusCode).toBe(400)
      expect(response.json().code).toBe('VALIDATION_ERROR')
    }
  })

  it('só uma fica com o slug, mesmo com pedidos simultâneos', async () => {
    const people = await Promise.all(['a', 'b', 'c', 'd'].map((name) => createUser(name)))
    const responses = await Promise.all(people.map((person) => create(person)))
    expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409])
    const lost = responses.find((r) => r.statusCode === 409)
    expect(lost?.json().code).toBe('ARENA_SLUG_TAKEN')
    expect(await db.$count(arenas)).toBe(1)
  })

  it('limita a 10 arenas por dia por conta', async () => {
    const ana = await createUser('ana')
    for (let i = 0; i < 10; i++) {
      expect((await create(ana, { name: 'X', slug: `praia-${i}` })).statusCode).toBe(201)
    }
    expect((await create(ana, { name: 'X', slug: 'praia-10' })).statusCode).toBe(429)
    expect((await create(await createUser('bia'))).statusCode).toBe(201)
  })
})

describe('arena sem aprovação', () => {
  it('some para quem é de fora, inclusive dono de outra arena', async () => {
    const { arenaId, customer, otherOwner, book, publicUrls } = await createPending()
    for (const person of [null, customer, otherOwner]) {
      for (const url of publicUrls) {
        const response = await request(person, 'GET', url)
        expect(response.statusCode, url).toBe(404)
        expect(response.json().code).toBe('ARENA_NOT_FOUND')
      }
    }
    for (const person of [customer, otherOwner]) {
      expect((await book(person)).json().code).toBe('ARENA_NOT_FOUND')
      const policy = `/arenas/${arenaId}/cancellation-policy`
      const change = await request(person, 'PUT', policy, { noticeHours: 1 })
      expect(change.json().code).toBe('ARENA_NOT_FOUND')
      const team = await request(person, 'GET', `/arenas/${arenaId}/members`)
      expect(team.json().code).toBe('ARENA_NOT_FOUND')
    }
  })

  it('a equipe configura e vê, mas não reserva nem vê horário livre', async () => {
    const { arenaId, owner, customer, book, publicUrls } = await createPending()
    for (const url of publicUrls) {
      expect((await request(owner, 'GET', url)).statusCode, url).toBe(200)
    }
    const team = { email: customer.email, role: 'reception' }
    expect((await request(owner, 'POST', `/arenas/${arenaId}/members`, team)).statusCode).toBe(201)

    const response = await book(owner)
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('ARENA_NOT_APPROVED')
    const free = await request(owner, 'GET', `/arenas/${arenaId}/free-slots?date=${nextWeek}`)
    expect(free.json()).toMatchObject([{ slots: [] }])
  })

  it('o administrador vê, mas não mexe na arena', async () => {
    const { arenaId, publicUrls } = await createPending()
    const admin = await createAdmin()
    for (const url of publicUrls) {
      expect((await request(admin, 'GET', url)).statusCode, url).toBe(200)
    }
    const policy = `/arenas/${arenaId}/cancellation-policy`
    expect((await request(admin, 'PUT', policy, { noticeHours: 1 })).statusCode).toBe(404)
  })
})

describe('aprovar e recusar', () => {
  it('aprovada, aparece para todos e recebe reservas', async () => {
    const { arenaId, customer, book, publicUrls } = await createPending()
    const admin = await createAdmin()
    const response = await approve(admin, arenaId)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      id: arenaId,
      name: 'Praia Norte',
      slug: 'norte',
      status: 'approved',
      rejectionReason: null,
    })
    for (const url of publicUrls) {
      expect((await request(null, 'GET', url)).statusCode, url).toBe(200)
    }
    const free = await request(null, 'GET', `/arenas/${arenaId}/free-slots?date=${nextWeek}`)
    expect(free.json()[0].slots.length).toBeGreaterThan(0)
    expect((await book(customer)).statusCode).toBe(201)
  })

  it('recusada, continua escondida, mostra o motivo ao dono e pode ser aprovada depois', async () => {
    const { arenaId, owner, book, publicUrls } = await createPending()
    const admin = await createAdmin()
    const rejected = await reject(admin, arenaId)
    expect(rejected.json()).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Endereço não confere',
    })
    expect((await request(null, 'GET', publicUrls[0] as string)).statusCode).toBe(404)
    expect((await book(owner)).json().code).toBe('ARENA_NOT_APPROVED')
    expect((await request(owner, 'GET', '/auth/me')).json().arenas).toMatchObject([
      { status: 'rejected', rejectionReason: 'Endereço não confere' },
    ])

    const approved = await approve(admin, arenaId)
    expect(approved.json()).toMatchObject({ status: 'approved', rejectionReason: null })
    expect((await book(owner)).statusCode).toBe(201)
  })

  it('não recusa arena aprovada, e aprovar de novo não troca quem aprovou', async () => {
    const { arenaId } = await createPending()
    const [first, second] = [await createAdmin(), await createAdmin('admin-2')]
    await approve(first, arenaId)
    expect((await approve(second, arenaId)).statusCode).toBe(200)
    const response = await reject(second, arenaId)
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('ARENA_ALREADY_APPROVED')
    const [arena] = await db.select().from(arenas).where(eq(arenas.id, arenaId))
    expect(arena).toMatchObject({ status: 'approved', reviewedBy: first.id })
  })

  it('com aprovação e recusa simultâneas, termina aprovada', async () => {
    const { arenaId } = await createPending()
    const admin = await createAdmin()
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? approve : reject)(admin, arenaId)),
    )
    const [arena] = await db.select().from(arenas).where(eq(arenas.id, arenaId))
    expect(arena).toMatchObject({ status: 'approved', rejectionReason: null })
  })

  it('exige motivo e arena existente', async () => {
    const { arenaId } = await createPending()
    const admin = await createAdmin()
    expect((await reject(admin, arenaId, ' ')).statusCode).toBe(400)
    for (const response of [await approve(admin, 999), await reject(admin, 999)]) {
      expect(response.statusCode).toBe(404)
      expect(response.json().code).toBe('ARENA_NOT_FOUND')
    }
  })

  it('lista por situação, com quem criou', async () => {
    const { arenaId, owner } = await createPending()
    const admin = await createAdmin()
    const pending = await request(admin, 'GET', '/admin/arenas')
    expect(pending.json()).toEqual([
      {
        id: arenaId,
        name: 'Praia Norte',
        slug: 'norte',
        timezone: 'America/Sao_Paulo',
        status: 'pending',
        rejectionReason: null,
        createdAt: expect.any(String),
        createdBy: { userId: owner.id, name: 'nova-dona', email: owner.email },
      },
    ])
    const approved = await request(admin, 'GET', '/admin/arenas?status=approved')
    expect(approved.json()).toMatchObject([
      { name: 'Arena A', createdBy: null },
      { name: 'Arena B', createdBy: null },
    ])
  })
})

describe('administradores da plataforma', () => {
  it('ninguém mais usa as rotas de administração, nem o dono da arena', async () => {
    const { arenaId, owner, customer } = await createPending()
    const calls = (person: Person | null) => [
      request(person, 'GET', '/admin/arenas'),
      approve(person, arenaId),
      reject(person, arenaId),
      request(person, 'GET', '/admin/admins'),
      request(person, 'POST', '/admin/admins', { email: customer.email }),
      request(person, 'DELETE', `/admin/admins/${owner.id}`),
    ]
    for (const response of await Promise.all(calls(null))) expect(response.statusCode).toBe(401)
    for (const person of [owner, customer]) {
      for (const response of await Promise.all(calls(person))) {
        expect(response.statusCode).toBe(403)
        expect(response.json().code).toBe('FORBIDDEN')
      }
    }
    expect(await db.$count(users, eq(users.platformAdmin, true))).toBe(0)
  })

  it('o cadastro não aceita que a pessoa se declare administradora', async () => {
    const signup = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      payload: {
        name: 'Ana',
        email: 'ana@exemplo.com',
        password: 'praia-2027',
        platformAdmin: true,
      },
    })
    expect(signup.statusCode).toBe(201)
    expect(await db.$count(users, eq(users.platformAdmin, true))).toBe(0)
  })

  it('dá o nível a outra pessoa, que passa a aprovar', async () => {
    const { arenaId, customer } = await createPending()
    const admin = await createAdmin()
    const added = await request(admin, 'POST', '/admin/admins', {
      email: customer.email.toUpperCase(),
    })
    expect(added.statusCode).toBe(201)
    expect(added.json()).toEqual({ userId: customer.id, name: 'cliente', email: customer.email })
    expect((await request(admin, 'GET', '/admin/admins')).json()).toHaveLength(2)
    expect((await request(customer, 'GET', '/auth/me')).json().platformAdmin).toBe(true)
    expect((await approve(customer, arenaId)).statusCode).toBe(200)

    expect((await request(admin, 'DELETE', `/admin/admins/${customer.id}`)).statusCode).toBe(204)
    expect((await request(customer, 'GET', '/admin/arenas')).statusCode).toBe(403)
    const again = await request(admin, 'DELETE', `/admin/admins/${customer.id}`)
    expect(again.json().code).toBe('ADMIN_NOT_FOUND')
  })

  it('só dá o nível a conta que existe e está confirmada', async () => {
    const admin = await createAdmin()
    const ana = await createUser('ana')
    await db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, ana.id))
    for (const email of [ana.email, 'ninguem@exemplo.com']) {
      const response = await request(admin, 'POST', '/admin/admins', { email })
      expect(response.statusCode).toBe(422)
      expect(response.json().code).toBe('USER_NOT_FOUND')
    }
  })

  it('sempre sobra um administrador, mesmo com dois saindo ao mesmo tempo', async () => {
    const [first, second] = [await createAdmin(), await createAdmin('admin-2')]
    const leave = (person: Person) => request(person, 'DELETE', `/admin/admins/${person.id}`)
    const responses = await Promise.all([leave(first), leave(second)])
    expect(responses.map((r) => r.statusCode).sort()).toEqual([204, 409])
    expect(responses.find((r) => r.statusCode === 409)?.json().code).toBe('LAST_ADMIN')
  })
})
