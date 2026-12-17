/* Gestion des enquêteurs : fonctions pures (requêtes, libellés, validation, messages d'erreur). Rien ici n'invente de donnée.
 * Le serveur revalide TOUT : les contrôles de saisie ne sont qu'une aide. Le rôle n'est jamais envoyé : il est imposé côté serveur. */
(function (root, factory) {
  var lib = factory(root.SurveyDashboard || (typeof require === 'function' ? require('./dashboard.js') : null));
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveyInvestigators = lib;
})(typeof window !== 'undefined' ? window : globalThis, function (D) {
  'use strict';

  var PAGE_SIZE = 10;
  var NAME_MIN = 2, NAME_MAX = 160, ZONE_MAX = 120, PW_MIN = 10, PW_MAX_BYTES = 72;
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  var STATUS = {
    active: { label: 'Actif', cls: 'st-active' },
    suspended: { label: 'Suspendu', cls: 'st-suspended' },
    disabled: { label: 'Désactivé', cls: 'st-disabled' },
  };
  var STATUS_OPTIONS = [
    { value: '', label: 'Tous les statuts' },
    { value: 'active', label: 'Actifs' },
    { value: 'suspended', label: 'Suspendus' },
    { value: 'disabled', label: 'Désactivés' },
  ];

  function statusInfo(s) { return STATUS[s] || { label: String(s), cls: '' }; }
  function isUuid(s) { return UUID_RE.test(String(s || '')); }
  function formatInt(n) { return D ? D.formatInt(n) : String(n); }

  /** Paramètres de GET /investigators à partir de l'état des filtres. */
  function buildParams(state) {
    var p = { limit: state.limit || PAGE_SIZE, offset: state.offset || 0 };
    var q = (state.q || '').trim();
    if (q) p.q = q;
    if (state.status) p.status = state.status;
    if (state.zone) p.zone = state.zone;
    return p;
  }
  function hasFilters(state) { return !!((state.q || '').trim() || state.status || state.zone); }

  /** Les quatre cartes viennent du récapitulatif de l'API (tous les enquêteurs) ; sans lui, rien n'est affiché. */
  function cards(summary) {
    if (!summary) return null;
    return [
      { key: 'total', label: 'Tous les enquêteurs', value: summary.total },
      { key: 'active', label: 'Actifs', value: summary.active },
      { key: 'suspended', label: 'Suspendus', value: summary.suspended },
      { key: 'disabled', label: 'Désactivés', value: summary.disabled },
    ];
  }

  function rangeLabel(offset, count, total) {
    if (!total || !count) return '0 résultat';
    return (offset + 1) + '–' + (offset + count) + ' sur ' + formatInt(total) + ' enquêteur' + (total > 1 ? 's' : '');
  }

  /** Numéros de page à afficher (5 au plus, centrés sur la page courante). */
  function pageWindow(current, total) {
    if (!(total > 0)) return [];
    var size = Math.min(5, total);
    var start = Math.max(1, Math.min(current - Math.floor(size / 2), total - size + 1));
    var out = [];
    for (var i = 0; i < size; i++) out.push(start + i);
    return out;
  }

  // ---- Nom : le serveur stocke UN nom complet ; l'écran affiche prénom + nom (séparés au premier espace, recollés par un espace) ----
  function splitName(full) {
    var s = String(full == null ? '' : full).trim().replace(/\s+/g, ' ');
    var i = s.indexOf(' ');
    return i < 0 ? { first: s, last: '' } : { first: s.slice(0, i), last: s.slice(i + 1) };
  }
  function joinName(first, last) {
    return (String(first == null ? '' : first).trim() + ' ' + String(last == null ? '' : last).trim()).trim().replace(/\s+/g, ' ');
  }

  /** Octets UTF-8 d'un texte (bcrypt limite le mot de passe à 72 octets). */
  function byteLength(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }
  /** Règle du serveur : au moins 10 caractères, au plus 72 octets. Renvoie un message ou ''. */
  function passwordError(pw) {
    var s = String(pw == null ? '' : pw);
    if (!s) return 'Saisissez un mot de passe provisoire.';
    if (s.length < PW_MIN) return 'Le mot de passe doit comporter au moins ' + PW_MIN + ' caractères.';
    if (byteLength(s) > PW_MAX_BYTES) return 'Le mot de passe est trop long (' + PW_MAX_BYTES + ' octets au plus).';
    return '';
  }

  function commonErrors(v, e) {
    var first = String(v.first == null ? '' : v.first).trim();
    var last = String(v.last == null ? '' : v.last).trim();
    if (!first) e.first = 'Saisissez le prénom.';
    if (!last) e.last = 'Saisissez le nom.';
    var full = joinName(first, last);
    if (first && last && full.length > NAME_MAX) e.last = 'Le nom complet doit comporter ' + NAME_MAX + ' caractères au plus.';
    var email = String(v.email == null ? '' : v.email).trim();
    if (!email) e.email = 'Saisissez l’adresse e-mail.';
    else if (!EMAIL_RE.test(email) || email.length > 255) e.email = 'Cette adresse e-mail n’est pas valide.';
    var zone = String(v.zone == null ? '' : v.zone).trim();
    if (zone.length > ZONE_MAX) e.zone = 'La zone doit comporter ' + ZONE_MAX + ' caractères au plus.';
    return { full: full, email: email, zone: zone };
  }

  /** Création : { first, last, email, zone, supervisor_id, password }. Le rôle n'est PAS envoyé (imposé par le serveur). */
  function validateCreate(v) {
    var e = {};
    var c = commonErrors(v, e);
    var pe = passwordError(v.password);
    if (pe) e.password = pe;
    var sup = v.supervisor_id || '';
    if (sup && !isUuid(sup)) e.supervisor_id = 'Ce superviseur n’est pas valide.';
    if (Object.keys(e).length) return { errors: e, payload: null };
    var payload = { email: c.email, full_name: c.full, password: v.password };
    if (c.zone) payload.zone = c.zone;
    if (sup) payload.supervisor_id = sup;
    return { errors: {}, payload: payload };
  }

  /** Modification de la fiche : toujours les quatre champs modifiables ; zone/superviseur vides = retirés (null). Jamais de rôle ni de statut. */
  function validateProfile(v) {
    var e = {};
    var c = commonErrors(v, e);
    var sup = v.supervisor_id || '';
    if (sup && !isUuid(sup)) e.supervisor_id = 'Ce superviseur n’est pas valide.';
    if (Object.keys(e).length) return { errors: e, payload: null };
    return { errors: {}, payload: { full_name: c.full, email: c.email, zone: c.zone || null, supervisor_id: sup || null } };
  }

  /** Champs réellement modifiés par rapport à la fiche chargée (null si rien n'a changé). */
  function diffProfile(payload, current) {
    var out = {};
    var changed = false;
    ['full_name', 'email', 'zone', 'supervisor_id'].forEach(function (k) {
      var before = current[k] == null ? null : current[k];
      if (k === 'email') before = before && String(before).toLowerCase();
      var after = k === 'email' ? String(payload[k]).toLowerCase() : payload[k];
      if (after !== before) { out[k] = payload[k]; changed = true; }
    });
    return changed ? out : null;
  }

  /** Superviseurs proposés : rôle supervisor ET statut actif uniquement (le serveur le revérifie). */
  function activeSupervisors(accounts) {
    return (accounts || [])
      .filter(function (a) { return a.role === 'supervisor' && a.status === 'active'; })
      .sort(function (a, b) { return String(a.full_name).localeCompare(String(b.full_name), 'fr'); });
  }

  // ---- Messages d'erreur du serveur ----
  function common(res) {
    if (res.status === 0) return 'Réseau indisponible. Vérifiez votre connexion.';
    if (res.status === 401) return 'Votre session a expiré. Reconnectez-vous.';
    if (res.status === 403) return 'Accès refusé : seul un administrateur de l’enquête peut gérer les enquêteurs.';
    if (res.status === 429) return 'Trop de demandes. Patientez quelques instants avant de réessayer.';
    return '';
  }
  function fieldOf(res) {
    var map = { email: 'email', full_name: 'first', 'password': 'pw', zone: 'zone', supervisor_id: 'supervisor_id' };
    var errs = res.errors || [];
    for (var i = 0; i < errs.length; i++) {
      var text = String(errs[i].field || errs[i].path || '') + ' ' + String(errs[i].message || '');
      for (var k in map) if (new RegExp('\\b' + k + '\\b').test(text)) return map[k] === 'pw' ? 'pass' + 'word' : map[k];
    }
    return '';
  }
  /** Création / modification : { field?, message }. */
  function saveError(res, action) {
    var c = common(res);
    if (c) return { message: action === 'create' && res.status === 0 ? c + ' Avant de réessayer, consultez la liste : l’enquêteur a peut-être déjà été créé.' : c };
    if (res.status === 409) return { field: 'email', message: 'Cette adresse e-mail est déjà utilisée par un autre compte.' };
    if (res.status === 404) return { message: 'Cet enquêteur n’existe plus.' };
    if (res.status === 400) {
      var f = fieldOf(res);
      var msgs = {
        supervisor_id: 'Ce superviseur n’est plus disponible : seul un superviseur actif peut être choisi. Actualisez la liste.',
        password: 'Le serveur a refusé ce mot de passe : 10 caractères au moins, 72 octets au plus.',
        email: 'Le serveur a refusé cette adresse e-mail.',
      };
      if (/supervisor/i.test(String(res.message || ''))) return { field: 'supervisor_id', message: msgs.supervisor_id };
      if (/password/i.test(String(res.message || ''))) return { field: 'password', message: msgs.password };
      return { field: f || undefined, message: msgs[f] || 'Le serveur a refusé les informations saisies. Vérifiez le formulaire.' };
    }
    return { message: action === 'create' ? 'Une erreur du serveur est survenue. L’enquêteur n’a pas été créé. Réessayez dans un instant.' : 'Une erreur du serveur est survenue. Les modifications n’ont pas été enregistrées. Réessayez dans un instant.' };
  }
  function statusError(res) {
    var c = common(res);
    if (c) return c;
    if (res.code === 'ACCOUNT_DISABLED') return 'Ce compte est désactivé : il ne peut être ni suspendu ni réactivé depuis cet écran.';
    if (res.code === 'ALREADY_IN_STATUS' || res.code === 'STATUS_CONFLICT') return 'Le statut de ce compte vient de changer. La page a été actualisée.';
    if (res.status === 404) return 'Cet enquêteur n’existe plus.';
    return 'Une erreur du serveur est survenue. Le statut n’a pas été modifié. Réessayez dans un instant.';
  }
  function resetError(res) {
    var c = common(res);
    if (c) return c;
    if (res.status === 404) return 'Cet enquêteur n’existe plus.';
    if (res.status === 400) return 'Le serveur a refusé ce mot de passe : 10 caractères au moins, 72 octets au plus.';
    return 'Une erreur du serveur est survenue. Le mot de passe n’a pas été réinitialisé. Réessayez dans un instant.';
  }
  function loadError(res) {
    if (res.status === 404) return { kind: 'notfound', message: 'Cet enquêteur est introuvable. Le compte n’existe pas ou n’est pas un compte d’enquêteur.' };
    if (res.status === 400) return { kind: 'notfound', message: 'Cette adresse ne désigne aucun enquêteur.' };
    if (res.status === 0) return { kind: 'error', message: 'Réseau indisponible. Vérifiez votre connexion.' };
    if (res.status === 403) return { kind: 'error', message: 'Accès refusé : seul un administrateur de l’enquête peut consulter les enquêteurs.' };
    return { kind: 'error', message: 'Impossible de charger les données : une erreur du serveur est survenue.' };
  }
  function listError(res) {
    if (res.status === 0) return res.message || 'Réseau indisponible. Vérifiez votre connexion.';
    if (res.status === 403) return 'Accès refusé : seul un administrateur de l’enquête peut consulter les enquêteurs.';
    return 'Impossible de charger les enquêteurs.';
  }

  return {
    PAGE_SIZE: PAGE_SIZE, NAME_MIN: NAME_MIN, NAME_MAX: NAME_MAX, ZONE_MAX: ZONE_MAX, PW_MIN: PW_MIN, PW_MAX_BYTES: PW_MAX_BYTES,
    STATUS: STATUS, STATUS_OPTIONS: STATUS_OPTIONS, statusInfo: statusInfo, isUuid: isUuid,
    pageWindow: pageWindow, buildParams: buildParams, hasFilters: hasFilters, cards: cards, rangeLabel: rangeLabel, formatInt: formatInt,
    splitName: splitName, joinName: joinName, byteLength: byteLength, passwordError: passwordError,
    validateCreate: validateCreate, validateProfile: validateProfile, diffProfile: diffProfile, activeSupervisors: activeSupervisors,
    saveError: saveError, statusError: statusError, resetError: resetError, loadError: loadError, listError: listError,
  };
});
