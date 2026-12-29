import { randomInt } from 'node:crypto'
import { and, asc, eq, gt, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  authenticate,
  bearerAuth,
  createSession,
  hashPassword,
  verifyPassword,
} from '../../auth.ts'
import { birthDate, phone } from '../../contact.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import {
  arenaMembers,
  arenaStatus,
  arenas,
  type emailCodePurpose,
  emailCodes,
  memberRole,
  sessions,
  users,
} from '../../db/schema.ts'
import type { SendEmail } from '../../email.ts'
import { AppError } from '../../errors.ts'
import { hitRateLimit, refundRateLimit } from '../../rate-limit.ts'
import { deleteAccount } from './delete-account.ts'

const CODE_MINUTES = 15
const CODE_ATTEMPTS = 5

// Por IP o limite é folgado porque os clientes de uma arena dividem o mesmo Wi-Fi.
const limits = {
  signupByIp: (ip: string) => ({ key: `signup:ip:${ip}`, max: 20, minutes: 60 }),
  loginByIp: (ip: string) => ({ key: `login:ip:${ip}`, max: 20, minutes: 15 }),
  // Pega quem tenta a mesma conta a partir de vários IPs.
  loginByEmail: (email: string) => ({ key: `login:email:${email}`, max: 50, minutes: 15 }),
  // Para quem achou um aparelho logado não descobrir a senha tentando.
  passwordByUser: (userId: number) => ({ key: `password:${userId}`, max: 10, minutes: 15 }),
  codeByEmail: (email: string) => ({ key: `code:email:${email}`, max: 5, minutes: 60 }),
  resetByIp: (ip: string) => ({ key: `reset:ip:${ip}`, max: 20, minutes: 60 }),
  resetByEmail: (email: string) => ({ key: `reset:email:${email}`, max: 5, minutes: 60 }),
}

const email = z.string().trim().toLowerCase().pipe(z.email().max(254))

const newPassword = z.string().min(8).max(128)

const name = z.string().trim().min(1).max(100)

const signupSchema = z.object({
  name,
  email,
  phone,
  birthDate,
  password: newPassword,
})
const loginSchema = z.object({ email, password: z.string().min(1).max(128) })

const currentPassword = z.string().min(1).max(128).describe('A senha atual, para confirmar')

const verifyEmailSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
})

const forgotPasswordSchema = z.object({ email })
const resetPasswordSchema = z.object({
  email,
  code: z
    .string()
    .trim()
    .regex(/^\d{8}$/),
  password: newPassword,
})

const updateMeSchema = z
  .object({ name, phone, birthDate })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Mande pelo menos um campo.')

const userSchema = z.object({
  id: z.number(),
  name: z.string(),
  email: z.string(),
  phone: z.string().nullable().describe('Vazio nas contas criadas antes de ele ser pedido'),
  birthDate: z.iso.date().nullable().describe('Vazia nas contas criadas antes de ela ser pedida'),
  emailVerified: z.boolean(),
})
const sessionSchema = z.object({
  token: z.string(),
  expiresAt: z.iso.datetime(),
  user: userSchema,
})
const meSchema = userSchema.extend({
  platformAdmin: z.boolean(),
  arenas: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      role: z.enum(memberRole.enumValues),
      status: z.enum(arenaStatus.enumValues),
      rejectionReason: z.string().nullable(),
      suspensionReason: z.string().nullable(),
    }),
  ),
})

