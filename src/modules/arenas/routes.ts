import { and, asc, eq, type SQLWrapper, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { arenaNotFound, assertRole, authenticate, bearerAuth } from '../../auth.ts'
import { cpfOrCnpj, phone, state } from '../../contact.ts'
import type { Db } from '../../db/client.ts'
import { violatesConstraint } from '../../db/errors.ts'
import { arenaMembers, arenaStatus, arenas } from '../../db/schema.ts'
import { AppError } from '../../errors.ts'
import { hitRateLimit } from '../../rate-limit.ts'
import { notifyArenaSubmitted } from '../notifications/notify.ts'

// Só nomes de região: em fusos como "+03:00", o Postgres inverte o sinal.
const timezones = new Set(Intl.supportedValuesOf('timeZone'))

const PAGE_SIZE = 50

const paramsSchema = z.object({ arenaId: z.coerce.number().int().positive() })

const registrationSchema = z.object({
  address: z.string().trim().min(1).max(200).describe('Rua, número, complemento e bairro'),
  city: z.string().trim().min(1).max(100),
  state,
  phone: phone.describe(`${phone.description}. Aparece para todos na lista de arenas`),
  document: cpfOrCnpj,
})

/**
 * Dados de cadastro como saem nas respostas, vazios nas arenas criadas antes de eles serem
 * pedidos. Têm o documento: só para o dono e para o administrador da plataforma.
 */
export const registrationResponse = z.object({
  address: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  phone: z.string().nullable(),
  document: z.string().nullable().describe('CPF (11 dígitos) ou CNPJ (14), sem pontuação'),
})

const createArenaSchema = registrationSchema.extend({
  name: z.string().trim().min(1).max(100),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(3)
    .max(60)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    .describe('Nome curto e único, para o endereço da arena: letras sem acento, números e hífen'),
  timezone: z
    .string()
    .refine((name) => timezones.has(name), 'Fuso desconhecido.')
    .default('America/Sao_Paulo'),
})

const arenaSchema = registrationResponse.extend({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  timezone: z.string(),
  status: z.enum(arenaStatus.enumValues),
})

/** O que qualquer pessoa vê de uma arena aprovada. O documento nunca entra aqui. */
const publicArenaSchema = arenaSchema.omit({ status: true, document: true })

const listQuerySchema = z.object({
  name: z.string().trim().min(1).max(100).optional().describe('Parte do nome da arena'),
  city: z.string().trim().min(1).max(100).optional().describe('Nome completo da cidade'),
  state: state.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
})

export async function arenaRoutes(instance: FastifyInstance, { db }: { db: Db }) {
  const app = instance.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/',
    {
      schema: {
        tags: ['Arenas'],
        summary: 'Lista as arenas aprovadas, em ordem alfabética',
        description: `Não precisa de login. Nome e cidade ignoram acentos e maiúsculas. Cada página tem até ${PAGE_SIZE} arenas, e uma página vazia indica o fim. Com o \`id\`, veja as quadras em \`/arenas/:arenaId/courts\` e os horários em \`/arenas/:arenaId/free-slots\`.`,
        querystring: listQuerySchema,
        response: { 200: z.array(publicArenaSchema) },
      },
    },
    async (request) => {
      const { name, city, state, page } = request.query
      return db
        .select({
          id: arenas.id,
          name: arenas.name,
          slug: arenas.slug,
          timezone: arenas.timezone,
          address: arenas.address,
          city: arenas.city,
          state: arenas.state,
          phone: arenas.phone,
        })
        .from(arenas)
        .where(
          and(
            eq(arenas.status, 'approved'),
            name ? sql`strpos(${plain(arenas.name)}, ${plain(name)}) > 0` : undefined,
            city ? sql`${plain(arenas.city)} = ${plain(city)}` : undefined,
            state ? eq(arenas.state, state) : undefined,
          ),
        )
        .orderBy(asc(plain(arenas.name)), asc(arenas.id))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE)
    },
  )

  app.post(
    '/',
    {
      schema: {
        tags: ['Arenas'],
        summary: 'Cria uma arena, que fica pendente até ser aprovada',
        description:
          'Quem cria vira dono e já pode configurar tudo. Até a aprovação, a arena não aparece para os clientes nem recebe reservas. O andamento sai em `GET /auth/me`.',
        security: bearerAuth,
        body: createArenaSchema,
        response: { 201: arenaSchema },
      },
    },
    async (request, reply) => {
      const user = await authenticate(db, request)
      // Cada arena criada é trabalho para quem aprova.
      await hitRateLimit(db, { key: `arena:user:${user.id}`, max: 10, minutes: 24 * 60 })

      try {
        const created = await db.transaction(async (tx) => {
          const [arena] = await tx
            .insert(arenas)
            .values({ ...request.body, createdBy: user.id })
            .returning()
          if (!arena) throw new Error('INSERT não devolveu a arena')
          await tx
            .insert(arenaMembers)
            .values({ arenaId: arena.id, userId: user.id, role: 'owner' })
          await notifyArenaSubmitted(tx, arena)
          return arena
        })
        return reply.status(201).send(created)
      } catch (error) {
        if (violatesConstraint(error, 'arenas_slug_key')) {
          throw new AppError(409, 'ARENA_SLUG_TAKEN', 'Já existe uma arena com esse slug.')
        }
        throw error
      }
    },
  )

  app.get(
    '/:arenaId/registration',
    {
      schema: {
        tags: ['Arenas'],
        summary: 'Mostra os dados de cadastro da arena (dono)',
        security: bearerAuth,
        params: paramsSchema,
        response: { 200: registrationResponse },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner'])
      const [arena] = await db.select().from(arenas).where(eq(arenas.id, arenaId))
      if (!arena) throw arenaNotFound()
      return arena
    },
  )

  app.patch(
    '/:arenaId/registration',
    {
      schema: {
        tags: ['Arenas'],
        summary: 'Preenche ou corrige os dados de cadastro da arena (dono)',
        description:
          'Mande só o que mudou. Corrigir uma arena recusada a devolve para a fila de aprovação. Depois da aprovação, o CPF ou CNPJ já preenchido não muda.',
        security: bearerAuth,
        params: paramsSchema,
        body: registrationSchema
          .partial()
          .refine((body) => Object.keys(body).length > 0, 'Mande pelo menos um campo.'),
        response: { 200: registrationResponse },
      },
    },
    async (request) => {
      const { arenaId } = request.params
      const user = await authenticate(db, request)
      await assertRole(db, arenaId, user.id, ['owner'])
      return updateRegistration(db, arenaId, request.body)
    },
  )
}

