// Contrato da API de reservas. Os testes em test/bookings.test.ts seguem estes formatos.
import { z } from 'zod'
import { bookingKind, bookingStatus } from '../../db/schema.ts'
import { bookingLimits } from './limits.ts'

const id = z.coerce.number().int().positive()
const dateTime = z.iso.datetime({ offset: true }) // exige fuso: 2027-01-05T18:00:00-03:00

export const arenaParamsSchema = z.object({ arenaId: id })
export const bookingParamsSchema = z.object({ arenaId: id, bookingId: id })

export const createBookingSchema = z
  .object({ courtId: z.number().int().positive(), startsAt: dateTime, endsAt: dateTime })
  .refine((b) => new Date(b.endsAt) > new Date(b.startsAt), {
    path: ['endsAt'],
    message: 'O fim precisa ser depois do início.',
    abort: true,
  })
  .refine(
    (b) => {
      const minutes = (Date.parse(b.endsAt) - Date.parse(b.startsAt)) / 60_000
      return minutes >= bookingLimits.minMinutes && minutes <= bookingLimits.maxMinutes
    },
    {
      path: ['endsAt'],
      message: `A reserva precisa ter de ${bookingLimits.minMinutes} a ${bookingLimits.maxMinutes} minutos.`,
    },
  )

export const listBookingsQuerySchema = z
  .object({ from: dateTime, to: dateTime, courtId: id.optional() })
  .refine((q) => new Date(q.to) > new Date(q.from), {
    path: ['to'],
    message: 'O fim precisa ser depois do início.',
  })

export const bookingSchema = z.object({
  id: z.number(),
  courtId: z.number(),
  kind: z.enum(bookingKind.enumValues).describe('`rental` é a reserva de um cliente'),
  status: z.enum(bookingStatus.enumValues),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  priceCents: z.number().int(),
})

export const contactSchema = z.object({
  name: z.string(),
  phone: z
    .string()
    .nullable()
    .describe(
      'Vazio se a conta não tem telefone, ou se a pessoa só tem reservas fixas criadas pela equipe',
    ),
})
