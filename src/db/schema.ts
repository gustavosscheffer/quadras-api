// Tabelas que o código já usa. A estrutura completa do banco (constraints, FKs
// compostas e demais tabelas) está nas migrations em SQL, dentro de /drizzle.
// Ao começar um módulo novo, declare aqui as tabelas dele.
import {
  bigint,
  boolean,
  date,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  timestamp,
} from 'drizzle-orm/pg-core'
import { period } from './period.ts'

const id = () => bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity()

export const users = pgTable('users', {
  id: id(),
  name: text().notNull(),
  email: text().notNull(),
  passwordHash: text('password_hash').notNull(),
  emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
  phone: text(),
  birthDate: date('birth_date'),
  platformAdmin: boolean('platform_admin').notNull().default(false),
  bookingReminders: boolean('booking_reminders').notNull().default(true),
  /** Preenchido, a linha só guarda o histórico: não tem mais dados pessoais nem acesso. */
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
})

export const emailCodePurpose = pgEnum('email_code_purpose', [
  'verify_email',
  'reset_password',
  'change_email',
])

export const emailCodes = pgTable(
  'email_codes',
  {
    userId: bigint('user_id', { mode: 'number' }).notNull(),
    purpose: emailCodePurpose().notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: smallint().notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    newEmail: text('new_email'),
  },
  (t) => [primaryKey({ columns: [t.userId, t.purpose] })],
)

export const rateLimits = pgTable('rate_limits', {
  key: text().primaryKey(),
  hits: integer().notNull(),
  resetsAt: timestamp('resets_at', { withTimezone: true }).notNull(),
})

export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})

export const arenaStatus = pgEnum('arena_status', ['pending', 'approved', 'rejected', 'suspended'])

export const arenas = pgTable('arenas', {
  id: id(),
  name: text().notNull(),
  slug: text().notNull(),
  timezone: text().notNull().default('America/Sao_Paulo'),
  cancellationNoticeHours: integer('cancellation_notice_hours').notNull().default(24),
  status: arenaStatus().notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: bigint('created_by', { mode: 'number' }),
  reviewedBy: bigint('reviewed_by', { mode: 'number' }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  rejectionReason: text('rejection_reason'),
  suspendedBy: bigint('suspended_by', { mode: 'number' }),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  suspensionReason: text('suspension_reason'),
  address: text(),
  city: text(),
  state: text(),
  phone: text(),
  document: text(),
})

export const memberRole = pgEnum('member_role', ['owner', 'manager', 'reception'])

export const arenaMembers = pgTable(
  'arena_members',
  {
    arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
    userId: bigint('user_id', { mode: 'number' }).notNull(),
    role: memberRole().notNull(),
  },
  (t) => [primaryKey({ columns: [t.arenaId, t.userId] })],
)

export const sports = pgTable('sports', {
  id: smallint().primaryKey().generatedAlwaysAsIdentity(),
  name: text().notNull(),
})

export const courts = pgTable('courts', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  name: text().notNull(),
  covered: boolean().notNull().default(false),
  active: boolean().notNull().default(true),
})

export const courtSports = pgTable(
  'court_sports',
  {
    courtId: bigint('court_id', { mode: 'number' }).notNull(),
    sportId: smallint('sport_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.courtId, t.sportId] })],
)

/** Um cadastro por pessoa, que vale em todas as arenas em que ela dá aula. */
export const teachers = pgTable('teachers', {
  id: id(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  bio: text(),
})

export const arenaTeachers = pgTable(
  'arena_teachers',
  {
    arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
    teacherId: bigint('teacher_id', { mode: 'number' }).notNull(),
    active: boolean().notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.arenaId, t.teacherId] })],
)

export const students = pgTable('students', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  userId: bigint('user_id', { mode: 'number' }),
  name: text().notNull(),
  phone: text(),
  acceptsInvites: boolean('accepts_invites').notNull().default(true),
  active: boolean().notNull().default(true),
})

export const accessRole = pgEnum('access_role', [...memberRole.enumValues, 'teacher', 'student'])

/** Convites abertos para entrar em uma arena. Respondido ou retirado, a linha some. */
export const accessInvitations = pgTable('access_invitations', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  role: accessRole().notNull(),
  studentId: bigint('student_id', { mode: 'number' }),
  invitedBy: bigint('invited_by', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})

export const studentLevels = pgTable(
  'student_levels',
  {
    studentId: bigint('student_id', { mode: 'number' }).notNull(),
    sportId: smallint('sport_id').notNull(),
    level: smallint().notNull(),
  },
  (t) => [primaryKey({ columns: [t.studentId, t.sportId] })],
)

export const teacherStudents = pgTable(
  'teacher_students',
  {
    arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
    teacherId: bigint('teacher_id', { mode: 'number' }).notNull(),
    studentId: bigint('student_id', { mode: 'number' }).notNull(),
    notes: text(),
    since: date().notNull(),
    endedAt: date('ended_at'),
  },
  (t) => [primaryKey({ columns: [t.teacherId, t.studentId] })],
)

export const openingHours = pgTable('opening_hours', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  weekday: smallint().notNull(),
  opensAt: time('opens_at').notNull(),
  closesAt: time('closes_at').notNull(),
})

