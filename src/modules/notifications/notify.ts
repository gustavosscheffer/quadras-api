// Grava os avisos. Chame sempre com o `tx` da mudança: se ela falhar, o aviso some junto, e se
// ela der certo, o aviso não se perde. O envio por e-mail fica em send.ts.
import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { Db } from '../../db/client.ts'
import type { Period } from '../../db/period.ts'
import {
  type accessInvitations,
  arenaMembers,
  arenas,
  type bookings,
  type classGroups,
  courts,
  notifications,
  type recurringBookings,
  users,
} from '../../db/schema.ts'

type Tx = Pick<Db, 'select' | 'insert'>
type Arena = typeof arenas.$inferSelect
type Booking = typeof bookings.$inferSelect
type Series = typeof recurringBookings.$inferSelect
type Notice = Omit<typeof notifications.$inferInsert, 'userId'>
/** Quem fez a mudança. Ninguém é avisado do que ele mesmo cancelou. */
type Actor = { id: number; name: string; isStaff: boolean }

export async function notifyBookingCreated(tx: Tx, booking: Booking) {
  if (booking.bookedBy === null) return
  const place = await findPlace(tx, booking)
  await insertNotices(tx, [booking.bookedBy], {
    kind: 'booking_created',
    title: `Reserva confirmada: ${place.arena}`,
    body: `${place.court}, ${formatWhen(booking.period, place.timezone)}.\nValor: ${formatMoney(booking.priceCents)}.`,
    arenaId: booking.arenaId,
    bookingId: booking.id,
  })
}

export async function notifyBookingCanceled(tx: Tx, booking: Booking, actor: Actor) {
  // Aula, bloqueio e torneio não são de um cliente.
  if (booking.kind !== 'rental') return
  const place = await findPlace(tx, booking)
  const when = `${place.court}, ${formatWhen(booking.period, place.timezone)}.`
  await notifyCanceled(tx, booking, actor, {
    kind: 'booking_canceled',
    title: `Reserva cancelada: ${place.arena}`,
    body: actor.isStaff
      ? `A arena cancelou a sua reserva.\n${when}`
      : `${actor.name} cancelou a reserva.\n${when}`,
    arenaId: booking.arenaId,
    bookingId: booking.id,
  })
}

export async function notifySeriesCreated(
  tx: Tx,
  series: Series,
  booked: Booking[],
  skipped: Period[],
) {
  const place = await findPlace(tx, series)
  const total = booked.reduce((sum, booking) => sum + booking.priceCents, 0)
  const lines = [
    `A arena reservou para você, toda semana: ${place.court}, ${formatHours(series.firstPeriod, place.timezone)}.`,
    `Datas (${booked.length}): ${formatDates(
      booked.map((b) => b.period),
      place.timezone,
    )}.`,
    `Valor total: ${formatMoney(total)}.`,
  ]
  if (skipped.length > 0) {
    lines.push(
      `Ficaram de fora, porque o horário já estava ocupado: ${formatDates(skipped, place.timezone)}.`,
    )
  }
  await insertNotices(tx, [series.bookedBy], {
    kind: 'recurring_booking_created',
    title: `Reserva fixa confirmada: ${place.arena}`,
    body: lines.join('\n'),
    arenaId: series.arenaId,
    recurringBookingId: series.id,
  })
}

export async function notifySeriesCanceled(
  tx: Tx,
  series: Series,
  canceled: Booking[],
  kept: Booking[],
  actor: Actor,
) {
  if (canceled.length === 0) return
  const place = await findPlace(tx, series)
  const dates = (rows: Booking[]) =>
    formatDates(
      rows.map((b) => b.period),
      place.timezone,
    )
  const lines = [
    actor.isStaff
      ? 'A arena cancelou a sua reserva fixa.'
      : `${actor.name} cancelou a reserva fixa.`,
    `${place.court}, ${formatHours(series.firstPeriod, place.timezone)}.`,
    `Datas canceladas (${canceled.length}): ${dates(canceled)}.`,
  ]
  if (kept.length > 0) lines.push(`Continuam valendo, por causa do prazo: ${dates(kept)}.`)
  await notifyCanceled(tx, series, actor, {
    kind: 'recurring_booking_canceled',
    title: `Reserva fixa cancelada: ${place.arena}`,
    body: lines.join('\n'),
    arenaId: series.arenaId,
    recurringBookingId: series.id,
  })
}

