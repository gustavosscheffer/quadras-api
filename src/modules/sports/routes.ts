import { asc } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import type { Db } from '../../db/client.ts'
import { sports } from '../../db/schema.ts'

export async function sportRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Modalidades'],
        summary: 'Lista as modalidades, com o `id` que as outras rotas pedem em `sportId`',
        response: { 200: z.array(z.object({ id: z.number(), name: z.string() })) },
      },
    },
    () => db.select().from(sports).orderBy(asc(sports.name)),
  )
}
