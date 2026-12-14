-- SEN GP Survey : schéma isolé `survey` (phase 1).
-- Aucune clé étrangère vers les tables de l'application (schéma public) : les données d'enquête
-- restent logiquement séparées des envois, trajets et paiements.
-- Exécuté par `npm run survey:migrate` avec un rôle propriétaire, jamais par le rôle `survey_app`.

-- Le schéma `survey` (propriété de survey_owner) est créé par le bootstrap des rôles (étape G4a), jamais par une migration.

-- uuid_generate_v4() vient de l'extension déjà installée pour l'application ; on reste sur
-- gen_random_uuid() (PostgreSQL 13+) pour ne dépendre d'aucune extension.

-- Comptes de l'enquête : distincts des comptes SEN GP.
CREATE TABLE survey.accounts (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email                 VARCHAR(255) NOT NULL,
    full_name             VARCHAR(160) NOT NULL,
    phone                 VARCHAR(40),
    password_hash         VARCHAR(255) NOT NULL,
    role                  VARCHAR(20)  NOT NULL CHECK (role IN ('survey_admin', 'supervisor', 'investigator')),
    status                VARCHAR(20)  NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'disabled')),
    supervisor_id         UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    zone                  VARCHAR(120),
    token_version         INTEGER NOT NULL DEFAULT 0,
    must_change_password  BOOLEAN NOT NULL DEFAULT TRUE,
    failed_attempts       INTEGER NOT NULL DEFAULT 0,
    locked_until          TIMESTAMPTZ,
    last_login_at         TIMESTAMPTZ,
    created_by            UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT accounts_no_self_supervision CHECK (supervisor_id IS NULL OR supervisor_id <> id)
);
CREATE UNIQUE INDEX accounts_email_unique ON survey.accounts (lower(email));
CREATE INDEX accounts_supervisor_idx ON survey.accounts (supervisor_id);
CREATE INDEX accounts_role_idx ON survey.accounts (role);

-- Campagnes et questionnaires (structure seulement : le contenu arrive en phase 2).
CREATE TABLE survey.campaigns (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        VARCHAR(160) NOT NULL,
    status      VARCHAR(20)  NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'closed')),
    starts_on   DATE,
    ends_on     DATE,
    created_by  UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE survey.questionnaires (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id  UUID NOT NULL REFERENCES survey.campaigns(id) ON DELETE CASCADE,
    version      INTEGER NOT NULL CHECK (version > 0),
    status       VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
    definition   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (campaign_id, version)
);

-- Une réponse = un entretien mené par un enquêteur.
CREATE TABLE survey.responses (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Généré sur l'appareil : rend la synchronisation idempotente (phase 4).
    client_uuid           UUID NOT NULL UNIQUE,
    campaign_id           UUID REFERENCES survey.campaigns(id) ON DELETE SET NULL,
    questionnaire_version INTEGER,
    investigator_id       UUID NOT NULL REFERENCES survey.accounts(id),
    status                VARCHAR(20) NOT NULL DEFAULT 'draft'
                          CHECK (status IN ('draft', 'submitted', 'valid', 'flagged', 'rejected')),
    -- Consentement explicite, avec la version du texte lu à la personne interrogée.
    consent_given         BOOLEAN NOT NULL,
    consent_text_version  VARCHAR(40) NOT NULL,
    consent_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    language              VARCHAR(8),
    started_at            TIMESTAMPTZ,
    submitted_at          TIMESTAMPTZ,
    synced_at             TIMESTAMPTZ,
    -- Pas de position précise par défaut : zone approximative seulement, et facultative.
    approx_zone           VARCHAR(120),
    -- Conservation et suppression autorisée.
    retention_until       DATE,
    deleted_at            TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT responses_consent_required CHECK (consent_given = TRUE)
);
CREATE INDEX responses_investigator_idx ON survey.responses (investigator_id, created_at DESC);
CREATE INDEX responses_campaign_idx ON survey.responses (campaign_id);

CREATE TABLE survey.answers (
    response_id   UUID NOT NULL REFERENCES survey.responses(id) ON DELETE CASCADE,
    question_key  VARCHAR(80) NOT NULL,
    value         JSONB NOT NULL,
    PRIMARY KEY (response_id, question_key)
);

-- Les contacts (facultatifs) sont séparés des réponses : droit d'accès distinct, accès journalisé.
CREATE TABLE survey.respondent_contacts (
    response_id   UUID PRIMARY KEY REFERENCES survey.responses(id) ON DELETE CASCADE,
    contact_kind  VARCHAR(20) NOT NULL CHECK (contact_kind IN ('phone', 'email', 'whatsapp')),
    contact_value TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Journal d'audit : ajout seulement (le rôle applicatif n'a ni UPDATE ni DELETE dessus).
CREATE TABLE survey.audit_log (
    id            BIGSERIAL PRIMARY KEY,
    at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor_id      UUID,
    actor_role    VARCHAR(20),
    action        VARCHAR(60) NOT NULL,
    target_type   VARCHAR(40),
    target_id     VARCHAR(80),
    ip            VARCHAR(64),
    metadata      JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_at_idx ON survey.audit_log (at DESC);
CREATE INDEX audit_log_actor_idx ON survey.audit_log (actor_id, at DESC);