/** Também vale para a arena recusada que o dono corrigiu e voltou para a fila. */
export async function notifyArenaSubmitted(tx: Tx, arena: Arena) {
  const admins = await tx.select({ id: users.id }).from(users).where(eq(users.platformAdmin, true))
  const city = arena.city && arena.state ? ` (${arena.city}, ${arena.state})` : ''
  await insertNotices(
    tx,
    admins.map(({ id }) => id),
    {
      kind: 'arena_submitted',
      title: `Arena para aprovar: ${arena.name}`,
      body: `A arena ${arena.name}${city} espera a sua aprovação.`,
      arenaId: arena.id,
    },
  )
}

export async function notifyArenaReviewed(tx: Tx, arena: Arena) {
  const approved = arena.status === 'approved'
  await insertNotices(tx, await findOwners(tx, arena.id), {
    kind: approved ? 'arena_approved' : 'arena_rejected',
    title: `Arena ${approved ? 'aprovada' : 'recusada'}: ${arena.name}`,
    body: approved
      ? 'A arena já aparece para os clientes e pode receber reservas.'
      : `Motivo: ${arena.rejectionReason}\nCorrija os dados de cadastro para ela voltar à fila de aprovação.`,
    arenaId: arena.id,
  })
}

/** Só os donos: as reservas já feitas continuam valendo, então nada muda para os clientes. */
export async function notifyArenaSuspension(tx: Tx, arena: Arena) {
  const suspended = arena.status === 'suspended'
  await insertNotices(tx, await findOwners(tx, arena.id), {
    kind: suspended ? 'arena_suspended' : 'arena_reactivated',
    title: `Arena ${suspended ? 'suspensa' : 'reativada'}: ${arena.name}`,
    body: suspended
      ? `Motivo: ${arena.suspensionReason}\nA arena não aparece mais para os clientes nem recebe reservas novas. As que já foram feitas continuam valendo.`
      : 'A arena voltou a aparecer para os clientes e a receber reservas.',
    arenaId: arena.id,
  })
}

type ClassGroup = Pick<typeof classGroups.$inferSelect, 'arenaId' | 'courtId' | 'name'>

/** Não diz o nome do aluno: a conta pode ser do responsável ou ter sido ligada por engano. */
export async function notifyClassCanceled(
  tx: Tx,
  group: ClassGroup,
  booking: Booking,
  actor: Actor,
  userIds: number[],
) {
  const place = await findPlace(tx, booking)
  await insertNotices(tx, userIds, {
    kind: 'class_canceled',
    title: `Aula cancelada: ${place.arena}`,
    body: `${actor.isStaff ? 'A arena' : actor.name} cancelou a aula da turma ${group.name}.\n${place.court}, ${formatWhen(booking.period, place.timezone)}.`,
    arenaId: booking.arenaId,
    bookingId: booking.id,
  })
}

/** Um aviso só, e não um por aula. */
export async function notifyClassGroupEnded(
  tx: Tx,
  group: ClassGroup,
  canceled: Booking[],
  userIds: number[],
) {
  const place = await findPlace(tx, group)
  const dates = formatDates(
    canceled.map((b) => b.period),
    place.timezone,
  )
  await insertNotices(tx, userIds, {
    kind: 'class_group_ended',
    title: `Turma encerrada: ${place.arena}`,
    body: [
      `A turma ${group.name} foi encerrada.`,
      ...(canceled.length > 0 ? [`Aulas canceladas (${canceled.length}): ${dates}.`] : []),
    ].join('\n'),
    arenaId: group.arenaId,
  })
}

type AccessInvitation = Pick<typeof accessInvitations.$inferSelect, 'arenaId' | 'role'>

const roleNames: Record<AccessInvitation['role'], string> = {
  owner: 'dono',
  manager: 'gerente',
  reception: 'recepção',
  teacher: 'professor',
  student: 'aluno',
}

export async function notifyInvited(
  tx: Tx,
  invitation: AccessInvitation & { userId: number },
  { days }: { days: number },
) {
  const arena = await findArenaName(tx, invitation.arenaId)
  await insertNotices(tx, [invitation.userId], {
    kind: 'access_invitation',
    title: `Convite: ${arena}`,
    body: [
      `A arena ${arena} convidou você para entrar como ${roleNames[invitation.role]}.`,
      ...(invitation.role === 'student'
        ? ['Se aceitar, a equipe vai ver seu nome, e-mail, telefone e data de nascimento.']
        : []),
      `Responda na sua conta em até ${days} dias. Se não conhece essa arena, ignore ou recuse.`,
    ].join('\n'),
    arenaId: invitation.arenaId,
  })
}

