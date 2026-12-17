-- SEN GP Survey : gestion des campagnes. Aucune table de l'application (schéma public) n'est touchée.

-- Description courte affichée dans la liste des campagnes (facultative).
ALTER TABLE survey.campaigns ADD COLUMN description VARCHAR(300);

-- Une campagne ne peut pas finir avant d'avoir commencé.
ALTER TABLE survey.campaigns
    ADD CONSTRAINT campaigns_dates_check CHECK (starts_on IS NULL OR ends_on IS NULL OR ends_on >= starts_on);

-- Les entretiens enregistrés ne doivent jamais perdre leur campagne : jusqu'ici, supprimer une campagne
-- détachait silencieusement ses entretiens (ON DELETE SET NULL). Désormais la base refuse la suppression.
ALTER TABLE survey.responses DROP CONSTRAINT responses_campaign_id_fkey;
ALTER TABLE survey.responses
    ADD CONSTRAINT responses_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES survey.campaigns(id) ON DELETE RESTRICT;

CREATE INDEX campaigns_status_idx ON survey.campaigns (status);
