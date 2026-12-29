import { z } from 'zod'
import { attendanceOrigin, attendanceStatus, sessionStatus } from '../../db/schema.ts'

const id = z.coerce.number().int().positive()
const dateTime = z.iso.datetime({ offset: true })

/** Quantos dias a agenda mostra de uma vez. */
const MAX_DAYS = 100

export const sessionParamsSchema = z.object({ arenaId: id, sessionId: id })

export const listSessionsSchema = z
  .object({
    from: dateTime,
    to: dateTime,
    classGroupId: id.optional(),
    teacherId: id.optional(),
  })
  .refine(
    ({ from, to }) => {
      const days = (Date.parse(to) - Date.parse(from)) / (24 * 60 * 60 * 1000)
      return days > 0 && days <= MAX_DAYS
    },
    { path: ['to'], message: `O fim precisa ser até ${MAX_DAYS} dias depois do início.` },
  )

export const classSessionSchema = z.object({
  id: z.number(),
  bookingId: z
    .number()
    .describe('Para cancelar a aula em `POST /arenas/{arenaId}/bookings/{bookingId}/cancel`'),
  classGroup: z.object({ id: z.number(), name: z.string() }),
  teacher: z.object({ id: z.number(), name: z.string() }),
  court: z.object({ id: z.number(), name: z.string() }),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  capacity: z.number(),
  status: z.enum(sessionStatus.enumValues).describe('`done` depois que a presença é marcada'),
})

export const sessionDetailSchema = classSessionSchema.extend({
  students: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      origin: z.enum(attendanceOrigin.enumValues),
      status: z.enum(attendanceStatus.enumValues).describe('`expected` enquanto não é marcada'),
    }),
  ),
})

export const markAttendanceSchema = z
  .array(
    z.object({ studentId: z.number().int().positive(), status: z.enum(['present', 'absent']) }),
  )
  .min(1)
  .max(200)
  .refine(
    (rows) => new Set(rows.map((r) => r.studentId)).size === rows.length,
    'Cada aluno só pode aparecer uma vez.',
  )