export async function notifyInvitationAnswered(
  tx: Tx,
  invitation: AccessInvitation & { invitedBy: number },
  name: string,
  accepted: boolean,
) {
  const arena = await findArenaName(tx, invitation.arenaId)
  const answer = accepted ? 'aceitou' : 'recusou'
  await insertNotices(tx, [invitation.invitedBy], {
    kind: 'access_invitation_answered',
    title: `Convite ${accepted ? 'aceito' : 'recusado'}: ${arena}`,
    body: `${name} ${answer} o convite para entrar como ${roleNames[invitation.role]}.`,
    arenaId: invitation.arenaId,
  })
}

async function findArenaName(tx: Tx, arenaId: number) {
  const [arena] = await tx.select({ name: arenas.name }).from(arenas).where(eq(arenas.id, arenaId))
  if (!arena) throw new Error('A arena do convite não existe')
  return arena.name
}

async function findOwners(tx: Tx, arenaId: number) {
  const owners = await tx
    .select({ id: arenaMembers.userId })
    .from(arenaMembers)
    .where(and(eq(arenaMembers.arenaId, arenaId), eq(arenaMembers.role, 'owner')))
  return owners.map(({ id }) => id)
}

/** Texto do lembrete, que nasce no envio e não em uma rota. */
export const reminderNotice = (
  booking: Pick<Booking, 'id' | 'arenaId' | 'period'>,
  place: Place,
) => ({
  kind: 'booking_reminder' as const,
  title: `Seu jogo começa às ${formatTime(booking.period.start, place.timezone)}: ${place.arena}`,
  body: `${place.court}, ${formatWhen(booking.period, place.timezone)}.\n\nVocê pode desligar os lembretes na sua conta.`,
  arenaId: booking.arenaId,
  bookingId: booking.id,
})

/** Se a equipe cancelou, avisa o cliente. Se foi o cliente, avisa a equipe toda. */
async function notifyCanceled(
  tx: Tx,
  { arenaId, bookedBy }: { arenaId: number; bookedBy: number | null },
  actor: Actor,
  notice: Notice,
) {
  if (actor.isStaff) {
    if (bookedBy !== null && bookedBy !== actor.id) await insertNotices(tx, [bookedBy], notice)
    return
  }
  const team = await tx
    .select({ id: arenaMembers.userId })
    .from(arenaMembers)
    .where(eq(arenaMembers.arenaId, arenaId))
  await insertNotices(
    tx,
    team.map(({ id }) => id),
    notice,
  )
}

async function insertNotices(tx: Tx, userIds: number[], notice: Notice) {
  if (userIds.length === 0) return
  // Uma reserva antiga pode ser de uma conta excluída, que não tem mais para onde avisar.
  const recipients = await tx
    .select({ userId: users.id })
    .from(users)
    .where(and(inArray(users.id, userIds), isNull(users.deletedAt)))
  if (recipients.length === 0) return
  await tx.insert(notifications).values(recipients.map(({ userId }) => ({ ...notice, userId })))
}

type Place = { arena: string; court: string; timezone: string }

async function findPlace(tx: Tx, { courtId }: { courtId: number }): Promise<Place> {
  const [place] = await tx
    .select({ arena: arenas.name, court: courts.name, timezone: arenas.timezone })
    .from(courts)
    .innerJoin(arenas, eq(arenas.id, courts.arenaId))
    .where(eq(courts.id, courtId))
  if (!place) throw new Error('A quadra da reserva não existe')
  return place
}

// Datas no fuso da arena --------------------------------------------------

const formatTime = (date: Date, timeZone: string) =>
  date.toLocaleTimeString('pt-BR', { timeZone, hour: '2-digit', minute: '2-digit' })

const formatDate = (date: Date, timeZone: string) =>
  date.toLocaleDateString('pt-BR', { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' })

const formatDates = (periods: Period[], timeZone: string) =>
  periods
    .toSorted((a, b) => a.start.getTime() - b.start.getTime())
    .map(({ start }) => formatDate(start, timeZone))
    .join(', ')

const formatHours = ({ start, end }: Period, timeZone: string) =>
  `${start.toLocaleDateString('pt-BR', { timeZone, weekday: 'long' })}, das ${formatTime(start, timeZone)} às ${formatTime(end, timeZone)}`

/** "terça-feira, 05/01/2027, das 18:00 às 19:00" */
const formatWhen = (period: Period, timeZone: string) =>
  formatHours(period, timeZone).replace(',', `, ${formatDate(period.start, timeZone)},`)

const formatMoney = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
