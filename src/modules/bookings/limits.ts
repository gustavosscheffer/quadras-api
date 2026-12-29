// Limites de reserva, iguais em todas as arenas. Para mudar uma regra, mude o número aqui.
export const bookingLimits = {
  minMinutes: 30,
  maxMinutes: 180,
  /** Antecedência máxima do cliente. A equipe da arena não tem esse limite. */
  maxDaysAhead: 30,
  /** Reservas do cliente na arena que ainda não terminaram. A equipe não tem esse limite. */
  maxActivePerCustomer: 3,
}
