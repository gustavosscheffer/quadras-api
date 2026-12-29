-- Tudo aceita NULL porque as contas e arenas que já existem não têm esses dados. Nas novas,
-- quem exige o preenchimento é a API.

-- Telefones ficam em formato internacional, só com dígitos depois do +.
ALTER TABLE users ADD COLUMN phone text
  CONSTRAINT users_phone_format CHECK (phone ~ '^\+[1-9][0-9]{7,14}$');

ALTER TABLE arenas ADD COLUMN address text;
ALTER TABLE arenas ADD COLUMN city text;
ALTER TABLE arenas ADD COLUMN state text
  CONSTRAINT arenas_state_format CHECK (state ~ '^[A-Z]{2}$');
ALTER TABLE arenas ADD COLUMN phone text
  CONSTRAINT arenas_phone_format CHECK (phone ~ '^\+[1-9][0-9]{7,14}$');
-- CPF (11 dígitos) ou CNPJ (14, que desde julho de 2026 pode ter letras), sem pontuação.
-- Não é único: a mesma empresa pode ter várias arenas.
ALTER TABLE arenas ADD COLUMN document text
  CONSTRAINT arenas_document_format CHECK (document ~ '^([0-9]{11}|[0-9A-Z]{12}[0-9]{2})$');
