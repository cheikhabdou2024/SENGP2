/* Gestion des superviseurs : fonctions pures propres aux superviseurs (un seul champ « nom complet », effectifs d'équipe, messages).
 * Les règles communes (statuts, pagination, mot de passe, requêtes) viennent de investigators.js. Rien ici n'invente de donnée.
 * Le serveur revalide TOUT. Le rôle n'est jamais envoyé (imposé côté serveur) et un superviseur n'a jamais de superviseur. */
(function (root, factory) {
  var lib = factory(root.SurveyInvestigators || (typeof require === 'function' ? require('./investigators.js') : null));
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveySupervisors = lib;
})(typeof window !== 'undefined' ? window : globalThis, function (I) {
  'use strict';

  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /** Les quatre cartes viennent du récapitulatif de l'API (tous les superviseurs) ; sans lui, rien n'est affiché. */
  function cards(summary) {
    if (!summary) return null;
    return [
      { key: 'total', label: 'Tous les superviseurs', value: summary.total },
      { key: 'active', label: 'Actifs', value: summary.active },
      { key: 'suspended', label: 'Suspendus', value: summary.suspended },
      { key: 'disabled', label: 'Désactivés', value: summary.disabled },
    ];
  }
  function rangeLabel(offset, count, total) {
    if (!total || !count) return '0 résultat';
    return (offset + 1) + '–' + (offset + count) + ' sur ' + I.formatInt(total) + ' superviseur' + (total > 1 ? 's' : '');
  }

  /** « 12 enquêteurs » / « 1 enquêteur » / « Aucun enquêteur ». */
  function teamLabel(team) {
    var n = team ? team.total : 0;
    if (!n) return 'Aucun enquêteur';
    return I.formatInt(n) + ' enquêteur' + (n > 1 ? 's' : '');
  }
  /** Répartition de l'équipe par statut : « dont 10 actifs, 1 suspendu, 1 désactivé » ('' pour une équipe vide). */
  function teamBreakdown(team) {
    if (!team || !team.total) return '';
    var parts = [];
    function add(n, one, many) { if (n > 0) parts.push(I.formatInt(n) + ' ' + (n > 1 ? many : one)); }
    add(team.active, 'actif', 'actifs');
    add(team.suspended, 'suspendu', 'suspendus');
    add(team.disabled, 'désactivé', 'désactivés');
    return 'dont ' + parts.join(', ');
  }

  function commonErrors(v, e) {
    var name = I.joinName(v.name, '');
    if (!name) e.name = 'Saisissez le nom complet.';
    else if (name.length < 2) e.name = 'Le nom complet doit comporter au moins 2 caractères.';
    else if (name.length > I.NAME_MAX) e.name = 'Le nom complet doit comporter ' + I.NAME_MAX + ' caractères au plus.';
    var email = String(v.email == null ? '' : v.email).trim();
    if (!email) e.email = 'Saisissez l’adresse e-mail.';
    else if (!EMAIL_RE.test(email) || email.length > 255) e.email = 'Cette adresse e-mail n’est pas valide.';
    var zone = String(v.zone == null ? '' : v.zone).trim();
    if (zone.length > I.ZONE_MAX) e.zone = 'La zone doit comporter ' + I.ZONE_MAX + ' caractères au plus.';
    return { name: name, email: email, zone: zone };
  }

  /** Création : { name, email, zone, password }. Ni rôle ni rattachement dans la requête. */
  function validateCreate(v) {
    var e = {};
    var c = commonErrors(v, e);
    var pe = I.passwordError(v.password);
    if (pe) e.password = pe;
    if (Object.keys(e).length) return { errors: e, payload: null };
    var payload = { email: c.email, full_name: c.name, password: v.password };
    if (c.zone) payload.zone = c.zone;
    return { errors: {}, payload: payload };
  }

  /** Fiche : trois champs modifiables (nom complet, e-mail, zone vide = retirée). Jamais de rôle, de statut ni de rattachement. */
  function validateProfile(v) {
    var e = {};
    var c = commonErrors(v, e);
    if (Object.keys(e).length) return { errors: e, payload: null };
    return { errors: {}, payload: { full_name: c.name, email: c.email, zone: c.zone || null } };
  }

  /** Champs réellement modifiés (null si rien n'a changé). */
  function diffProfile(payload, current) {
    var out = {};
    var changed = false;
    ['full_name', 'email', 'zone'].forEach(function (k) {
      var before = current[k] == null ? null : current[k];
      var after = payload[k];
      if (k === 'email') { before = before && String(before).toLowerCase(); after = String(after).toLowerCase(); }
      if (after !== before) { out[k] = payload[k]; changed = true; }
    });
    return changed ? out : null;
  }

  // ---- Messages d'erreur ----
  function common(res) {
    if (res.status === 0) return 'Réseau indisponible. Vérifiez votre connexion.';
    if (res.status === 401) return 'Votre session a expiré. Reconnectez-vous.';
    if (res.status === 403) return 'Accès refusé : seul un administrateur de l’enquête peut gérer les superviseurs.';
    if (res.status === 429) return 'Trop de demandes. Patientez quelques instants avant de réessayer.';
    return '';
  }
  /** Création / modification : { field?, message }. */
  function saveError(res, action) {
    var c = common(res);
    if (c) return { message: action === 'create' && res.status === 0 ? c + ' Avant de réessayer, consultez la liste : le superviseur a peut-être déjà été créé.' : c };
    if (res.status === 409) return { field: 'email', message: 'Cette adresse e-mail est déjà utilisée par un autre compte.' };
    if (res.status === 404) return { message: 'Ce superviseur n’existe plus.' };
    if (res.status === 400) {
      var m = String(res.message || '');
      if (/password/i.test(m)) return { field: 'password', message: 'Le serveur a refusé ce mot de passe : 10 caractères au moins, 72 octets au plus.' };
      if (/email/i.test(m)) return { field: 'email', message: 'Le serveur a refusé cette adresse e-mail.' };
      return { message: 'Le serveur a refusé les informations saisies. Vérifiez le formulaire.' };
    }
    return { message: action === 'create' ? 'Une erreur du serveur est survenue. Le superviseur n’a pas été créé. Réessayez dans un instant.' : 'Une erreur du serveur est survenue. Les modifications n’ont pas été enregistrées. Réessayez dans un instant.' };
  }
  function statusError(res) {
    var c = common(res);
    if (c) return c;
    if (res.code === 'ACCOUNT_DISABLED') return 'Ce compte est désactivé : il ne peut être ni suspendu ni réactivé depuis cet écran.';
    if (res.code === 'ALREADY_IN_STATUS' || res.code === 'STATUS_CONFLICT') return 'Le statut de ce compte vient de changer. La page a été actualisée.';
    if (res.status === 404) return 'Ce superviseur n’existe plus.';
    return 'Une erreur du serveur est survenue. Le statut n’a pas été modifié. Réessayez dans un instant.';
  }
  function resetError(res) {
    var c = common(res);
    if (c) return c;
    if (res.status === 404) return 'Ce superviseur n’existe plus.';
    if (res.status === 400) return 'Le serveur a refusé ce mot de passe : 10 caractères au moins, 72 octets au plus.';
    return 'Une erreur du serveur est survenue. Le mot de passe n’a pas été réinitialisé. Réessayez dans un instant.';
  }
  function loadError(res) {
    if (res.status === 404) return { kind: 'notfound', message: 'Ce superviseur est introuvable. Le compte n’existe pas ou n’est pas un compte de superviseur.' };
    if (res.status === 400) return { kind: 'notfound', message: 'Cette adresse ne désigne aucun superviseur.' };
    if (res.status === 0) return { kind: 'error', message: 'Réseau indisponible. Vérifiez votre connexion.' };
    if (res.status === 403) return { kind: 'error', message: 'Accès refusé : seul un administrateur de l’enquête peut consulter les superviseurs.' };
    return { kind: 'error', message: 'Impossible de charger les données : une erreur du serveur est survenue.' };
  }
  function listError(res) {
    if (res.status === 0) return res.message || 'Réseau indisponible. Vérifiez votre connexion.';
    if (res.status === 403) return 'Accès refusé : seul un administrateur de l’enquête peut consulter les superviseurs.';
    return 'Impossible de charger les superviseurs.';
  }

  return {
    cards: cards, rangeLabel: rangeLabel, teamLabel: teamLabel, teamBreakdown: teamBreakdown,
    validateCreate: validateCreate, validateProfile: validateProfile, diffProfile: diffProfile,
    saveError: saveError, statusError: statusError, resetError: resetError, loadError: loadError, listError: listError,
  };
});
