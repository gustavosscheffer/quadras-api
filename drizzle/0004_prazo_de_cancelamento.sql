-- Até quantas horas antes do início o cliente pode cancelar. Cada arena define o seu, e 0
-- quer dizer até a hora de começar. O máximo é a antecedência com que o cliente reserva.
ALTER TABLE arenas ADD COLUMN cancellation_notice_hours integer NOT NULL DEFAULT 24
  CONSTRAINT arenas_cancellation_notice_range CHECK (cancellation_notice_hours BETWEEN 0 AND 720);

-- Quem cancelou e quando. Ficam vazios nas reservas canceladas antes desta migration.
ALTER TABLE bookings ADD COLUMN canceled_at timestamptz;
ALTER TABLE bookings ADD COLUMN canceled_by bigint REFERENCES users;
ALTER TABLE bookings ADD CONSTRAINT bookings_cancellation_matches_status
  CHECK (status = 'canceled' OR (canceled_at IS NULL AND canceled_by IS NULL));
