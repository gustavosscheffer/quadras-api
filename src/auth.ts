import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { and, eq, gt, isNotNull, lt, sql } from 'drizzle-orm'
import type { FastifyRequest } from 'fastify'
import type { Db } from './db/client.ts'
import { arenaMembers, arenas, type memberRole, sessions, users } from './db/schema.ts'
import { AppError } from './errors.ts'

export type Role = (typeof memberRole.enumValues)[number]

const SESSION_DAYS = 30

/** Marca a rota com cadeado no /docs. Quem exige o login é `authenticate`. */
export const bearerAuth = [{ bearerAuth: [] }]

// Senhas ------------------------------------------------------------------

const scryptAsync = promisify<string, Buffer, number, object, Buffer>(scrypt)
const KEY_LENGTH = 32

function derive(password: string, salt: Buffer, N: number, r: number, p: number) {
  // O limite padrão de memória do Node (32 MB) não comporta estes parâmetros.
  return scryptAsync(password, salt, KEY_LENGTH, { N, r, p, maxmem: 256 * N * r })
}

/** Os parâmetros vão junto do hash, para poderem mudar sem invalidar senhas antigas. */
export async function hashPassword(password: string): Promise<string> {
  const [N, r, p] = [2 ** 15, 8, 3]
  const salt = randomBytes(16)
  const key = await derive(password, salt, N, r, p)
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$')
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, key] = stored.split('$')
  if (scheme !== 'scrypt' || !salt || !key) return false
  const expected = Buffer.from(key, 'base64')
  const actual = await derive(
    password,
    Buffer.from(salt, 'base64'),
    Number(N),
    Number(r),
    Number(p),
  )
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// Sessões -----------------------------------------------------------------

// O token é aleatório e longo, então um hash rápido basta (ao contrário da senha).
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export async function createSession(db: Pick<Db, 'insert' | 'delete'>, userId: number) {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000)
  await db
    .delete(sessions)
    .where(and(eq(sessions.userId, userId), lt(sessions.expiresAt, sql`now()`)))
  await db.insert(sessions).values({ tokenHash: hashToken(token), userId, expiresAt })
  return { token, expiresAt: expiresAt.toISOString() }
}

/**
 * Devolve quem está logado, ou responde 401. Conta sem e-mail confirmado recebe 403,
 * a não ser nas rotas que ela precisa usar para confirmar.
 */
export async function authenticate(
  db: Db,
  request: FastifyRequest,
  { allowUnverified = false } = {},
) {
  const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1]
  if (token) {
    const [found] = await db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        phone: users.phone,
        emailVerified: isNotNull(users.emailVerifiedAt).mapWith(Boolean),
        platformAdmin: users.platformAdmin,
        tokenHash: sessions.tokenHash,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, hashToken(token)), gt(sessions.expiresAt, sql`now()`)))
    if (found && !found.emailVerified && !allowUnverified) {
      throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Confirme seu e-mail para continuar.')
    }
    if (found) return found
  }
  throw new AppError(401, 'UNAUTHENTICATED', 'Entre na sua conta para continuar.')
}

// Permissões por arena ----------------------------------------------------

/**
 * Papel da pessoa na equipe da arena, ou `null` se ela não faz parte. Para quem é de
 * fora, uma arena não aprovada responde como se não existisse. `allowSuspended` é para as
 * rotas em que o cliente cuida das reservas que já tinha quando a arena foi suspensa.
 */
export async function findRole(
  db: Db,
  arenaId: number,
  userId: number,
  { allowSuspended = false } = {},
): Promise<Role | null> {
  const [row] = await db
    .select({ role: arenaMembers.role, status: arenas.status })
    .from(arenas)
    .leftJoin(
      arenaMembers,
      and(eq(arenaMembers.arenaId, arenas.id), eq(arenaMembers.userId, userId)),
    )
    .where(eq(arenas.id, arenaId))
  if (!row) throw arenaNotFound()
  const isOpen = row.status === 'approved' || (allowSuspended && row.status === 'suspended')
  if (row.role === null && !isOpen) throw arenaNotFound()
  return row.role
}

/**
 * Toda rota pública de arena começa por aqui. A arena que não foi aprovada só aparece
 * para a equipe dela e para os administradores da plataforma.
 */
export async function assertArenaVisible(db: Db, request: FastifyRequest, arenaId: number) {
  const [arena] = await db
    .select({ status: arenas.status })
    .from(arenas)
    .where(eq(arenas.id, arenaId))
  if (!arena) throw arenaNotFound()
  if (arena.status === 'approved') return
  if (!request.headers.authorization) throw arenaNotFound()
  const user = await authenticate(db, request, { allowUnverified: true })
  // `findRole` responde 404 para quem não é da equipe.
  if (!user.platformAdmin) await findRole(db, arenaId, user.id)
}

/** Para rotas públicas, em que não ser da equipe é normal. */
export async function isStaff(db: Db, arenaId: number, userId: number) {
  const isMember = and(eq(arenaMembers.arenaId, arenaId), eq(arenaMembers.userId, userId))
  return (await db.$count(arenaMembers, isMember)) > 0
}

export async function assertRole(db: Db, arenaId: number, userId: number, allowed: Role[]) {
  const role = await findRole(db, arenaId, userId)
  if (!role || !allowed.includes(role)) throw forbidden()
}

/** Autentica e exige um administrador da plataforma, que não depende de arena. */
export async function authenticateAdmin(db: Db, request: FastifyRequest) {
  const user = await authenticate(db, request)
  if (!user.platformAdmin) throw forbidden()
  return user
}

export const arenaNotFound = () => new AppError(404, 'ARENA_NOT_FOUND', 'Arena não encontrada.')

export const forbidden = () =>
  new AppError(403, 'FORBIDDEN', 'Você não tem permissão para fazer isso.')
