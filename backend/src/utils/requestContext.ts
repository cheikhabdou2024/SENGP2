import { AsyncLocalStorage } from 'async_hooks';

/** Contexte propre à une requête : permet d'ajouter requestId / userId à chaque ligne de journal sans changer les signatures. */
export interface RequestContext {
  requestId: string;
  userId?: string;
}

export const requestContextStorage = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

/** Associe l'identifiant interne de l'utilisateur authentifié aux journaux de la requête en cours (jamais son e-mail). */
export function setRequestUserId(userId: string): void {
  const store = requestContextStorage.getStore();
  if (store) store.userId = userId;
}
