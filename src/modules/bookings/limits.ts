// Limites de reserva, iguais em todas as arenas. Para mudar uma regra, mude o número aqui.
export const bookingLimits = {
  minMinutes: 30,
  maxMinutes: 180,
  /** Antecedência máxima do cliente. A equipe da arena não tem esse limite. */
  maxDaysAhead: 30,
  /** Reservas do cliente na arena que ainda não terminaram. A equipe não tem esse limite. */
  maxActivePerCustomer: 3,
}

/** Quantas semanas uma reserva fixa pode ter. Só a equipe cria. */
export const recurringLimits = { minWeeks: 2, maxWeeks: 26 }

/** De quantos em quantos minutos a lista de horários livres sugere um início. */
export const slotStepMinutes = 30
