/* SEN GP Survey : collecte hors ligne (phase 2).
 *
 * Ce module conserve sur l'appareil, CHIFFRÉS, (1) le brouillon de l'entretien en cours, (2) les entretiens terminés qui n'ont pas pu être envoyés,
 * et met en cache (en clair : aucune donnée personnelle) le questionnaire. Les entretiens en attente sont envoyés automatiquement dès que possible.
 *
 * Sécurité des données personnelles :
 *  - le contenu (identité du répondant, contact, réponses) est chiffré en AES-GCM 256 bits ; la clé est NON EXPORTABLE (WebCrypto) et reste dans IndexedDB ;
 *    l'identifiant de l'entretien et du compte sont liés au chiffrement (données additionnelles authentifiées) : un blob déplacé ne se déchiffre pas ;
 *  - seules des métadonnées sans donnée personnelle sont lisibles : identifiants, dates, nombre d'essais, motif du blocage ;
 *  - un entretien n'est envoyé que par le compte qui l'a saisi (le serveur attribue l'entretien au jeton : il ne faut jamais l'envoyer sous un autre compte) ;
 *  - après la confirmation du serveur, l'entretien est supprimé de l'appareil.
 * Idempotence : chaque entretien garde son `client_uuid` : renvoyer le même entretien ne crée jamais de doublon (le serveur répond avec l'existant). */
