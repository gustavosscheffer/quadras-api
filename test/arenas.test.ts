import { asc, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { arenas, bookings, notifications, openingHours, users } from '../src/db/schema.ts'
import { nextWeek, setupApp } from './helpers.ts'

const { app, db, createFixture, createUser, setPrice } = await setupApp()

type Person = { id: number; email: string; headers: { authorization: string } }

const request = (
  person: Person | null,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
) => app.inject({ method, url, headers: person?.headers, payload })

const registration = {
  address: 'Rua da Praia, 10, Centro',
  city: 'Santos',
  state: 'SP',
  phone: '(13) 3456-7890',
  document: '11.222.333/0001-81',
}
/** Os mesmos dados, como ficam guardados. */
const saved = { ...registration, phone: '+551334567890', document: '11222333000181' }

const create = (person: Person | null, payload: object = {}) =>
  request(person, 'POST', '/arenas', {
    name: 'Praia Norte',
    slug: 'norte',
    ...registration,
    ...payload,
  })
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
      ...saved,
    })
    expect((await request(ana, 'GET', '/auth/me')).json().arenas).toEqual([
      {
        id: response.json().id,
        name: 'Praia Norte',
        role: 'owner',
        status: 'pending',
        rejectionReason: null,
        suspensionReason: null,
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
      { address: undefined },
      { address: ' ' },
      { city: undefined },
      { state: undefined },
      { state: 'XX' },
      { phone: undefined },
      { phone: '3456-7890' },
      { document: undefined },
      { document: '11.222.333/0001-82' },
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
    expect(
      (await request(owner, 'POST', `/arenas/${arenaId}/access-invitations`, team)).statusCode,
    ).toBe(201)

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
      suspensionReason: null,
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
        suspensionReason: null,
        createdAt: expect.any(String),
        ...saved,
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

describe('suspender e reativar', () => {
  const suspend = (person: Person | null, arenaId: number, reason = 'Denúncia em análise') =>
    request(person, 'POST', `/admin/arenas/${arenaId}/suspend`, { reason })
  const reactivate = (person: Person | null, arenaId: number) =>
    request(person, 'POST', `/admin/arenas/${arenaId}/reactivate`)

  async function createApproved() {
    const pending = await createPending()
    const admin = await createAdmin()
    await approve(admin, pending.arenaId)
    return { ...pending, admin }
  }

  it('suspensa, some para quem é de fora e não recebe reservas; reativada, volta', async () => {
    const { arenaId, admin, owner, customer, book, publicUrls } = await createApproved()
    const response = await suspend(admin, arenaId)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      status: 'suspended',
      suspensionReason: 'Denúncia em análise',
    })
    for (const url of publicUrls) {
      expect((await request(null, 'GET', url)).statusCode, url).toBe(404)
      expect((await request(owner, 'GET', url)).statusCode, url).toBe(200)
    }
    expect((await request(null, 'GET', '/arenas?name=praia')).json()).toEqual([])
    expect((await book(customer)).json().code).toBe('ARENA_NOT_FOUND')
    const own = await book(owner)
    expect(own.statusCode).toBe(409)
    expect(own.json().code).toBe('ARENA_SUSPENDED')
    expect((await request(owner, 'GET', '/auth/me')).json().arenas).toMatchObject([
      { status: 'suspended', suspensionReason: 'Denúncia em análise' },
    ])
    const listed = await request(admin, 'GET', '/admin/arenas?status=suspended')
    expect(listed.json()).toMatchObject([{ id: arenaId, status: 'suspended' }])

    const back = await reactivate(admin, arenaId)
    expect(back.json()).toMatchObject({ status: 'approved', suspensionReason: null })
    expect((await request(null, 'GET', publicUrls[0] as string)).statusCode).toBe(200)
    expect((await book(customer)).statusCode).toBe(201)
  })

  it('as reservas feitas continuam valendo, e o cliente ainda as vê e cancela', async () => {
    const { arenaId, admin, customer, otherOwner, book } = await createApproved()
    const { id } = (await book(customer)).json()
    await suspend(admin, arenaId)
    const mine = await request(customer, 'GET', '/bookings')
    expect(mine.json()).toMatchObject([{ id, status: 'confirmed', arena: { id: arenaId } }])

    const cancel = `/arenas/${arenaId}/bookings/${id}/cancel`
    expect((await request(otherOwner, 'POST', cancel)).statusCode).toBe(403)
    expect((await request(customer, 'POST', cancel)).json().status).toBe('canceled')
  })

  it('o cliente ainda cancela a reserva fixa', async () => {
    const { arenaId, admin, owner, customer } = await createApproved()
    const [court] = (await request(owner, 'GET', `/arenas/${arenaId}/courts`)).json()
    const url = `/arenas/${arenaId}/recurring-bookings`
    const payload = {
      courtId: court.id,
      startsAt: `${nextWeek}T18:00:00Z`,
      endsAt: `${nextWeek}T19:00:00Z`,
      weeks: 2,
      customerEmail: customer.email,
    }
    const { id } = (await request(owner, 'POST', url, payload)).json()
    await suspend(admin, arenaId)
    expect((await request(owner, 'POST', url, payload)).json().code).toBe('ARENA_SUSPENDED')
    expect((await request(customer, 'GET', url)).json()).toMatchObject([{ id }])
    const canceled = await request(customer, 'POST', `${url}/${id}/cancel`)
    expect(canceled.json().canceled).toHaveLength(2)
  })

  it('avisa só os donos, uma vez por mudança', async () => {
    const { arenaId, admin, owner, customer, book } = await createApproved()
    await book(customer)
    await createUser('gerente', { arenaId, role: 'manager' })
    await db.delete(notifications)
    await Promise.all(Array.from({ length: 5 }, () => suspend(admin, arenaId)))
    await Promise.all(Array.from({ length: 5 }, () => reactivate(admin, arenaId)))
    const rows = await db.select().from(notifications).orderBy(asc(notifications.id))
    expect(rows).toMatchObject([
      {
        userId: owner.id,
        kind: 'arena_suspended',
        title: 'Arena suspensa: Praia Norte',
        body: expect.stringContaining('Motivo: Denúncia em análise'),
      },
      { userId: owner.id, kind: 'arena_reactivated' },
    ])
  })

  it('aprovar, recusar e corrigir o cadastro não desfazem a suspensão', async () => {
    const { arenaId, admin, owner } = await createApproved()
    await suspend(admin, arenaId)
    for (const response of [await approve(admin, arenaId), await reject(admin, arenaId)]) {
      expect(response.statusCode).toBe(409)
      expect(response.json().code).toBe('ARENA_SUSPENDED')
    }
    const url = `/arenas/${arenaId}/registration`
    expect((await request(owner, 'PATCH', url, { city: 'Guarujá' })).statusCode).toBe(200)
    const swap = await request(owner, 'PATCH', url, { document: '529.982.247-25' })
    expect(swap.json().code).toBe('ARENA_DOCUMENT_LOCKED')
    const [arena] = await db.select().from(arenas).where(eq(arenas.id, arenaId))
    expect(arena?.status).toBe('suspended')
  })

  it('só o administrador, com motivo, em arena que já foi aprovada', async () => {
    const { arenaId, owner } = await createPending()
    const admin = await createAdmin()
    for (const response of [await suspend(admin, arenaId), await reactivate(admin, arenaId)]) {
      expect(response.statusCode).toBe(409)
      expect(response.json().code).toBe('ARENA_NOT_APPROVED')
    }
    await approve(admin, arenaId)
    for (const call of [suspend, reactivate]) {
      expect((await call(null, arenaId)).statusCode).toBe(401)
      expect((await call(owner, arenaId)).statusCode).toBe(403)
      expect((await call(admin, 999)).statusCode).toBe(404)
    }
    expect((await suspend(admin, arenaId, ' ')).statusCode).toBe(400)
  })

  it('nenhuma reserva entra depois da suspensão, mesmo com pedidos simultâneos', async () => {
    const { arenaId, admin, owner } = await createApproved()
    const [court] = (await request(owner, 'GET', `/arenas/${arenaId}/courts`)).json()
    const book = (hour: number) =>
      request(owner, 'POST', `/arenas/${arenaId}/bookings`, {
        courtId: court.id,
        startsAt: `${nextWeek}T${hour}:00:00Z`,
        endsAt: `${nextWeek}T${hour}:30:00Z`,
      })
    const [suspended, ...booked] = await Promise.all([
      suspend(admin, arenaId),
      ...Array.from({ length: 12 }, (_, i) => book(10 + i)),
    ])
    expect(suspended.statusCode).toBe(200)
    for (const response of booked) {
      if (response.statusCode !== 201) expect(response.json().code).toBe('ARENA_SUSPENDED')
    }
    const rows = await db.select().from(bookings).where(eq(bookings.arenaId, arenaId))
    expect(rows).toHaveLength(booked.filter((r) => r.statusCode === 201).length)
  })
})

describe('lista pública de arenas', () => {
  const list = async (query = '') => {
    const response = await request(null, 'GET', `/arenas${query}`)
    expect(response.statusCode, query).toBe(200)
    return response.json() as { id: number; name: string }[]
  }
  const names = async (query = '') => (await list(query)).map((arena) => arena.name)

  /** Arenas aprovadas em cidades diferentes, fora da ordem alfabética. */
  async function createListed() {
    const approved = { status: 'approved', document: saved.document } as const
    await db.insert(arenas).values([
      { ...approved, name: 'Saque', slug: 'saque', city: 'Santos', state: 'SP' },
      { ...approved, name: 'Águia Tênis', slug: 'aguia', city: 'São Paulo', state: 'SP' },
      { ...approved, name: 'bola 100%', slug: 'bola', city: 'Santos', state: 'BA' },
      { ...approved, name: 'Antiga', slug: 'antiga', document: null },
    ])
  }

  it('sem login, mostra o contato da arena aprovada, sem o documento', async () => {
    const ana = await createUser('ana')
    const arenaId: number = (await create(ana)).json().id
    await approve(await createAdmin(), arenaId)
    const { document: _, ...visible } = saved
    expect(await list()).toEqual([
      {
        id: arenaId,
        name: 'Praia Norte',
        slug: 'norte',
        timezone: 'America/Sao_Paulo',
        ...visible,
      },
    ])
  })

  it('pendente ou recusada não aparece, nem para o dono ou o administrador', async () => {
    const { arenaId, owner } = await createPending()
    const admin = await createAdmin()
    for (const step of ['pendente', 'recusada']) {
      for (const person of [null, owner, admin]) {
        const response = await request(person, 'GET', '/arenas?name=praia')
        expect(response.json(), step).toEqual([])
      }
      await reject(admin, arenaId)
    }
    await approve(admin, arenaId)
    expect(await names()).toEqual(['Arena A', 'Arena B', 'Praia Norte'])
  })

  it('vem em ordem alfabética, com as antigas sem dados de cadastro', async () => {
    await createListed()
    const all = await list()
    expect(all.map((arena) => arena.name)).toEqual(['Águia Tênis', 'Antiga', 'bola 100%', 'Saque'])
    const empty = { address: null, city: null, state: null, phone: null }
    expect(all[1]).toMatchObject(empty)
  })

  it('filtra por nome, cidade e estado, sem ligar para acento e maiúscula', async () => {
    await createListed()
    expect(await names('?city=sao%20paulo')).toEqual(['Águia Tênis'])
    expect(await names('?city=SANTOS')).toEqual(['bola 100%', 'Saque'])
    expect(await names('?city=santos&state=sp')).toEqual(['Saque'])
    expect(await names('?name=TENIS')).toEqual(['Águia Tênis'])
    expect(await names(`?name=${encodeURIComponent('águia')}`)).toEqual(['Águia Tênis'])
    // `%` é texto comum, não curinga.
    expect(await names('?name=%25')).toEqual(['bola 100%'])
    expect(await names('?city=Sant')).toEqual([])
  })

  it('divide em páginas de 50, sem repetir nem pular arenas de mesmo nome', async () => {
    await db.insert(arenas).values(
      Array.from({ length: 51 }, (_, i) => ({
        name: 'Praia',
        slug: `praia-${i}`,
        status: 'approved' as const,
      })),
    )
    const pages = [await list(), await list('?page=2'), await list('?page=3')]
    expect(pages.map((page) => page.length)).toEqual([50, 1, 0])
    expect(new Set(pages.flat().map((arena) => arena.id)).size).toBe(51)
  })

  it('rejeita filtro inválido', async () => {
    for (const query of ['state=XX', 'city=', 'name=%20', 'page=0', 'page=x']) {
      const response = await request(null, 'GET', `/arenas?${query}`)
      expect(response.statusCode, query).toBe(400)
      expect(response.json().code).toBe('VALIDATION_ERROR')
    }
  })
})

describe('dados de cadastro da arena', () => {
  const url = (arenaId: number) => `/arenas/${arenaId}/registration`
  const read = (person: Person | null, arenaId: number) => request(person, 'GET', url(arenaId))
  const change = (person: Person | null, arenaId: number, payload: object) =>
    request(person, 'PATCH', url(arenaId), payload)

  it('só o dono vê e muda, mesmo depois da aprovação', async () => {
    const { arenaId, owner, customer, otherOwner } = await createPending()
    const admin = await createAdmin()
    for (const status of [404, 403]) {
      expect((await read(null, arenaId)).statusCode).toBe(401)
      for (const person of [customer, otherOwner, admin]) {
        expect((await read(person, arenaId)).statusCode).toBe(status)
        expect((await change(person, arenaId, { city: 'X' })).statusCode).toBe(status)
      }
      await approve(admin, arenaId)
    }
    for (const role of ['manager', 'reception'] as const) {
      const member = await createUser(role, { arenaId, role })
      expect((await read(member, arenaId)).statusCode).toBe(403)
      expect((await change(member, arenaId, { city: 'X' })).statusCode).toBe(403)
    }
    expect((await read(owner, arenaId)).json()).toEqual(saved)
  })

  it('nenhuma rota pública nem GET /auth/me mostra o documento', async () => {
    const { arenaId, owner, publicUrls } = await createPending()
    await approve(await createAdmin(), arenaId)
    for (const response of [
      ...(await Promise.all(publicUrls.map((path) => request(null, 'GET', path)))),
      await request(owner, 'GET', '/auth/me'),
    ]) {
      expect(response.statusCode).toBe(200)
      expect(response.body).not.toContain(saved.document)
    }
  })

  it('muda só o que foi enviado e recusa dado inválido', async () => {
    const { arenaId, owner } = await createPending()
    const response = await change(owner, arenaId, { city: ' Guarujá ', document: '529.982.247-25' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ...saved, city: 'Guarujá', document: '52998224725' })
    for (const wrong of [{}, { city: null }, { phone: '1' }, { document: '1' }, { status: 'x' }]) {
      expect((await change(owner, arenaId, wrong)).statusCode).toBe(400)
    }
    const extra = await change(owner, arenaId, { city: 'Santos', status: 'approved' })
    expect(extra.statusCode).toBe(200)
    const [arena] = await db.select().from(arenas).where(eq(arenas.id, arenaId))
    expect(arena?.status).toBe('pending')
  })

  it('corrigir uma arena recusada a devolve para a fila', async () => {
    const { arenaId, owner } = await createPending()
    const admin = await createAdmin()
    await reject(admin, arenaId)
    expect((await change(owner, arenaId, { address: 'Rua Nova, 1' })).statusCode).toBe(200)
    expect((await request(admin, 'GET', '/admin/arenas')).json()).toMatchObject([
      { id: arenaId, address: 'Rua Nova, 1', status: 'pending', rejectionReason: null },
    ])
  })

  it('arena antiga preenche uma vez, e aprovada não troca o documento', async () => {
    const { arena, owner } = await createFixture()
    const empty = { address: null, city: null, state: null, phone: null, document: null }
    expect((await read(owner, arena.id)).json()).toEqual(empty)
    expect((await change(owner, arena.id, registration)).json()).toEqual(saved)

    const swap = await change(owner, arena.id, { document: '529.982.247-25' })
    expect(swap.statusCode).toBe(409)
    expect(swap.json().code).toBe('ARENA_DOCUMENT_LOCKED')
    // Reenviar o mesmo documento com outra correção não é troca.
    const same = await change(owner, arena.id, { ...registration, city: 'Guarujá' })
    expect(same.json()).toEqual({ ...saved, city: 'Guarujá' })
    const [current] = await db.select().from(arenas).where(eq(arenas.id, arena.id))
    expect(current?.status).toBe('approved')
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
        phone: '11987654321',
        birthDate: '1992-02-29',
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
