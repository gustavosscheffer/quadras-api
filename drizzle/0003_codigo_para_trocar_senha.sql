-- Os códigos por e-mail passam a servir também para trocar a senha. Continua valendo
-- um código em aberto por conta, agora para cada finalidade.
CREATE TYPE email_code_purpose AS ENUM ('verify_email', 'reset_password');

ALTER TABLE email_codes ADD COLUMN purpose email_code_purpose NOT NULL DEFAULT 'verify_email';
ALTER TABLE email_codes ALTER COLUMN purpose DROP DEFAULT;
ALTER TABLE email_codes DROP CONSTRAINT email_codes_pkey;
ALTER TABLE email_codes ADD PRIMARY KEY (user_id, purpose);
