import { z } from 'zod'
import { enrollmentPlan, enrollmentStatus } from '../../db/schema.ts'
import { startTimeSchema, weekdaySchema } from '../../weekly.ts'
import { bookingLimits, recurringLimits } from '../bookings/limits.ts'
import { classSessionSchema } from '../class-sessions/schemas.ts'

const id = z.coerce.number().int().positive()
export const arenaParamsSchema = z.object({ arenaId: id })
export const groupParamsSchema = arenaParamsSchema.extend({ classGroupId: id })
export const enrollmentParamsSchema = groupParamsSchema.extend({ enrollmentId: id })

const level = z.number().int().min(1).max(5)

const editableFields = z.object({
  name: z.string().trim().min(1).max(100),
  teacherId: z.number().int().positive(),
  minLevel: level.describe('Nível mínimo: 1 é iniciante e 5, avançado'),
  maxLevel: level,
  capacity: z.number().int().min(1).max(100).describe('Quantos alunos cabem'),
})

export const createGroupSchema = editableFields
  .extend({
    courtId: z.number().int().positive(),
    sportId: z.number().int().positive().max(32_767).describe('Da lista em `GET /sports`'),
    weekday: weekdaySchema,
    startsAt: startTimeSchema,
    durationMinutes: z
      .number()
      .int()
      .min(bookingLimits.minMinutes)
      .max(bookingLimits.maxMinutes)
      .default(60),
  })
  .refine((group) => group.maxLevel >= group.minLevel, {
    path: ['maxLevel'],
    message: 'O nível máximo não pode ser menor que o mínimo.',
  })

export const updateGroupSchema = editableFields
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Mande pelo menos um campo.')

export const groupSchema = z.object({
  id: z.number(),
  name: z.string(),
  teacher: z.object({ id: z.number(), name: z.string() }),
  court: z.object({ id: z.number(), name: z.string() }),
  sport: z.object({ id: z.number(), name: z.string() }),
  minLevel: z.number(),
  maxLevel: z.number(),
  capacity: z.number(),
  enrolled: z.number().describe('Matrículas ativas e pausadas, que são as que ocupam vaga'),
  weekday: z.number().describe('0 = domingo, 6 = sábado'),
  startsAt: z.string(),
  durationMinutes: z.number(),
  active: z.boolean().describe('`false` para turma encerrada'),
  scheduledUntil: z.iso
    .datetime()
    .nullable()
    .describe('Início da última aula agendada. Vazio se não há aula pela frente'),
})

export const enrollmentSchema = z.object({
  id: z.number(),
  student: z.object({ id: z.number(), name: z.string() }),
  plan: z.enum(enrollmentPlan.enumValues).optional().describe('Só para a equipe'),
  status: z.enum(enrollmentStatus.enumValues),
  startedOn: z.iso.date(),
  endedOn: z.iso.date().nullable(),
})

export const groupDetailSchema = groupSchema.extend({
  enrollments: z.array(enrollmentSchema).describe('Sem as encerradas'),
})

export const createEnrollmentSchema = z.object({
  studentId: z.number().int().positive(),
  plan: z
    .enum(enrollmentPlan.enumValues)
    .default('monthly')
    .describe('Mensal, pacote ou avulso. Por enquanto é só uma anotação'),
})

export const scheduleSchema = z.object({
  startsOn: z.iso
    .date()
    .refine(
      (day) => Date.parse(day) <= Date.now() + 366 * 24 * 60 * 60 * 1000,
      'Agende com no máximo um ano de antecedência.',
    )
    .optional()
    .describe('A partir de que dia. Sem ele, continua depois da última aula agendada'),
  weeks: z
    .number()
    .int()
    .min(1)
    .max(recurringLimits.maxWeeks)
    .describe('Quantas aulas, uma por semana'),
})

export const skippedReason = z.enum(['already_scheduled', 'court_busy', 'teacher_busy'])

export const scheduledSchema = z.object({
  scheduled: z.array(classSessionSchema),
  skipped: z
    .array(
      z.object({ startsAt: z.iso.datetime(), endsAt: z.iso.datetime(), reason: skippedReason }),
    )
    .describe('Datas que ficaram de fora, com o motivo'),
})
