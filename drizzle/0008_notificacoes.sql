-- Avisos para as pessoas. A linha é gravada na mesma transação da mudança que ela conta, e
-- serve para duas coisas: é o item da lista de avisos da conta e a fila de envio por e-mail.
CREATE TYPE notification_kind AS ENUM (
  'booking_created', 'recurring_booking_created',
  'booking_canceled', 'recurring_booking_canceled',
  'booking_reminder',
  'arena_submitted', 'arena_approved', 'arena_rejected'
);

CREATE TABLE notifications (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id              bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  kind                 notification_kind NOT NULL,
  title                text   NOT NULL,
  body                 text   NOT NULL,
  -- Do que o aviso fala, para o aplicativo abrir a tela certa.
  arena_id             bigint NOT NULL REFERENCES arenas ON DELETE CASCADE,
  booking_id           bigint REFERENCES bookings ON DELETE CASCADE,
  recurring_booking_id bigint REFERENCES recurring_bookings ON DELETE CASCADE,
  created_at           timestamptz NOT NULL DEFAULT now(),
  read_at              timestamptz,
  -- Quando tentar o próximo envio. Vazio quando não há mais o que enviar: ou o e-mail saiu
  -- (emailed_at preenchido), ou as tentativas acabaram, ou ele perdeu o sentido.
  email_due_at         timestamptz DEFAULT now(),
  email_attempts       smallint NOT NULL DEFAULT 0,
  emailed_at           timestamptz,
  email_error          text,
  CHECK (emailed_at IS NULL OR email_due_at IS NULL)
);
CREATE INDEX notifications_user_idx ON notifications (user_id, id DESC);
CREATE INDEX notifications_email_due_idx ON notifications (email_due_at)
  WHERE email_due_at IS NOT NULL;
-- Um lembrete por reserva, mesmo com dois envios rodando ao mesmo tempo.
CREATE UNIQUE INDEX notifications_reminder_key ON notifications (booking_id)
  WHERE kind = 'booking_reminder';

-- O lembrete antes do jogo é o único aviso que a pessoa pode desligar.
ALTER TABLE users ADD COLUMN booking_reminders boolean NOT NULL DEFAULT true;
