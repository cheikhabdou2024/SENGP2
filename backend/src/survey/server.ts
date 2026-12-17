import { Application } from 'express';
import http from 'http';
import dotenv from 'dotenv';
import { createSurveyApp } from './app';
import { surveyConfig } from './config';
import { closeSurveyPool, getSurveyPool } from './db';
import { startupCollectionState } from './collection';
import { assertEnvironmentMatchesDatabase } from './environment';
import { log } from './log';
import { purgeRateEvents } from './rateLimit/limiter';
import { startRetentionJob } from './retention.service';

/**
 * Point d'entrée du service SEN GP Survey : démarre UNIQUEMENT l'application Survey (dist/survey/server.js).
 * Aucune dépendance au serveur principal, à son pool, à Redis ou à ses routes.
 */
dotenv.config();

function fail(category: 'config' | 'internal'): never {
  log.error({ event: 'startup_failed', error_category: category });
  process.exit(1);
}

async function main(): Promise<void> {
  const production = process.env.NODE_ENV === 'production';
  const port = parseInt(process.env.PORT || '8080', 10);
  let app: Application;

  // Image A (diagnostic temporaire) : seulement si le module existe ET qu'un jeton est posé. Absent de l'image finale.
  const diagToken = process.env.SURVEY_DIAG_TOKEN;
  let diag: { create: (t: string) => Application } | null = null;
  if (diagToken) {
    try {
      diag = require('./diagnostic');
    } catch {
      log.warn({ event: 'diagnostic_unavailable' });
    }
  }
  if (diag && diagToken) {
    app = diag.create(diagToken);
    log.warn({ event: 'diagnostic_mode' });
  } else {
    const cfg = surveyConfig();
    if (production && !cfg.enabled) fail('config');
    // Environnement annoncé (production / formation) cohérent avec la base : sinon refus de démarrer (jamais de données de formation en production, ni l'inverse).
    if (cfg.enabled) {
      try {
        assertEnvironmentMatchesDatabase();
      } catch {
        fail('config');
      }
    }
    // Clé d'effacement indépendante et versionnée. Absente : le service démarre (administration) et la COLLECTE reste désactivée (503
    // COLLECTION_DISABLED, aucune écriture). Présente mais invalide : le démarrage échoue. Aucune clé provisoire n'est générée.
    if (production) {
      try {
        const collection = startupCollectionState(true);
        if (!collection.enabled) log.warn({ event: 'collection_disabled', error_category: 'config' }); // clé d'effacement absente : collecte fermée
      } catch {
        fail('config');
      }
    }
    try {
      if (cfg.enabled) getSurveyPool(); // en production : refuse de démarrer si TLS/CA/URL ne sont pas conformes
      app = createSurveyApp();
    } catch {
      return fail('config');
    }
    if (cfg.enabled) setInterval(() => void purgeRateEvents(), 60_000).unref();
    if (cfg.enabled) startRetentionJob();
  }

  const server: http.Server = app.listen(port, '0.0.0.0', () => log.info({ event: 'listening' }));
  const stop = () => {
    server.close(() => void closeSurveyPool().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch(() => fail('internal'));
