import { z } from 'zod'
import { recurringLimits } from '../bookings/limits.ts'
import { bookingSchema, createBookingSchema } from '../bookings/schemas.ts'

const { minWeeks, maxWeeks } = recurringLimits
const id = z.coerce.number().int().positive()

export const recurringBookingParamsSchema = z.object({ arenaId: id, recurringBookingId: id })

/** `startsAt` e `endsAt` são os da primeira semana. */
export const createRecurringBookingSchema = createBookingSchema.safeExtend({
  weeks: z.number().int().min(minWeeks).max(maxWeeks).describe('Quantas semanas, com a primeira'),
  customerEmail: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email())
    .optional()
    .describe('Conta do cliente. Sem ele, a reserva fica no nome de quem está logado'),
})

export const recurringBookingSchema = z.object({
  id: z.number(),
  courtId: z.number(),
  customerName: z.string(),
  startsAt: z.iso.datetime().describe('Início da primeira semana'),
  endsAt: z.iso.datetime().describe('Fim da primeira semana'),
  weeks: z.number().int(),
})

export const recurringBookingDetailSchema = recurringBookingSchema.extend({
  bookings: z.array(bookingSchema).describe('Uma por semana, inclusive as canceladas'),
})

export const createdRecurringBookingSchema = recurringBookingDetailSchema.extend({
  skipped: z
    .array(z.object({ startsAt: z.iso.datetime(), endsAt: z.iso.datetime() }))
    .describe('Semanas que ficaram de fora porque o horário já estava ocupado'),
})

export const canceledRecurringBookingSchema = z.object({
  canceled: z.array(bookingSchema),
  kept: z.array(bookingSchema).describe('Semanas que o cliente não pode mais cancelar pelo prazo'),
})
