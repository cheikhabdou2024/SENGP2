/**
 * Garde-fou des tests d'intégration : ils vident des tables (TRUNCATE ... CASCADE).
 * Ils ne doivent jamais viser une base distante, même si son nom se termine par `_test`.
 *
 * Conditions (toutes obligatoires) :
 *  - l'URL est une URL PostgreSQL (`postgres://` ou `postgresql://`) ;
 *  - l'hôte (hors identifiants) est une adresse locale : localhost, 127.0.0.1 ou ::1, et aucun paramètre
 *    `host` / `hostaddr` de la requête ne le remplace par un hôte non local ;
 *  - le nom de la base se termine par `_test`.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Deuxième barrière, côté serveur : la base RÉELLEMENT connectée doit se terminer par `_test`.
 * À appeler AVANT toute écriture (création du schéma comprise) et avant tout TRUNCATE.
 * Elle ne détecte pas un tunnel (SSH/SSM) ou un transfert de port vers une base distante nommée `*_test` :
 * ne jamais lancer ces tests quand un tel tunnel est actif.
 */
export async function assertConnectedToTestDatabase(
  query: (sql: string) => Promise<{ rows: Array<{ name?: string }> }>
): Promise<string> {
  const result = await query('SELECT current_database() AS name');
  const name = String(result.rows[0]?.name ?? '');
  if (!/_test$/.test(name)) {
    throw new Error(`Refus d'écrire dans la base "${name}" : le nom doit se terminer par "_test".`);
  }
  return name;
}

export function assertSafeTestDatabaseUrl(rawUrl: string | undefined): URL {
  if (!rawUrl) {
    throw new Error(
      'TEST_DATABASE_URL est requis pour les tests d\'intégration (ex. postgres://user:pw@localhost:5432/sengp_test).'
    );
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('TEST_DATABASE_URL n\'est pas une URL valide.');
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`Refus : TEST_DATABASE_URL doit utiliser postgres:// ou postgresql:// (reçu "${url.protocol}").`);
  }

  if (!LOCAL_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(
      `Refus d'exécuter les tests d'intégration sur l'hôte "${url.hostname}" : seules les bases locales ` +
        '(localhost, 127.0.0.1, ::1) sont autorisées, quel que soit le nom de la base.'
    );
  }

  // pg-connection-string laisse les paramètres `host` / `hostaddr` de la requête remplacer l'hôte de l'URL.
  for (const key of ['host', 'hostaddr']) {
    for (const value of url.searchParams.getAll(key)) {
      for (const h of value.split(',')) {
        if (!LOCAL_HOSTS.has(h.trim().toLowerCase())) {
          throw new Error(`Refus : le paramètre "${key}=${h}" de TEST_DATABASE_URL vise un hôte non local.`);
        }
      }
    }
  }

  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/_test$/.test(dbName)) {
    throw new Error(
      `Refus d'exécuter les tests d'intégration sur la base "${dbName}" : le nom doit se terminer par "_test".`
    );
  }

  return url;
}