(function (root, factory) {
  var lib = factory();
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveyOffline = lib;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  var DB_NAME = 'survey-offline';
  var DB_VERSION = 1;
  var STORES = ['queue', 'draft', 'cache', 'keys'];

  /* ---------- adaptateurs de stockage (mêmes opérations : get, put, putIfAbsent, del, all) ---------- */

  function memoryAdapter() {
    var data = {};
    STORES.forEach(function (s) { data[s] = {}; });
    // `keys` contient des CryptoKey (non clonables) : stockées telles quelles. Le reste est copié (comme le ferait IndexedDB).
    var copy = function (store, v) { return store === 'keys' || v === undefined ? v : JSON.parse(JSON.stringify(v)); };
    return {
      get: function (s, k) { return Promise.resolve(copy(s, data[s][k])); },
      put: function (s, k, v) { data[s][k] = copy(s, v); return Promise.resolve(); },
      putIfAbsent: function (s, k, v) { if (data[s][k] === undefined) data[s][k] = copy(s, v); return Promise.resolve(copy(s, data[s][k])); },
      del: function (s, k) { delete data[s][k]; return Promise.resolve(); },
      all: function (s) { return Promise.resolve(Object.keys(data[s]).map(function (k) { return copy(s, data[s][k]); })); },
    };
  }

  function idbAdapter(indexedDB) {
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (resolve, reject) {
        var r = indexedDB.open(DB_NAME, DB_VERSION);
        r.onupgradeneeded = function () {
          var db = r.result;
          STORES.forEach(function (s) { if (!db.objectStoreNames.contains(s)) db.createObjectStore(s); });
        };
        r.onsuccess = function () { resolve(r.result); };
        r.onerror = function () { dbp = null; reject(r.error); };
        r.onblocked = function () { dbp = null; reject(new Error('indexeddb_blocked')); };
      });
      return dbp;
    }
    function tx(store, mode, fn) {
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var t = db.transaction(store, mode);
          var st = t.objectStore(store);
          var out;
          fn(st, function (v) { out = v; });
          t.oncomplete = function () { resolve(out); };
          t.onerror = function () { reject(t.error); };
          t.onabort = function () { reject(t.error || new Error('indexeddb_aborted')); };
        });
      });
    }
    return {
      get: function (s, k) { return tx(s, 'readonly', function (st, set) { var r = st.get(k); r.onsuccess = function () { set(r.result); }; }); },
      put: function (s, k, v) { return tx(s, 'readwrite', function (st) { st.put(v, k); }); },
      // Lecture puis écriture dans UNE transaction : deux onglets qui créent la clé en même temps ne se contredisent pas.
      putIfAbsent: function (s, k, v) {
        return tx(s, 'readwrite', function (st, set) {
          var r = st.get(k);
          r.onsuccess = function () {
            if (r.result !== undefined) { set(r.result); return; }
            st.put(v, k);
            set(v);
          };
        });
      },
      del: function (s, k) { return tx(s, 'readwrite', function (st) { st.delete(k); }); },
      all: function (s) { return tx(s, 'readonly', function (st, set) { var r = st.getAll(); r.onsuccess = function () { set(r.result); }; }); },
    };
  }

  /* ---------- chiffrement ---------- */

  function b64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function unb64(str) {
    var s = atob(str);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function createVault(adapter, subtle, getRandomValues) {
    var keyP = null;
    var enc = new TextEncoder();
    var dec = new TextDecoder();
    function getKey() {
      if (keyP) return keyP;
      keyP = adapter.get('keys', 'aes').then(function (k) {
        if (k) return k;
        return subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(function (nk) {
          return adapter.putIfAbsent('keys', 'aes', nk);
        });
      }).catch(function (e) { keyP = null; throw e; });
      return keyP;
    }
    return {
      encrypt: function (obj, aad) {
        var iv = new Uint8Array(12);
        getRandomValues(iv);
        return getKey().then(function (key) {
          return subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: enc.encode(aad) }, key, enc.encode(JSON.stringify(obj)));
        }).then(function (ct) { return { iv: b64(iv), data: b64(new Uint8Array(ct)) }; });
      },
      decrypt: function (blob, aad) {
        return getKey().then(function (key) {
          return subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv), additionalData: enc.encode(aad) }, key, unb64(blob.data));
        }).then(function (pt) { return JSON.parse(dec.decode(pt)); });
      },
    };
  }

  /* ---------- classement d'une réponse du serveur ---------- */

  var BLOCKED = { NOT_ASSIGNED: 1, CAMPAIGN_PAUSED: 1, CAMPAIGN_OUT_OF_PERIOD: 1, COLLECTION_DISABLED: 1 };

  /**
   * kind :
   *  - sent     : enregistré (201) ou déjà enregistré (200, même contenu) ;
   *  - retry    : réseau ou service indisponible, à réessayer plus tard (reason network | server) ;
   *  - auth     : session expirée (401), l'envoi reprend après une nouvelle connexion ;
   *  - blocked  : refus provisoire propre à la campagne ou au compte (pause, affectation, période, collecte fermée) : l'entretien est CONSERVÉ ;
   *  - invalid  : refusé car incomplet ou invalide (400) : à corriger tant que l'écran est ouvert, sinon « à examiner » ;
   *  - conflict : autre refus définitif (identifiant déjà pris avec un autre contenu, droits...) : « à examiner ».
   */
  function classify(res) {
    if (res && res.ok) return { kind: 'sent' };
    var status = res ? res.status : 0;
    var code = res && res.code;
    if (!status) return { kind: 'retry', reason: 'network' };
    if (status === 401) return { kind: 'auth', reason: 'auth' };
    if (code && BLOCKED[code]) return { kind: 'blocked', reason: code };
    if (status === 429 || status >= 500) return { kind: 'retry', reason: 'server' };
    if (status === 400) return { kind: 'invalid', reason: code || 'VALIDATION_FAILED' };
    return { kind: 'conflict', reason: code || 'REFUSED' };
  }

  /* ---------- service ---------- */

  function create(deps) {
    var adapter = deps.adapter;
    var vault = deps.vault;
    var now = deps.now || function () { return new Date().toISOString(); };
    var flushing = false;

    var aadOf = function (id, accountId) { return String(id) + '|' + String(accountId); };
    var strip = function (item) {
      var m = {};
      Object.keys(item).forEach(function (k) { if (k !== 'blob') m[k] = item[k]; });
      return m;
    };

    function enqueue(accountId, payload, reason) {
      var id = payload.client_uuid;
      if (!id || !accountId) return Promise.reject(new Error('invalid_item'));
      return vault.encrypt(payload, aadOf(id, accountId)).then(function (blob) {
        var item = { id: id, account_id: accountId, campaign_id: payload.campaign_id || null, created_at: now(), attempts: 0, status: 'pending', reason: reason || null, last_attempt: null, blob: blob };
        return adapter.put('queue', id, item).then(function () { return strip(item); });
      });
    }

    function list(accountId) {
      return adapter.all('queue').then(function (all) {
        return all.filter(function (i) { return i.account_id === accountId; })
          .sort(function (a, b) { return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0; })
          .map(strip);
      });
    }

    function summary(accountId) {
      return list(accountId).then(function (items) {
        var attention = items.filter(function (i) { return i.status === 'attention'; });
        var pending = items.filter(function (i) { return i.status === 'pending'; });
        return { total: items.length, pending: pending.length, attention: attention.length, items: items };
      });
    }

    function patch(id, change) {
      return adapter.get('queue', id).then(function (item) {
        if (!item) return null;
        Object.keys(change).forEach(function (k) { item[k] = change[k]; });
        return adapter.put('queue', id, item).then(function () { return strip(item); });
      });
    }

    function remove(id) { return adapter.del('queue', id); }
    function retry(id) { return patch(id, { status: 'pending', reason: null }); }

    /**
     * Envoie, dans l'ordre, les entretiens EN ATTENTE du compte. `submit(payload)` renvoie la réponse de l'API.
     * Un seul envoi à la fois (verrou). S'arrête au premier incident réseau ou à l'expiration de la session.
     */
    function flush(accountId, submit) {
      if (flushing) return Promise.resolve({ busy: true, sent: 0, stopped: null });
      flushing = true;
      var result = { busy: false, sent: 0, stopped: null };
      return list(accountId).then(function (items) {
        var queue = items.filter(function (i) { return i.status === 'pending'; });
        var chain = Promise.resolve();
        queue.forEach(function (meta) {
          chain = chain.then(function () {
            if (result.stopped) return null;
            return adapter.get('queue', meta.id).then(function (item) {
              if (!item) return null;
              return vault.decrypt(item.blob, aadOf(item.id, item.account_id)).then(function (payload) {
                return Promise.resolve(submit(payload)).then(function (res) {
                  var c = classify(res);
                  var base = { attempts: (item.attempts || 0) + 1, last_attempt: now() };
                  if (c.kind === 'sent') { result.sent += 1; return remove(item.id); }
                  if (c.kind === 'retry' || c.kind === 'auth') { result.stopped = c.reason; return patch(item.id, Object.assign(base, { reason: c.reason })); }
                  if (c.kind === 'blocked') return patch(item.id, Object.assign(base, { reason: c.reason }));
                  return patch(item.id, Object.assign(base, { status: 'attention', reason: c.reason }));
                });
              }, function () {
                // Contenu illisible (clé perdue, données altérées) : jamais renvoyé, signalé à l'enquêteur.
                return patch(item.id, { status: 'attention', reason: 'unreadable', last_attempt: now() });
              });
            });
          });
        });
        return chain;
      }).then(function () { flushing = false; return result; }, function (e) { flushing = false; throw e; });
    }

    /* Brouillon : un seul entretien en cours par compte. */
    function saveDraft(accountId, meta, content) {
      return vault.encrypt(content, aadOf('draft', accountId)).then(function (blob) {
        return adapter.put('draft', accountId, { account_id: accountId, questionnaire_id: meta.questionnaire_id, version: meta.version, saved_at: now(), blob: blob });
      });
    }
    function loadDraft(accountId) {
      return adapter.get('draft', accountId).then(function (d) {
        if (!d) return null;
        return vault.decrypt(d.blob, aadOf('draft', accountId)).then(function (content) {
          return { questionnaire_id: d.questionnaire_id, version: d.version, saved_at: d.saved_at, content: content };
        }, function () { return adapter.del('draft', accountId).then(function () { return null; }); });
      });
    }
    function clearDraft(accountId) { return adapter.del('draft', accountId); }

    /* Questionnaire : aucune donnée personnelle, mis en cache tel que servi (clé par compte et campagne). */
    var cacheKey = function (accountId, campaignId) { return String(accountId) + '|' + (campaignId || ''); };
    function cacheQuestionnaire(accountId, campaignId, data) {
      return adapter.put('cache', cacheKey(accountId, campaignId), { cached_at: now(), data: data });
    }
    function getCachedQuestionnaire(accountId, campaignId) { return adapter.get('cache', cacheKey(accountId, campaignId)).then(function (c) { return c || null; }); }

    return {
      enqueue: enqueue, list: list, summary: summary, remove: remove, retry: retry, flush: flush,
      saveDraft: saveDraft, loadDraft: loadDraft, clearDraft: clearDraft,
      cacheQuestionnaire: cacheQuestionnaire, getCachedQuestionnaire: getCachedQuestionnaire, classify: classify,
    };
  }

  /** Service lié au navigateur, ou null si IndexedDB / WebCrypto ne sont pas disponibles (la collecte reste possible, sans conservation locale). */
  function fromWindow(win) {
    try {
      if (!win.indexedDB || !win.crypto || !win.crypto.subtle || !win.crypto.getRandomValues) return null;
      var adapter = idbAdapter(win.indexedDB);
      var vault = createVault(adapter, win.crypto.subtle, function (a) { return win.crypto.getRandomValues(a); });
      return create({ adapter: adapter, vault: vault });
    } catch (e) { return null; }
  }

  /**
   * Envoi automatique : au démarrage, au retour du réseau, quand l'onglet redevient visible et toutes les 30 s tant qu'il reste des entretiens à envoyer.
   * `onChange(summary, result)` est appelé après chaque tentative. Renvoie une fonction d'arrêt.
   */
  function startAutoFlush(win, service, accountId, submit, onChange) {
    var timer = null;
    var stopped = false;
    function run() {
      if (stopped) return Promise.resolve();
      return service.flush(accountId, submit).then(function (result) {
        return service.summary(accountId).then(function (s) {
          if (onChange) onChange(s, result);
          if (timer) { win.clearInterval(timer); timer = null; }
          if (!stopped && s.pending > 0) timer = win.setInterval(run, 30000);
        });
      }).catch(function () { /* stockage indisponible : on réessaiera à l'événement suivant */ });
    }
    var onOnline = function () { run(); };
    var onVisible = function () { if (win.document && win.document.visibilityState === 'visible') run(); };
    win.addEventListener('online', onOnline);
    if (win.document) win.document.addEventListener('visibilitychange', onVisible);
    run();
    return {
      now: run,
      stop: function () {
        stopped = true;
        if (timer) win.clearInterval(timer);
        win.removeEventListener('online', onOnline);
        if (win.document) win.document.removeEventListener('visibilitychange', onVisible);
      },
    };
  }

  var REASONS = {
    network: "Pas de réseau : l'envoi reprendra automatiquement.",
    server: 'Service momentanément indisponible : nouvel essai automatique.',
    auth: "Session expirée : reconnectez-vous, l'envoi reprendra.",
    CAMPAIGN_PAUSED: "Campagne en pause : l'envoi reprendra dès sa reprise.",
    COLLECTION_DISABLED: "La collecte est fermée : l'envoi reprendra dès sa réouverture.",
    NOT_ASSIGNED: "Vous n'êtes plus affecté à cette campagne : contactez votre superviseur.",
    CAMPAIGN_OUT_OF_PERIOD: 'La campagne est hors de sa période : contactez votre superviseur.',
    VALIDATION_FAILED: "L'entretien est incomplet ou invalide : signalez-le à votre superviseur.",
    unreadable: "Cet entretien est illisible sur cet appareil : signalez-le à votre superviseur.",
    REFUSED: 'Refusé par le serveur : signalez-le à votre superviseur.',
  };
  function reasonText(reason) { return REASONS[reason] || REASONS.REFUSED; }

  return {
    create: create, memoryAdapter: memoryAdapter, idbAdapter: idbAdapter, createVault: createVault, fromWindow: fromWindow,
    startAutoFlush: startAutoFlush, classify: classify, reasonText: reasonText, REASONS: REASONS,
  };
});
