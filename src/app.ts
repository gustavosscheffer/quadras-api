import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import Fastify, { type FastifyError } from 'fastify'
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod'
import type { Db } from './db/client.ts'
import type { SendEmail } from './email.ts'
import { AppError } from './errors.ts'
import {
  accessInvitationRoutes,
  arenaAccessInvitationRoutes,
} from './modules/access-invitations/routes.ts'
import { adminRoutes } from './modules/admin/routes.ts'
import { arenaRoutes } from './modules/arenas/routes.ts'
import { authRoutes } from './modules/auth/routes.ts'
import { blockRoutes } from './modules/blocks/routes.ts'
import { bookingRoutes } from './modules/bookings/routes.ts'
import { cancellationPolicyRoutes } from './modules/cancellation-policy/routes.ts'
import { cancellationRoutes } from './modules/cancellations/routes.ts'
import { classGroupRoutes } from './modules/class-groups/routes.ts'
import { classSessionRoutes } from './modules/class-sessions/routes.ts'
import { courtRoutes } from './modules/courts/routes.ts'
import { freeSlotRoutes } from './modules/free-slots/routes.ts'
import { healthRoutes } from './modules/health/routes.ts'
import { learningRoutes } from './modules/learning/routes.ts'
import { memberRoutes } from './modules/members/routes.ts'
import { myBookingRoutes } from './modules/my-bookings/routes.ts'
import { notificationRoutes } from './modules/notifications/routes.ts'
import { openingHoursRoutes } from './modules/opening-hours/routes.ts'
import { priceRoutes } from './modules/prices/routes.ts'
import { recurringBookingRoutes } from './modules/recurring-bookings/routes.ts'
import { sportRoutes } from './modules/sports/routes.ts'
import { studentRoutes } from './modules/students/routes.ts'
import { teacherRoutes } from './modules/teachers/routes.ts'
import { teachingRoutes } from './modules/teaching/routes.ts'

type Options = {
  db: Db
  sendEmail: SendEmail
  logLevel: string
  trustProxy?: string
  cronSecret?: string
}

export async function buildApp({ db, sendEmail, logLevel, trustProxy, cronSecret }: Options) {
  // Sem `trustProxy` o Fastify ignora X-Forwarded-For, que qualquer cliente pode inventar.
  const app = Fastify({ logger: { level: logLevel }, trustProxy })
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ code: 'ROUTE_NOT_FOUND', message: 'Rota não encontrada.' }),
  )

  app.setErrorHandler((error: FastifyError | AppError, request, reply) => {
    if (error instanceof AppError) {
      return reply
        .status(error.status)
        .headers(error.headers)
        .send({ ...error.details, code: error.code, message: error.message })
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.status(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Dados inválidos.',
        issues: error.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      })
    }
    // Erros 4xx do próprio Fastify, como JSON malformado.
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ code: error.code, message: error.message })
    }
    request.log.error(error)
    return reply.status(500).send({ code: 'INTERNAL_ERROR', message: 'Erro interno.' })
  })

  await app.register(swagger, {
    openapi: {
      info: { title: 'Quadras API', version: '0.1.0' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    },
    transform: jsonSchemaTransform,
  })
  await app.register(swaggerUi, { routePrefix: '/docs' })

  await app.register(healthRoutes, { db })
  await app.register(authRoutes, { db, sendEmail, prefix: '/auth' })
  await app.register(notificationRoutes, { db, sendEmail, cronSecret, prefix: '/notifications' })
  await app.register(myBookingRoutes, { db, prefix: '/bookings' })
  await app.register(sportRoutes, { db, prefix: '/sports' })
  await app.register(teachingRoutes, { db, prefix: '/teaching' })
  await app.register(learningRoutes, { db, prefix: '/learning' })
  await app.register(accessInvitationRoutes, { db, prefix: '/access-invitations' })
  await app.register(adminRoutes, { db, prefix: '/admin' })
  await app.register(arenaRoutes, { db, prefix: '/arenas' })
  await app.register(arenaAccessInvitationRoutes, {
    db,
    prefix: '/arenas/:arenaId/access-invitations',
  })
  await app.register(memberRoutes, { db, prefix: '/arenas/:arenaId/members' })
  await app.register(teacherRoutes, { db, prefix: '/arenas/:arenaId/teachers' })
  await app.register(studentRoutes, { db, prefix: '/arenas/:arenaId/students' })
  await app.register(classGroupRoutes, { db, prefix: '/arenas/:arenaId/class-groups' })
  await app.register(classSessionRoutes, { db, prefix: '/arenas/:arenaId/class-sessions' })
  await app.register(openingHoursRoutes, { db, prefix: '/arenas/:arenaId/opening-hours' })
  await app.register(cancellationPolicyRoutes, {
    db,
    prefix: '/arenas/:arenaId/cancellation-policy',
  })
  await app.register(courtRoutes, { db, prefix: '/arenas/:arenaId/courts' })
  await app.register(priceRoutes, { db, prefix: '/arenas/:arenaId/courts/:courtId/prices' })
  await app.register(freeSlotRoutes, { db, prefix: '/arenas/:arenaId/free-slots' })
  await app.register(bookingRoutes, { db, prefix: '/arenas/:arenaId/bookings' })
  await app.register(cancellationRoutes, { db, prefix: '/arenas/:arenaId/cancellations' })
  await app.register(blockRoutes, { db, prefix: '/arenas/:arenaId/blocks' })
  await app.register(recurringBookingRoutes, { db, prefix: '/arenas/:arenaId/recurring-bookings' })

  return app
}