export async function authRoutes(
  instance: FastifyInstance,
  { db, sendEmail }: { db: Db; sendEmail: SendEmail },
) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  // Conferido quando o e-mail não existe, para a resposta demorar o mesmo e não
  // revelar quais e-mails têm conta.
  const unknownUserHash = await hashPassword('')

  app.post(
    '/signup',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Cria uma conta e envia o código de confirmação',
        body: signupSchema,
        response: { 201: sessionSchema },
      },
    },
    async (request, reply) => {
      const { name, email, phone, birthDate, password } = request.body
      await hitRateLimit(db, limits.signupByIp(request.ip))
      await hitRateLimit(db, limits.codeByEmail(email))
      const passwordHash = await hashPassword(password)
      const { code, ...newCode } = await generateCode('verify_email')
      try {
        const created = await db.transaction(async (tx) => {
          // Um cadastro não confirmado não segura o e-mail: o dono de verdade pode
          // recomeçar, e a senha e as sessões de quem cadastrou antes somem junto.
          await tx.delete(users).where(isUnconfirmed(email))
          const [user] = await tx
            .insert(users)
            .values({ name, email, phone, birthDate, passwordHash })
            .returning()
          if (!user) throw new Error('INSERT não devolveu a conta')
          await tx.insert(emailCodes).values({ userId: user.id, ...newCode })
          return { ...(await createSession(tx, user.id)), user: { ...user, emailVerified: false } }
        })
        // A conta já existe: se o envio falhar, a pessoa pede outro código.
        await sendEmail(codeEmail(email, code)).catch((error) => request.log.error(error))
        return reply.status(201).send(created)
      } catch (error) {
        if (violatesConstraint(error, 'users_email_key')) {
          throw emailTaken()
        }
        throw error
      }
    },
  )

  app.post(
    '/login',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Entra na conta',
        body: loginSchema,
        response: { 200: sessionSchema },
      },
    },
    async (request) => {
      const { email, password } = request.body
      const attempts = [limits.loginByIp(request.ip), limits.loginByEmail(email)]
      for (const limit of attempts) await hitRateLimit(db, limit)

      const [user] = await db
        .select()
        .from(users)
        .where(eq(sql`lower(${users.email})`, email))
      const valid = await verifyPassword(password, user?.passwordHash ?? unknownUserHash)
      if (!user || !valid) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'E-mail ou senha incorretos.')
      }
      for (const { key } of attempts) await refundRateLimit(db, key)
      return {
        ...(await createSession(db, user.id)),
        user: { ...user, emailVerified: user.emailVerifiedAt !== null },
      }
    },
  )

  app.post(
    '/verify-email',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Confirma o e-mail com o código recebido',
        // Exigir a sessão de quem se cadastrou impede que o dono do e-mail confirme,
        // sem perceber, uma conta com a senha de outra pessoa.
        security: bearerAuth,
        body: verifyEmailSchema,
        response: { 200: userSchema },
      },
    },
    async (request) => {
      const user = await authenticate(db, request, { allowUnverified: true })
      if (user.emailVerified) return user

      const codeHash = (await spendCodeAttempt(db, user.id, 'verify_email'))?.codeHash
      if (!codeHash || !(await verifyPassword(request.body.code, codeHash))) throw invalidCode()

      await db.transaction(async (tx) => {
        await tx.update(users).set({ emailVerifiedAt: sql`now()` }).where(eq(users.id, user.id))
        await tx.delete(emailCodes).where(isCode(user.id, 'verify_email'))
      })
      return { ...user, emailVerified: true }
    },
  )

  app.post(
    '/verify-email/resend',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Envia outro código de confirmação',
        security: bearerAuth,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const user = await authenticate(db, request, { allowUnverified: true })
      if (user.emailVerified) {
        throw new AppError(409, 'ALREADY_VERIFIED', 'Seu e-mail já está confirmado.')
      }
      await hitRateLimit(db, limits.codeByEmail(user.email))

      const { code, ...newCode } = await generateCode('verify_email')
      await replaceCode(db, user.id, newCode)
      await sendCode(codeEmail(user.email, code), request.log)
      return reply.status(204).send(null)
    },
  )

  app.post(
    '/password/forgot',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Envia um código para trocar a senha, se o e-mail tiver conta',
        body: forgotPasswordSchema,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const { email } = request.body
      await hitRateLimit(db, limits.resetByIp(request.ip))
      await hitRateLimit(db, limits.resetByEmail(email))

      const { code, ...newCode } = await generateCode('reset_password')
      const [user] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(sql`lower(${users.email})`, email))
      if (user) {
        await replaceCode(db, user.id, newCode)
        // Sem `await`, e com a falha só no log: a demora ou o erro do envio revelaria
        // que o e-mail tem conta.
        sendEmail(resetEmail(email, code)).catch((error) => request.log.error(error))
      }
      return reply.status(204).send(null)
    },
  )

  app.post(
    '/password/reset',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Troca a senha com o código recebido, sai dos outros aparelhos e entra na conta',
        body: resetPasswordSchema,
        response: { 200: sessionSchema },
      },
    },
    async (request) => {
      const { email, code, password } = request.body
      await hitRateLimit(db, limits.resetByIp(request.ip))

      const [found] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(sql`lower(${users.email})`, email))
      const codeHash = found && (await spendCodeAttempt(db, found.id, 'reset_password'))?.codeHash
      const valid = await verifyPassword(code, codeHash ?? unknownUserHash)
      if (!codeHash || !valid) throw invalidCode()

      const passwordHash = await hashPassword(password)
      return db.transaction(async (tx) => {
        // Apagar primeiro garante que o código só serve uma vez, mesmo com pedidos simultâneos.
        const [used] = await tx
          .delete(emailCodes)
          .where(and(isCode(found.id, 'reset_password'), eq(emailCodes.codeHash, codeHash)))
          .returning()
        if (!used) throw invalidCode()

        // Receber o código também prova que o e-mail é da pessoa.
        const [user] = await tx
          .update(users)
          .set({ passwordHash, emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())` })
          .where(eq(users.id, found.id))
          .returning()
        if (!user) throw invalidCode()
        await tx.delete(emailCodes).where(eq(emailCodes.userId, user.id))
        await tx.delete(sessions).where(eq(sessions.userId, user.id))
        return { ...(await createSession(tx, user.id)), user: { ...user, emailVerified: true } }
      })
    },
  )

  app.post(
    '/logout',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Sai da conta neste aparelho',
        security: bearerAuth,
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const { tokenHash } = await authenticate(db, request, { allowUnverified: true })
      await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash))
      return reply.status(204).send(null)
    },
  )

  app.get(
    '/me',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Mostra quem está logado e as arenas em que trabalha',
        security: bearerAuth,
        response: { 200: meSchema },
      },
    },
    async (request) => {
      const user = await authenticate(db, request, { allowUnverified: true })
      const rows = await db
        .select({
          id: arenas.id,
          name: arenas.name,
          role: arenaMembers.role,
          status: arenas.status,
          rejectionReason: arenas.rejectionReason,
          suspensionReason: arenas.suspensionReason,
        })
        .from(arenaMembers)
        .innerJoin(arenas, eq(arenas.id, arenaMembers.arenaId))
        .where(eq(arenaMembers.userId, user.id))
        .orderBy(asc(arenas.name), asc(arenas.id))
      return { ...user, arenas: rows }
    },
  )

  app.patch(
    '/me',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Preenche ou corrige o nome, o telefone e a data de nascimento',
        description: 'Mande só o que mudou. Para trocar o e-mail, use `POST /auth/email`.',
        security: bearerAuth,
        body: updateMeSchema,
        response: { 200: userSchema },
      },
    },
    async (request) => {
      const user = await authenticate(db, request, { allowUnverified: true })
      await db.update(users).set(request.body).where(eq(users.id, user.id))
      return { ...user, ...request.body }
    },
  )

  app.post(
    '/email',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Pede a troca do e-mail, com um código enviado para o novo',
        description: 'Nada muda até o código ser confirmado em `POST /auth/email/confirm`.',
        security: bearerAuth,
        body: z.object({ email, password: currentPassword }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const user = await authenticate(db, request)
      const { email, password } = request.body
      await assertPassword(db, user.id, password)
      await hitRateLimit(db, limits.codeByEmail(email))
      // Só para responder cedo. Quem garante é a constraint, na confirmação.
      const isTaken = and(eq(sql`lower(${users.email})`, email), isNotNull(users.emailVerifiedAt))
      if ((await db.$count(users, isTaken)) > 0) throw emailTaken()

      const { code, ...newCode } = await generateCode('change_email')
      await replaceCode(db, user.id, { ...newCode, newEmail: email })
      await sendCode(codeEmail(email, code), request.log)
      return reply.status(204).send(null)
    },
  )

  app.post(
    '/email/confirm',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Confirma o e-mail novo com o código recebido e sai dos outros aparelhos',
        security: bearerAuth,
        body: verifyEmailSchema,
        response: { 200: userSchema },
      },
    },
    async (request) => {
      const { tokenHash, ...user } = await authenticate(db, request)
      const found = await spendCodeAttempt(db, user.id, 'change_email')
      const valid = found && (await verifyPassword(request.body.code, found.codeHash))
      if (!valid || !found.newEmail) throw invalidCode()
      const { codeHash, newEmail } = found

      try {
        await db.transaction(async (tx) => {
          const [used] = await tx
            .delete(emailCodes)
            .where(and(isCode(user.id, 'change_email'), eq(emailCodes.codeHash, codeHash)))
            .returning()
          if (!used) throw invalidCode()
          // Como no cadastro: quem não confirmou não segura o e-mail.
          await tx.delete(users).where(isUnconfirmed(newEmail))
          await tx.update(users).set({ email: newEmail }).where(eq(users.id, user.id))
          // Um código que foi para o e-mail antigo não pode mais trocar a senha.
          await tx.delete(emailCodes).where(eq(emailCodes.userId, user.id))
          await tx
            .delete(sessions)
            .where(and(eq(sessions.userId, user.id), ne(sessions.tokenHash, tokenHash)))
        })
      } catch (error) {
        if (violatesConstraint(error, 'users_email_key')) throw emailTaken()
        throw error
      }
      await sendEmail(emailChangedEmail(user.email)).catch((error) => request.log.error(error))
      return { ...user, email: newEmail }
    },
  )

  app.post(
    '/delete',
    {
      schema: {
        tags: ['Conta'],
        summary: 'Exclui a sua conta',
        description:
          'Não tem volta. Nome, e-mail, telefone e data de nascimento são apagados, e o e-mail fica livre. Reservas e aulas antigas continuam no histórico das arenas como "Conta excluída". É recusado para quem ainda tem reserva pela frente, é o único dono de uma arena, dá aula em uma turma ou é o único administrador da plataforma.',
        security: bearerAuth,
        body: z.object({ password: currentPassword }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const user = await authenticate(db, request, { allowUnverified: true })
      await assertPassword(db, user.id, request.body.password)
      await deleteAccount(db, user.id)
      await sendEmail(accountDeletedEmail(user.email)).catch((error) => request.log.error(error))
      return reply.status(204).send(null)
    },
  )

  /** Quem espera o código precisa saber que ele não saiu. */
  async function sendCode(message: Parameters<SendEmail>[0], log: FastifyBaseLogger) {
    try {
      await sendEmail(message)
    } catch (error) {
      log.error(error)
      throw new AppError(502, 'EMAIL_NOT_SENT', 'Não foi possível enviar o e-mail. Tente de novo.')
    }
  }
}

/** Para mudanças que quem achou um aparelho logado não pode fazer. */
async function assertPassword(db: Db, userId: number, password: string) {
  const limit = limits.passwordByUser(userId)
  await hitRateLimit(db, limit)
  const [user] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
  if (!user || !(await verifyPassword(password, user.passwordHash))) {
    // 403 e não 401: a sessão continua valendo.
    throw new AppError(403, 'WRONG_PASSWORD', 'Senha incorreta.')
  }
  await refundRateLimit(db, limit.key)
}

const isUnconfirmed = (email: string) =>
  and(eq(sql`lower(${users.email})`, email), isNull(users.emailVerifiedAt))

type Purpose = (typeof emailCodePurpose.enumValues)[number]

const CODE_DIGITS: Record<Purpose, number> = {
  verify_email: 6,
  change_email: 6,
  // Mais longo porque acertar este código dá acesso à conta de outra pessoa.
  reset_password: 8,
}

/** O código é curto e fácil de testar por força bruta: guarde só um hash lento, como o da senha. */
async function generateCode(purpose: Purpose) {
  const digits = CODE_DIGITS[purpose]
  const code = String(randomInt(10 ** digits)).padStart(digits, '0')
  const expiresAt = new Date(Date.now() + CODE_MINUTES * 60 * 1000)
  return { code, purpose, codeHash: await hashPassword(code), expiresAt }
}

type NewCode = { purpose: Purpose; codeHash: string; expiresAt: Date; newEmail?: string }

async function replaceCode(db: Db, userId: number, newCode: NewCode) {
  await db
    .insert(emailCodes)
    .values({ userId, ...newCode })
    .onConflictDoUpdate({
      target: [emailCodes.userId, emailCodes.purpose],
      set: { ...newCode, attempts: 0 },
    })
}

const isCode = (userId: number, purpose: Purpose) =>
  and(eq(emailCodes.userId, userId), eq(emailCodes.purpose, purpose))

/**
 * Gasta uma tentativa e devolve o código a conferir, se ainda há código válido.
 * Gastar antes de conferir impede que pedidos simultâneos passem do limite.
 */
async function spendCodeAttempt(db: Db, userId: number, purpose: Purpose) {
  const [current] = await db
    .update(emailCodes)
    .set({ attempts: sql`${emailCodes.attempts} + 1` })
    .where(
      and(
        isCode(userId, purpose),
        lt(emailCodes.attempts, CODE_ATTEMPTS),
        gt(emailCodes.expiresAt, sql`now()`),
      ),
    )
    .returning()
  return current
}

const emailTaken = () => new AppError(409, 'EMAIL_TAKEN', 'Já existe uma conta com esse e-mail.')

const invalidCode = () =>
  new AppError(422, 'INVALID_CODE', 'Código errado ou vencido. Confira ou peça outro.')

const codeEmail = (to: string, code: string) => ({
  to,
  subject: 'Confirme seu e-mail',
  text: `Seu código de confirmação é ${code}. Ele vale por ${CODE_MINUTES} minutos.\n\nSe você não criou uma conta, ignore este e-mail.`,
})

const emailChangedEmail = (to: string) => ({
  to,
  subject: 'Seu e-mail foi trocado',
  text: 'A sua conta passou a usar outro e-mail, e este deixou de dar acesso a ela.\n\nSe não foi você, procure o administrador da plataforma o quanto antes.',
})

const accountDeletedEmail = (to: string) => ({
  to,
  subject: 'Sua conta foi excluída',
  text: 'A sua conta e os seus dados pessoais foram apagados, como você pediu. Reservas e aulas antigas ficam no histórico das arenas sem o seu nome.',
})

const resetEmail = (to: string, code: string) => ({
  to,
  subject: 'Troque sua senha',
  text: `Seu código para trocar a senha é ${code}. Ele vale por ${CODE_MINUTES} minutos.\n\nNão passe este código para ninguém. Se você não pediu para trocar a senha, ignore este e-mail.`,
})
