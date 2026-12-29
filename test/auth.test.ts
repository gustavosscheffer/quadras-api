import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { emailCodes, rateLimits, sessions, users } from '../src/db/schema.ts'
import { nextWeek, setupApp } from './helpers.ts'

const { app, db, outbox, createFixture } = await setupApp()

const ana = {
  name: 'Ana',
  email: 'ana@exemplo.com',
  phone: '(11) 98765-4321',
  birthDate: '1992-02-29',
  password: 'praia-2027',
}

const post = (path: string, payload?: object, token?: string) =>
  app.inject({
    method: 'POST',
    url: `/auth/${path}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload,
  })

const lastCode = () => /\d{6,8}/.exec(outbox.at(-1)?.text ?? '')?.[0] as string
const wrongCode = () => (lastCode() === '000000' ? '111111' : '000000')

const me = (token: string) =>
  app.inject({ url: '/auth/me', headers: { authorization: `Bearer ${token}` } })

it('cria a conta, entra e mostra quem está logado', async () => {
  const signup = await post('signup', { ...ana, email: ' Ana@Exemplo.com ' })
  expect(signup.statusCode).toBe(201)
  expect(signup.json()).toEqual({
    token: expect.any(String),
    expiresAt: expect.any(String),
    user: {
      id: expect.any(Number),
      name: 'Ana',
      email: 'ana@exemplo.com',
      phone: '+5511987654321',
      birthDate: '1992-02-29',
      emailVerified: false,
    },
  })

  const login = await post('login', { email: 'ANA@exemplo.com', password: ana.password })
  expect(login.statusCode).toBe(200)
  expect(login.json().token).not.toBe(signup.json().token)

  const response = await me(login.json().token)
  expect(response.json()).toEqual({
    ...signup.json().user,
    platformAdmin: false,
    arenas: [],
  })
})

it('mostra as arenas em que a pessoa trabalha', async () => {
  const { arena, owner } = await createFixture()
  const response = await app.inject({ url: '/auth/me', headers: owner.headers })
  expect(response.json().arenas).toEqual([
    {
      id: arena.id,
      name: 'Arena A',
      role: 'owner',
      status: 'approved',
      rejectionReason: null,
      suspensionReason: null,
    },
  ])
})

it('não guarda senha nem token em texto puro', async () => {
  const { token } = (await post('signup', ana)).json()
  const stored = JSON.stringify([await db.select().from(users), await db.select().from(sessions)])
  expect(stored).not.toContain(ana.password)
  expect(stored).not.toContain(token)
})

it('responde igual para senha errada e e-mail sem conta', async () => {
  await post('signup', ana)
  const wrongPassword = await post('login', { email: ana.email, password: 'errada-123' })
  const unknownEmail = await post('login', { email: 'x@exemplo.com', password: ana.password })
  expect(wrongPassword.statusCode).toBe(401)
  expect(wrongPassword.json().code).toBe('INVALID_CREDENTIALS')
  expect(unknownEmail.statusCode).toBe(401)
  expect(unknownEmail.json()).toEqual(wrongPassword.json())
})

it('cria só uma conta por e-mail, mesmo com cadastros simultâneos', async () => {
  const responses = await Promise.all(Array.from({ length: 5 }, () => post('signup', ana)))
  // Um cadastro não confirmado pode ser refeito, então mais de um pode dar certo.
  for (const { statusCode } of responses) expect([201, 409]).toContain(statusCode)
  expect(responses.map((r) => r.statusCode)).toContain(201)
  expect(await db.select().from(users)).toHaveLength(1)
})

it('rejeita e-mail inválido e senha curta', async () => {
  expect((await post('signup', { ...ana, email: 'ana' })).statusCode).toBe(400)
  expect((await post('signup', { ...ana, password: '1234567' })).statusCode).toBe(400)
})

it('sair invalida só o token usado', async () => {
  const first = (await post('signup', ana)).json().token
  const second = (await post('login', ana)).json().token
  const logout = await app.inject({
    method: 'POST',
    url: '/auth/logout',
    headers: { authorization: `Bearer ${first}` },
  })
  expect(logout.statusCode).toBe(204)
  expect((await me(first)).statusCode).toBe(401)
  expect((await me(second)).statusCode).toBe(200)
})

it('recusa token vencido ou inventado', async () => {
  const { token } = (await post('signup', ana)).json()
  await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) })
  expect((await me(token)).json().code).toBe('UNAUTHENTICATED')
  expect((await me('inventado')).statusCode).toBe(401)
})

it('gera a documentação com o login', async () => {
  const response = await app.inject('/docs/json')
  expect(response.statusCode).toBe(200)
  expect(response.json().paths['/auth/me'].get.security).toEqual([{ bearerAuth: [] }])
})

it('confirma o e-mail com o código enviado', async () => {
  const { arena, court } = await createFixture()
  const { token } = (await post('signup', ana)).json()
  const book = () =>
    app.inject({
      method: 'POST',
      url: `/arenas/${arena.id}/bookings`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        courtId: court.id,
        startsAt: `${nextWeek}T18:00:00-03:00`,
        endsAt: `${nextWeek}T19:00:00-03:00`,
      },
    })
  expect(outbox).toHaveLength(1)
  expect(outbox[0]?.to).toBe(ana.email)

  const blocked = await book()
  expect(blocked.statusCode).toBe(403)
  expect(blocked.json().code).toBe('EMAIL_NOT_VERIFIED')

  const wrong = await post('verify-email', { code: wrongCode() }, token)
  expect(wrong.statusCode).toBe(422)
  expect(wrong.json().code).toBe('INVALID_CODE')

  const verified = await post('verify-email', { code: lastCode() }, token)
  expect(verified.statusCode).toBe(200)
  expect(verified.json().emailVerified).toBe(true)
  expect((await book()).statusCode).toBe(201)
  expect((await post('login', ana)).json().user.emailVerified).toBe(true)
  expect((await post('verify-email/resend', undefined, token)).json().code).toBe('ALREADY_VERIFIED')

  const again = await post('signup', ana)
  expect(again.statusCode).toBe(409)
  expect(again.json().code).toBe('EMAIL_TAKEN')
})

it('o código para de valer depois de 5 erros, mesmo simultâneos, e outro funciona', async () => {
  const { token } = (await post('signup', ana)).json()
  const wrong = wrongCode()
  await Promise.all(Array.from({ length: 5 }, () => post('verify-email', { code: wrong }, token)))
  expect((await post('verify-email', { code: lastCode() }, token)).statusCode).toBe(422)

  expect((await post('verify-email/resend', undefined, token)).statusCode).toBe(204)
  expect(outbox).toHaveLength(2)
  expect((await post('verify-email', { code: lastCode() }, token)).statusCode).toBe(200)
})

it('recusa código vencido', async () => {
  const { token } = (await post('signup', ana)).json()
  await db.update(emailCodes).set({ expiresAt: new Date(Date.now() - 1000) })
  expect((await post('verify-email', { code: lastCode() }, token)).statusCode).toBe(422)
})

it('o dono do e-mail recupera um cadastro feito por outra pessoa', async () => {
  const intruder = (await post('signup', { ...ana, password: 'intruso-123' })).json().token
  const owner = await post('signup', ana)
  expect(owner.statusCode).toBe(201)

  expect((await me(intruder)).statusCode).toBe(401)
  await post('verify-email', { code: lastCode() }, owner.json().token)
  expect((await post('login', { ...ana, password: 'intruso-123' })).statusCode).toBe(401)
  expect((await post('login', ana)).statusCode).toBe(200)
})

it('limita os códigos enviados para o mesmo e-mail', async () => {
  const { token } = (await post('signup', ana)).json()
  for (let i = 0; i < 4; i++) await post('verify-email/resend', undefined, token)
  expect((await post('verify-email/resend', undefined, token)).statusCode).toBe(429)
  expect((await post('signup', ana)).statusCode).toBe(429)
  expect(outbox).toHaveLength(5)
})

it('bloqueia depois de 20 logins errados do mesmo IP e libera quando o prazo passa', async () => {
  await post('signup', ana)
  // Logins certos não gastam o limite.
  expect((await post('login', ana)).statusCode).toBe(200)

  const responses = await Promise.all(
    Array.from({ length: 25 }, () => post('login', { ...ana, password: 'errada-123' })),
  )
  const count = (status: number) => responses.filter((r) => r.statusCode === status).length
  expect(count(401)).toBe(20)
  expect(count(429)).toBe(5)

  const blocked = await post('login', ana)
  expect(blocked.statusCode).toBe(429)
  expect(blocked.json().code).toBe('TOO_MANY_ATTEMPTS')
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)

  await db.update(rateLimits).set({ resetsAt: new Date(Date.now() - 1000) })
  expect((await post('login', ana)).statusCode).toBe(200)
})

it('bloqueia a conta atacada a partir de vários IPs', async () => {
  await post('signup', ana)
  const login = (remoteAddress: string, password: string) =>
    app.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress,
      payload: { email: ana.email, password },
    })
  expect((await login('10.0.0.1', 'errada-123')).statusCode).toBe(401)
  // Avança o contador direto no banco: 50 conferências de senha deixariam o teste lento.
  await db
    .update(rateLimits)
    .set({ hits: 50 })
    .where(eq(rateLimits.key, `login:email:${ana.email}`))
  expect((await login('10.0.1.1', ana.password)).statusCode).toBe(429)
})

const verifiedAna = async () => {
  const { token } = (await post('signup', ana)).json()
  await post('verify-email', { code: lastCode() }, token)
  return token as string
}

it('troca a senha com o código, sai dos outros aparelhos e entra na conta', async () => {
  const oldToken = await verifiedAna()
  expect((await post('password/forgot', { email: ' ANA@exemplo.com' })).statusCode).toBe(204)
  expect(outbox.at(-1)?.to).toBe(ana.email)
  expect(lastCode()).toHaveLength(8)

  const payload = { email: ana.email, code: lastCode(), password: 'nova-senha-1' }
  // Dois envios do mesmo formulário: o código só vale uma vez.
  const responses = await Promise.all([
    post('password/reset', payload),
    post('password/reset', payload),
  ])
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 422])

  const newToken = responses.find((r) => r.statusCode === 200)?.json().token
  expect((await me(newToken)).statusCode).toBe(200)
  expect((await me(oldToken)).statusCode).toBe(401)
  expect((await post('login', ana)).statusCode).toBe(401)
  expect((await post('login', { ...ana, password: 'nova-senha-1' })).statusCode).toBe(200)
})

it('não revela se o e-mail tem conta ao recuperar a senha', async () => {
  await verifiedAna()
  const known = await post('password/forgot', { email: ana.email })
  const sent = outbox.length
  const unknown = await post('password/forgot', { email: 'x@exemplo.com' })
  expect([unknown.statusCode, unknown.body]).toEqual([known.statusCode, known.body])
  expect(outbox).toHaveLength(sent)

  const reset = (email: string) =>
    post('password/reset', { email, code: '00000000', password: 'nova-senha-1' })
  const wrongCode = await reset(ana.email)
  expect(wrongCode.statusCode).toBe(422)
  expect((await reset('x@exemplo.com')).json()).toEqual(wrongCode.json())
})

it('código de troca de senha vencido ou com 5 erros não vale', async () => {
  await verifiedAna()
  const reset = (code: string) =>
    post('password/reset', { email: ana.email, code, password: 'nova-senha-1' })

  await post('password/forgot', { email: ana.email })
  const wrong = lastCode() === '00000000' ? '11111111' : '00000000'
  await Promise.all(Array.from({ length: 5 }, () => reset(wrong)))
  expect((await reset(lastCode())).statusCode).toBe(422)

  await post('password/forgot', { email: ana.email })
  await db.update(emailCodes).set({ expiresAt: new Date(Date.now() - 1000) })
  expect((await reset(lastCode())).statusCode).toBe(422)
  expect((await post('login', ana)).statusCode).toBe(200)
})

it('trocar a senha confirma o e-mail e derruba quem se cadastrou com ele', async () => {
  const intruder = (await post('signup', { ...ana, password: 'intruso-123' })).json().token
  await post('password/forgot', { email: ana.email })
  const response = await post('password/reset', { ...ana, code: lastCode() })
  expect(response.json().user.emailVerified).toBe(true)
  expect((await me(intruder)).statusCode).toBe(401)
})

it('limita os pedidos de troca de senha para o mesmo e-mail, com ou sem conta', async () => {
  const forgot = () => post('password/forgot', { email: 'x@exemplo.com' })
  for (let i = 0; i < 5; i++) expect((await forgot()).statusCode).toBe(204)
  expect((await forgot()).statusCode).toBe(429)
})

it('exige telefone e data de nascimento no cadastro', async () => {
  for (const wrong of [
    { phone: undefined },
    { phone: null },
    { phone: '98765-4321' },
    { birthDate: undefined },
    { birthDate: null },
    { birthDate: '2023-02-29' },
  ]) {
    const payload = { ...ana, ...wrong }
    const response = await post('signup', payload)
    expect(response.statusCode).toBe(400)
    expect(response.json().code).toBe('VALIDATION_ERROR')
  }
  expect(await db.$count(users)).toBe(0)
})

it('conta antiga, sem telefone e nascimento, continua funcionando e preenche depois', async () => {
  const { customer, arena, court } = await createFixture()
  const { headers } = customer
  const current = await app.inject({ url: '/auth/me', headers })
  expect(current.json()).toMatchObject({ phone: null, birthDate: null })
  const booking = await app.inject({
    method: 'POST',
    url: `/arenas/${arena.id}/bookings`,
    headers,
    payload: {
      courtId: court.id,
      startsAt: `${nextWeek}T18:00:00Z`,
      endsAt: `${nextWeek}T19:00:00Z`,
    },
  })
  expect(booking.statusCode).toBe(201)

  const change = (payload: object, auth = true) =>
    app.inject({ method: 'PATCH', url: '/auth/me', headers: auth ? headers : {}, payload })
  expect((await change({ phone: '11 3456-7890' }, false)).statusCode).toBe(401)
  for (const payload of [{}, { phone: null }, { phone: '123' }, { birthDate: null }]) {
    expect((await change(payload)).statusCode).toBe(400)
  }
  const changed = await change({ phone: '11 3456-7890' })
  expect(changed.statusCode).toBe(200)
  expect(changed.json().phone).toBe('+551134567890')
  expect((await app.inject({ url: '/auth/me', headers })).json().phone).toBe('+551134567890')
  // Um campo não apaga o outro.
  const born = await change({ birthDate: '2015-08-10' })
  expect(born.json()).toMatchObject({ phone: '+551134567890', birthDate: '2015-08-10' })
  expect((await app.inject({ url: '/auth/me', headers })).json().birthDate).toBe('2015-08-10')
  // Só a conta de quem pediu muda.
  expect(await db.$count(users, eq(users.phone, '+551134567890'))).toBe(1)
  expect(await db.$count(users, eq(users.birthDate, '2015-08-10'))).toBe(1)
})
