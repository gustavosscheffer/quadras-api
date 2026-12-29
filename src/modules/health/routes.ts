import { sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { Db } from '../../db/client.ts'

export async function healthRoutes(app: FastifyInstance, { db }: { db: Db }) {
  app.get('/health', async () => {
    await db.execute(sql`select 1`)
    return { status: 'ok' }
  })
}
