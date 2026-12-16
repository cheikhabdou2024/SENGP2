-- SEN GP Survey : phase 5 — invitations, reinitialisation de mot de passe, double authentification (TOTP), notifications.
-- Migration incrementale (001 a 013 inchangees). Aucune table du schema public n'est touchee. Additive : aucune donnee existante n'est modifiee.
-- Aucune donnee de repondant dans ces tables.

-- Jetons a usage unique (invitation : 72 h, reinitialisation : 1 h). Seule l'EMPREINTE SHA-256 du jeton est conservee ; le jeton n'existe que dans le lien envoye.
CREATE TABLE survey.account_tokens (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id  UUID NOT NULL REFERENCES survey.accounts(id) ON DELETE CASCADE,
    purpose     VARCHAR(10) NOT NULL CHECK (purpose IN ('invite', 'reset')),
    token_hash  BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    expires_at  TIMESTAMPTZ NOT NULL,
    used_at     TIMESTAMPTZ,
    created_by  UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX account_tokens_account_idx ON survey.account_tokens (account_id, purpose, created_at DESC);

-- Second facteur TOTP (RFC 6238). Le secret est CHIFFRE (AES-256-GCM) par l'application ; jamais en clair en base.
CREATE TABLE survey.account_totp (
    account_id      UUID PRIMARY KEY REFERENCES survey.accounts(id) ON DELETE CASCADE,
    secret_enc      BYTEA NOT NULL,
    confirmed_at    TIMESTAMPTZ,
    last_step       BIGINT,
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Codes de secours (usage unique) : seule l'empreinte est conservee.
CREATE TABLE survey.account_recovery_codes (
    id         BIGSERIAL PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES survey.accounts(id) ON DELETE CASCADE,
    code_hash  BYTEA NOT NULL CHECK (octet_length(code_hash) = 32),
    used_at    TIMESTAMPTZ,
    UNIQUE (account_id, code_hash)
);

-- Notifications internes. `dedupe_key` evite les doublons (une notification par evenement et par destinataire).
CREATE TABLE survey.notifications (
    id          BIGSERIAL PRIMARY KEY,
    account_id  UUID NOT NULL REFERENCES survey.accounts(id) ON DELETE CASCADE,
    kind        VARCHAR(30) NOT NULL CHECK (kind IN ('assignment', 'target_reached', 'inactive_investigator', 'to_review')),
    title       VARCHAR(160) NOT NULL,
    body        VARCHAR(400),
    link        VARCHAR(120),
    dedupe_key  VARCHAR(160) NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    read_at     TIMESTAMPTZ,
    UNIQUE (account_id, dedupe_key)
);
CREATE INDEX notifications_account_idx ON survey.notifications (account_id, created_at DESC);