/** Texto sem acento e em minúsculas, para "sao paulo" encontrar "São Paulo". */
function plain(text: SQLWrapper | string) {
  return sql`lower(regexp_replace(normalize(${text}::text, NFD), '[\\u0300-\\u036f]', '', 'g'))`
}

type Registration = z.infer<typeof registrationSchema>

async function updateRegistration(db: Db, arenaId: number, changes: Partial<Registration>) {
  return db.transaction(async (tx) => {
    // Com a linha travada, o documento não muda no meio de uma aprovação.
    const [arena] = await tx
      .select()
      .from(arenas)
      .where(eq(arenas.id, arenaId))
      .for('no key update')
    if (!arena) throw arenaNotFound()

    // Trocar de responsável depois da aprovação esvaziaria o que o administrador conferiu.
    const changesDocument =
      changes.document !== undefined &&
      arena.document !== null &&
      changes.document !== arena.document
    const wasApproved = arena.status === 'approved' || arena.status === 'suspended'
    if (wasApproved && changesDocument) {
      throw new AppError(
        409,
        'ARENA_DOCUMENT_LOCKED',
        'O CPF ou CNPJ não pode mudar depois que a arena foi aprovada.',
      )
    }

    const backToQueue = {
      status: 'pending',
      rejectionReason: null,
      reviewedBy: null,
      reviewedAt: null,
    } as const
    const [updated] = await tx
      .update(arenas)
      .set({ ...changes, ...(arena.status === 'rejected' && backToQueue) })
      .where(eq(arenas.id, arenaId))
      .returning()
    if (!updated) throw new Error('UPDATE não devolveu a arena')
    if (arena.status === 'rejected') await notifyArenaSubmitted(tx, updated)
    return updated
  })
}