export const priceRules = pgTable('price_rules', {
  id: id(),
  courtId: bigint('court_id', { mode: 'number' }).notNull(),
  weekday: smallint().notNull(),
  startsAt: time('starts_at').notNull(),
  endsAt: time('ends_at').notNull(),
  pricePerHourCents: integer('price_per_hour_cents').notNull(),
})

export const bookingKind = pgEnum('booking_kind', ['rental', 'class', 'block', 'tournament'])
export const bookingStatus = pgEnum('booking_status', [
  'pending',
  'confirmed',
  'canceled',
  'expired',
])

export const bookings = pgTable('bookings', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  courtId: bigint('court_id', { mode: 'number' }).notNull(),
  kind: bookingKind().notNull(),
  status: bookingStatus().notNull().default('pending'),
  period: period().notNull(),
  bookedBy: bigint('booked_by', { mode: 'number' }),
  priceCents: integer('price_cents').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  canceledBy: bigint('canceled_by', { mode: 'number' }),
  recurringBookingId: bigint('recurring_booking_id', { mode: 'number' }),
  title: text(),
})

/** Uma turma tem um dia da semana. As aulas de cada data ficam em `class_sessions`. */
export const classGroups = pgTable('class_groups', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  teacherId: bigint('teacher_id', { mode: 'number' }).notNull(),
  courtId: bigint('court_id', { mode: 'number' }).notNull(),
  sportId: smallint('sport_id').notNull(),
  name: text().notNull(),
  minLevel: smallint('min_level').notNull(),
  maxLevel: smallint('max_level').notNull(),
  capacity: smallint().notNull(),
  weekday: smallint().notNull(),
  startsAt: time('starts_at').notNull(),
  durationMinutes: smallint('duration_minutes').notNull().default(60),
  active: boolean().notNull().default(true),
})

export const enrollmentPlan = pgEnum('enrollment_plan', ['monthly', 'package', 'single'])
export const enrollmentStatus = pgEnum('enrollment_status', ['active', 'paused', 'ended'])

export const enrollments = pgTable('enrollments', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  classGroupId: bigint('class_group_id', { mode: 'number' }).notNull(),
  studentId: bigint('student_id', { mode: 'number' }).notNull(),
  plan: enrollmentPlan().notNull(),
  status: enrollmentStatus().notNull().default('active'),
  startedOn: date('started_on').notNull(),
  endedOn: date('ended_on'),
})

export const sessionStatus = pgEnum('session_status', ['scheduled', 'done', 'canceled'])

/** A aula de uma data. `sessions` são os logins. */
export const classSessions = pgTable('class_sessions', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  classGroupId: bigint('class_group_id', { mode: 'number' }).notNull(),
  teacherId: bigint('teacher_id', { mode: 'number' }).notNull(),
  bookingId: bigint('booking_id', { mode: 'number' }).notNull(),
  period: period().notNull(),
  capacity: smallint().notNull(),
  status: sessionStatus().notNull().default('scheduled'),
})

export const attendanceOrigin = pgEnum('attendance_origin', ['enrollment', 'makeup', 'invitation'])
export const attendanceStatus = pgEnum('attendance_status', [
  'expected',
  'present',
  'absent',
  'canceled',
])

export const attendances = pgTable(
  'attendances',
  {
    arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
    sessionId: bigint('session_id', { mode: 'number' }).notNull(),
    studentId: bigint('student_id', { mode: 'number' }).notNull(),
    origin: attendanceOrigin().notNull(),
    status: attendanceStatus().notNull().default('expected'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.studentId] })],
)

export const recurringBookings = pgTable('recurring_bookings', {
  id: id(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  courtId: bigint('court_id', { mode: 'number' }).notNull(),
  bookedBy: bigint('booked_by', { mode: 'number' }).notNull(),
  createdBy: bigint('created_by', { mode: 'number' }).notNull(),
  firstPeriod: period('first_period').notNull(),
  weeks: smallint().notNull(),
})

export const notificationKind = pgEnum('notification_kind', [
  'booking_created',
  'recurring_booking_created',
  'booking_canceled',
  'recurring_booking_canceled',
  'booking_reminder',
  'arena_submitted',
  'arena_approved',
  'arena_rejected',
  'arena_suspended',
  'arena_reactivated',
  'class_canceled',
  'class_group_ended',
  'access_invitation',
  'access_invitation_answered',
])

export const notifications = pgTable('notifications', {
  id: id(),
  userId: bigint('user_id', { mode: 'number' }).notNull(),
  kind: notificationKind().notNull(),
  title: text().notNull(),
  body: text().notNull(),
  arenaId: bigint('arena_id', { mode: 'number' }).notNull(),
  bookingId: bigint('booking_id', { mode: 'number' }),
  recurringBookingId: bigint('recurring_booking_id', { mode: 'number' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  readAt: timestamp('read_at', { withTimezone: true }),
  emailDueAt: timestamp('email_due_at', { withTimezone: true }).defaultNow(),
  emailAttempts: smallint('email_attempts').notNull().default(0),
  emailedAt: timestamp('emailed_at', { withTimezone: true }),
  emailError: text('email_error'),
})
