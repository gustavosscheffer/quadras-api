import { eq, inArray, lt, sql } from 'drizzle-orm'
import type { Db } from './db/client.ts'
import { rateLimits } from './db/schema.ts'
import { AppError } from './errors.ts'

type Limit = { key: string; max: number; minutes: number }

/**
 * Conta uma tentativa e responde 429 se passou do limite. Conta antes de fazer o
 * trabalho, porque contar depois deixaria passar várias tentativas simultâneas.
 */
export async function hitRateLimit(db: Db, { key, max, minutes }: Limit) {
  await deleteExpired(db)

  const expired = sql`${rateLimits.resetsAt} <= now()`
  const resetsAt = sql`now() + make_interval(mins => ${minutes})`
  const [row] = await db
    .insert(rateLimits)
    .values({ key, hits: 1, resetsAt })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        hits: sql`CASE WHEN ${expired} THEN 1 ELSE ${rateLimits.hits} + 1 END`,
        resetsAt: sql`CASE WHEN ${expired} THEN ${resetsAt} ELSE ${rateLimits.resetsAt} END`,
      },
    })
    .returning()
  if (!row) throw new Error('INSERT não devolveu o contador')

  if (row.hits > max) {
    const seconds = Math.max(1, Math.ceil((row.resetsAt.getTime() - Date.now()) / 1000))
    throw new AppError(
      429,
      'TOO_MANY_ATTEMPTS',
      `Muitas tentativas. Tente de novo em ${Math.ceil(seconds / 60)} min.`,
      { 'retry-after': String(seconds) },
    )
  }
}

/** Devolve a tentativa, para que só as que falham gastem o limite. */
export async function refundRateLimit(db: Db, key: string) {
  await db
    .update(rateLimits)
    .set({ hits: sql`greatest(${rateLimits.hits} - 1, 0)` })
    .where(eq(rateLimits.key, key))
}

async function deleteExpired(db: Db) {
  // SKIP LOCKED: duas limpezas simultâneas não esperam uma pela outra.
  const expired = db
    .select({ key: rateLimits.key })
    .from(rateLimits)
    .where(lt(rateLimits.resetsAt, sql`now()`))
    .limit(100)
    .for('update', { skipLocked: true })
  await db.delete(rateLimits).where(inArray(rateLimits.key, expired))
}
