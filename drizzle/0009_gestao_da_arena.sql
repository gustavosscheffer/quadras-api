-- Suspensão: o administrador da plataforma tira do ar uma arena já aprovada. Como a situação deixa
-- de ser 'approved', tudo que só mostra ou aceita arena aprovada já a esconde.
ALTER TYPE arena_status ADD VALUE 'suspended';
ALTER TYPE notification_kind ADD VALUE 'arena_suspended';
ALTER TYPE notification_kind ADD VALUE 'arena_reactivated';

ALTER TABLE arenas ADD COLUMN suspended_by bigint REFERENCES users;
ALTER TABLE arenas ADD COLUMN suspended_at timestamptz;
ALTER TABLE arenas ADD COLUMN suspension_reason text;
-- O valor novo do enum não pode ser usado nesta transação. A comparação como texto pode.
ALTER TABLE arenas ADD CONSTRAINT arenas_suspension_matches_status CHECK (
  (status::text = 'suspended') = (suspension_reason IS NOT NULL)
  AND (suspension_reason IS NULL) = (suspended_at IS NULL)
);

-- O que está ocupando a quadra, em bloqueio e torneio. Vazio nas locações.
ALTER TABLE bookings ADD COLUMN title text;

-- "Minhas reservas" e os limites por cliente.
CREATE INDEX bookings_booked_by_idx ON bookings (booked_by);
-- Lista de cancelamentos da arena, do mais novo para o mais antigo.
CREATE INDEX bookings_canceled_idx ON bookings (arena_id, canceled_at DESC NULLS LAST, id DESC)
  WHERE status = 'canceled';
