-- SEN GP Survey : clés d'idempotence (phase 4.1). Migration incrémentale : 001 à 005 ne sont pas modifiées.
-- Aucune table de l'application (schéma public) n'est touchée. Exécutée dans une transaction par le lanceur de migrations ;
-- ne JAMAIS l'appliquer en production sans l'autorisation explicite de la direction.
--
-- Une clé d'idempotence identifie UNE intention d'opération (ici : créer une campagne). Si la réponse HTTP est perdue après
-- une création réussie, le client renvoie la même clé : le serveur restitue le résultat initial au lieu de recréer, ou de répondre
-- un « nom déjà utilisé » trompeur. La clé, la campagne, sa trace d'audit et la réponse à rejouer sont validées dans UNE transaction.
--
-- Aucune donnée personnelle de répondant, aucun secret : uniquement l'empreinte du contenu demandé et la réponse JSON de la campagne créée.

CREATE TABLE survey.idempotency_keys (
    -- Administrateur à l'origine de la requête : la clé n'a de sens que pour lui (deux comptes peuvent employer le même UUID).
    account_id       UUID        NOT NULL REFERENCES survey.accounts(id) ON DELETE CASCADE,
    -- Opération visée, ex. « campaign.create » : une même clé ne peut pas servir à deux opérations différentes.
    scope            VARCHAR(60) NOT NULL,
    -- UUID v4 généré par le navigateur pour une intention de création.
    idem_key         UUID        NOT NULL,
    -- SHA-256 du contenu normalisé de la requête (calculé par le serveur, jamais fourni par le client).
    request_hash     BYTEA       NOT NULL,
    -- Réponse initiale à rejouer à l'identique. Type JSON (et non JSONB) : le texte, donc l'ordre des clés, est conservé tel quel.
    -- Les trois champs sont renseignés ensemble, dans la transaction qui crée la ressource : un enregistrement validé est toujours complet.
    response_status  SMALLINT,
    response_body    JSON,
    -- Campagne créée. Si elle est supprimée (brouillon sans entretien), la clé disparaît avec elle : un nouvel essai crée alors
    -- une campagne, il ne restitue pas une campagne qui n'existe plus. Purger une clé ne supprime JAMAIS la campagne.
    resource_id      UUID        REFERENCES survey.campaigns(id) ON DELETE CASCADE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Conservation : 72 heures (fixée par le service). Une clé expirée peut être renouvelée ou purgée.
    expires_at       TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, scope, idem_key),
    CONSTRAINT idempotency_keys_scope_format CHECK (scope ~ '^[a-z]+(\.[a-z_]+)+$'),
    CONSTRAINT idempotency_keys_hash_length CHECK (octet_length(request_hash) = 32),
    CONSTRAINT idempotency_keys_response_complete CHECK (
        (response_status IS NULL) = (response_body IS NULL) AND (response_status IS NULL) = (resource_id IS NULL)
    ),
    CONSTRAINT idempotency_keys_status_range CHECK (response_status IS NULL OR response_status BETWEEN 200 AND 299),
    CONSTRAINT idempotency_keys_expiry_after_creation CHECK (expires_at > created_at)
);

-- La purge opportuniste lit les entrées expirées dans l'ordre de leur échéance.
CREATE INDEX idempotency_keys_expires_idx ON survey.idempotency_keys (expires_at);
-- Retrouver la clé d'une campagne (suppression en cascade, diagnostic).
CREATE INDEX idempotency_keys_resource_idx ON survey.idempotency_keys (resource_id) WHERE resource_id IS NOT NULL;
