// Tabelas que o código já usa. A estrutura completa do banco (constraints, FKs
// compostas e demais tabelas) está nas migrations em SQL, dentro de /drizzle.
// Ao começar um módulo novo, declare aqui as tabelas dele.
import {
  bigint,
  boolean,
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
  platformAdmin: boolean('platform_admin').notNull().default(false),
  bookingReminders: boolean('booking_reminders').notNull().default(true),
})

export const emailCodePurpose = pgEnum('email_code_purpose', ['verify_email', 'reset_password'])

export const emailCodes = pgTable(
  'email_codes',
  {
    userId: bigint('user_id', { mode: 'number' }).notNull(),
    purpose: emailCodePurpose().notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: smallint().notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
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
