-- Reserva fixa: o mesmo horário toda semana. Aqui fica só a série; cada semana é uma linha em
-- bookings, e é lá que o horário é ocupado, cobrado e cancelado.
CREATE TABLE recurring_bookings (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id     bigint    NOT NULL,
  court_id     bigint    NOT NULL,
  booked_by    bigint    NOT NULL REFERENCES users,
  created_by   bigint    NOT NULL REFERENCES users,
  first_period tstzrange NOT NULL,
  weeks        smallint  NOT NULL CHECK (weeks >= 2),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (court_id, arena_id) REFERENCES courts (id, arena_id),
  UNIQUE (id, arena_id)            -- alvo da FK composta
);
CREATE INDEX recurring_bookings_arena_idx ON recurring_bookings (arena_id);

-- Vazio nas reservas avulsas.
ALTER TABLE bookings ADD COLUMN recurring_booking_id bigint;
ALTER TABLE bookings ADD CONSTRAINT bookings_recurring_booking_fkey
  FOREIGN KEY (recurring_booking_id, arena_id) REFERENCES recurring_bookings (id, arena_id);
CREATE INDEX bookings_recurring_booking_idx ON bookings (recurring_booking_id)
  WHERE recurring_booking_id IS NOT NULL;
