/* Gestion des campagnes : fonctions pures (requêtes, périodes, libellés, dates). Rien ici n'invente de donnée.
 *
 * Effectifs : « Superviseurs » et « Enquêteurs » sont des effectifs OBSERVÉS (comptes ayant réellement soumis des entretiens
 * dans la campagne), pas des effectifs AFFECTÉS : l'affectation des équipes n'existe pas encore. */
(function (root, factory) {
  var lib = factory(root.SurveyDashboard || (typeof require === 'function' ? require('./dashboard.js') : null));
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveyCampaigns = lib;
})(typeof window !== 'undefined' ? window : globalThis, function (D) {
  'use strict';

  var PAGE_SIZE = 10;
  var STATUS = {
    active: { label: 'En cours', cls: 'st-active', icon: 'i-play' },
    paused: { label: 'En pause', cls: 'st-paused', icon: 'i-pause' },
    draft: { label: 'Brouillon', cls: 'st-draft', icon: 'i-doc' },
    closed: { label: 'Terminée', cls: 'st-closed', icon: 'i-check' },
  };
  var STATUS_OPTIONS = [
    { value: '', label: 'Tous les statuts' },
    { value: 'active', label: 'En cours' },
    { value: 'paused', label: 'En pause' },
    { value: 'draft', label: 'Brouillons' },
    { value: 'closed', label: 'Terminées' },
  ];
  var PERIOD_OPTIONS = [
    { value: 'all', label: 'Toutes les périodes' },
    { value: '30', label: '30 derniers jours' },
    { value: '90', label: '90 derniers jours' },
    { value: '365', label: '12 derniers mois' },
    { value: 'year', label: 'Année en cours' },
  ];
  var MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

  function pad(n) { return ('0' + n).slice(-2); }
  function iso(dayNumber) {
    var d = new Date(dayNumber * 86400000);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }

  /** Fenêtre { from, to } (YYYY-MM-DD, jours calendaires de Dakar, aujourd'hui inclus) ; null pour « toutes les périodes ». */
  function periodRange(key, now) {
    if (!key || key === 'all') return null;
    var today = D.dayNumber(now);
    if (key === 'year') {
      var y = new Date(today * 86400000).getUTCFullYear();
      return { from: y + '-01-01', to: y + '-12-31' };
    }
    var days = parseInt(key, 10);
    if (!(days > 0)) return null;
    return { from: iso(today - days + 1), to: iso(today) };
  }

  /** Paramètres de l'API à partir de l'état des filtres. */
  function buildParams(state, now) {
    var p = { limit: state.limit || PAGE_SIZE, offset: state.offset || 0, sort: state.sort || 'created', dir: state.dir || 'desc' };
    var q = (state.q || '').trim();
    if (q) p.q = q;
    if (state.status) p.status = state.status;
    var r = periodRange(state.period, now);
    if (r) { p.from = r.from; p.to = r.to; }
    return p;
  }

  function hasFilters(state) {
    return !!((state.q || '').trim() || state.status || (state.period && state.period !== 'all'));
  }

  /** « 2025-01-31 » -> « 31 janv. 2025 » (sans fuseau : une date de calendrier reste la même partout). */
  function formatDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    if (!m) return '';
    return m[3] + ' ' + MONTHS[parseInt(m[2], 10) - 1] + ' ' + m[1];
  }

  /** Deux lignes pour la colonne Période. */
  function periodLines(c) {
    var a = formatDate(c.starts_on);
    var b = formatDate(c.ends_on);
    if (a && b) return [a + ' –', b];
    if (a) return ['Dès le ' + a, 'Fin non définie'];
    if (b) return ['Début non défini', 'Jusqu’au ' + b];
    return ['Dates non définies'];
  }

  function formatInt(n) { return D.formatInt(n); }

  /** Plage affichée sous le tableau : « 1–10 sur 23 ». */
  function rangeLabel(offset, count, total) {
    if (!total || !count) return '0 résultat';
    return (offset + 1) + '–' + (offset + count) + ' sur ' + formatInt(total);
  }

  /** Les quatre cartes viennent du récapitulatif de l'API ; sans lui, rien n'est affiché. */
  function cards(summary) {
    if (!summary) return null;
    return [
      { key: 'total', label: 'Campagnes au total', value: summary.total },
      { key: 'active', label: 'En cours', value: summary.active },
      { key: 'draft', label: 'Brouillons', value: summary.draft },
      { key: 'closed', label: 'Terminées', value: summary.closed },
    ];
  }

  // ---- Formulaire de création (le serveur revalide TOUT : ces contrôles ne sont qu'une aide à la saisie) ----
  var NAME_MIN = 3, NAME_MAX = 160, DESC_MAX = 300, TARGET_MAX = 2147483647;

  /** « AAAA-MM-JJ » correspondant à un vrai jour de calendrier (29 février compris). */
  function isValidDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    if (!m) return false;
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
  }

  /**
   * values : { name, description, starts_on, ends_on, questionnaire_id, target (texte saisi), targetBadInput (le navigateur
   * a refusé la saisie) }, versions : liste des versions publiées proposées.
   * Renvoie { errors: { champ: message }, payload } ; payload est null s'il y a des erreurs.
   */
  function validateForm(values, versions) {
    var e = {};
    var name = String(values.name == null ? '' : values.name).trim();
    if (!name) e.name = 'Saisissez le nom de la campagne.';
    else if (name.length < NAME_MIN) e.name = 'Le nom doit comporter au moins ' + NAME_MIN + ' caractères.';
    else if (name.length > NAME_MAX) e.name = 'Le nom doit comporter ' + NAME_MAX + ' caractères au plus.';

    var desc = String(values.description == null ? '' : values.description).trim();
    if (desc.length > DESC_MAX) e.description = 'La description doit comporter ' + DESC_MAX + ' caractères au plus.';

    var st = values.starts_on || '';
    var en = values.ends_on || '';
    if (!st) e.starts_on = 'Choisissez la date de début.';
    else if (!isValidDate(st)) e.starts_on = 'Cette date de début n’est pas valide.';
    if (!en) e.ends_on = 'Choisissez la date de fin.';
    else if (!isValidDate(en)) e.ends_on = 'Cette date de fin n’est pas valide.';
    else if (!e.starts_on && en < st) e.ends_on = 'La date de fin doit être postérieure ou égale à la date de début.';

    var qid = values.questionnaire_id || '';
    var known = (versions || []).some(function (v) { return v.id === qid; });
    if (!versions || !versions.length) e.questionnaire_id = 'Aucun questionnaire publié n’est disponible.';
    else if (!qid) e.questionnaire_id = 'Sélectionnez la version du questionnaire à associer.';
    else if (!known) e.questionnaire_id = 'Cette version n’est plus disponible : sélectionnez-en une autre.';

    var raw = String(values.target == null ? '' : values.target).trim();
    var target = null;
    if (values.targetBadInput) e.target_interviews = 'Saisissez un nombre entier positif (par exemple 2000), ou laissez le champ vide.';
    else if (raw !== '') {
      if (!/^\d+$/.test(raw) || +raw < 1 || +raw > TARGET_MAX) e.target_interviews = 'Saisissez un nombre entier positif (par exemple 2000), ou laissez le champ vide.';
      else target = parseInt(raw, 10);
    }

    if (Object.keys(e).length) return { errors: e, payload: null };
    var payload = { name: name, starts_on: st, ends_on: en, questionnaire_id: qid };
    if (desc) payload.description = desc;
    if (target !== null) payload.target_interviews = target;
    return { errors: {}, payload: payload };
  }

  // ---- Clé d'idempotence de la création (une par intention de création ; voir nouvelle-campagne.js) ----
  var UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  function isIdempotencyKey(s) { return UUID_V4.test(String(s || '')); }
  /** UUID v4 aléatoire (crypto.randomUUID, sinon getRandomValues). `cryptoLike` permet de le tester. */
  function newIdempotencyKey(cryptoLike) {
    var c = cryptoLike || (typeof window !== 'undefined' && window.crypto) || globalThis.crypto;
    if (c && c.randomUUID) return c.randomUUID();
    var b = new Uint8Array(16);
    c.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  /**
   * Message compréhensible pour une réponse d'erreur du serveur, et champ concerné s'il y en a un.
   * `renewKey` : la clé d'idempotence ne doit plus servir (le serveur l'a déjà liée à un autre contenu, ou l'a refusée).
   */
  function serverError(res) {
    var status = res.status;
    if (status === 0) {
      // La réponse a pu se perdre APRÈS la création : on ne prétend pas que rien n'a été créé. La clé d'idempotence rend le nouvel essai sans danger.
      return { message: 'Réseau indisponible. Vérifiez votre connexion. La campagne a peut-être déjà été créée ; vous pouvez réessayer sans risque : votre demande est protégée contre les doublons.' };
    }
    if (res.code === 'IDEMPOTENCY_KEY_REUSED') {
      return { renewKey: true, message: 'Une demande précédente a déjà été enregistrée avec un contenu différent. Consultez la liste des campagnes : si la campagne existe déjà, ne la recréez pas. Sinon, vérifiez le formulaire et enregistrez de nouveau.' };
    }
    if (res.code === 'INVALID_IDEMPOTENCY_KEY') {
      return { renewKey: true, message: 'La demande n’a pas pu être identifiée. Enregistrez de nouveau.' };
    }
    if (res.code === 'NAME_TAKEN' || status === 409) {
      return { field: 'name', message: 'Ce nom est déjà utilisé par une autre campagne. Les majuscules et les accents ne comptent pas : « Réseau » et « reseau » sont le même nom. Choisissez un autre nom.' };
    }
    if (res.code === 'INVALID_DATES') return { field: 'ends_on', message: 'La date de fin doit être postérieure ou égale à la date de début.' };
    if (res.code === 'INVALID_QUESTIONNAIRE') return { field: 'questionnaire_id', message: 'Cette version de questionnaire n’est pas valide ou n’est plus publiée. Actualisez la liste et sélectionnez-en une autre.' };
    if (res.code === 'DATES_REQUIRED') return { field: 'starts_on', message: 'Les dates de début et de fin sont obligatoires.' };
    if (res.code === 'INVALID_TARGET') return { field: 'target_interviews', message: 'L’objectif doit être un nombre entier positif.' };
    if (status === 400) {
      var map = { name: 'name', description: 'description', starts_on: 'starts_on', ends_on: 'ends_on', questionnaire_id: 'questionnaire_id', target_interviews: 'target_interviews' };
      var errs = res.errors || [];
      for (var i = 0; i < errs.length; i++) {
        var text = String(errs[i].field || errs[i].path || '') + ' ' + String(errs[i].message || '');
        for (var k in map) if (new RegExp('\\b' + k + '\\b').test(text)) return { field: map[k], message: 'Le serveur a refusé cette valeur. Vérifiez le champ indiqué.' };
      }
      return { message: 'Le serveur a refusé les informations saisies. Vérifiez le formulaire.' };
    }
    if (status === 401) return { message: 'Votre session a expiré. Reconnectez-vous.' };
    if (status === 403) return { message: 'Accès refusé : seul un administrateur de l’enquête peut créer une campagne.' };
    if (status === 429) return { message: 'Trop de demandes. Patientez quelques instants avant de réessayer.' };
    return { message: 'Une erreur du serveur est survenue. La campagne n’a pas été créée. Réessayez dans un instant.' };
  }

  /** Libellé d'une version proposée : « Titre — Version N ». */
  function versionLabel(v) {
    return (v.title || 'Questionnaire sans titre') + ' — Version ' + v.version;
  }


  // ---- Détail d'une campagne (les valeurs viennent toujours de l'API ; rien n'est inventé ici) ----
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function isUuid(s) { return UUID_RE.test(String(s || '')); }

  var QUESTIONNAIRE_STATE = { published: 'Version publiée', draft: 'Version non publiée', retired: 'Version retirée' };

  /** Progression : jamais de pourcentage sans objectif ; la barre est plafonnée à 100 %, le texte garde la valeur réelle. */
  function progressView(interviews, target) {
    var n = interviews > 0 ? interviews : 0;
    if (target === null || target === undefined || !(target > 0)) {
      return { defined: false, percent: null, bar: 0, label: 'Objectif non défini', detail: formatInt(n) + ' entretien' + (n > 1 ? 's' : '') + ' soumis' };
    }
    var pct = Math.round((n * 100) / target);
    return {
      defined: true,
      percent: pct,
      bar: Math.max(0, Math.min(100, pct)),
      label: pct + ' %',
      detail: formatInt(n) + ' sur ' + formatInt(target) + ' entretiens' + (pct > 100 ? ' — objectif dépassé' : ''),
    };
  }

  /** Modèle d'affichage de l'écran de détail, à partir de la réponse GET /campaigns/:id. */
  function detailView(d) {
    var st = STATUS[d.status] || { label: String(d.status), cls: '', icon: 'i-doc' };
    var hasTarget = d.target_interviews !== null && d.target_interviews !== undefined;
    var editable = d.status === 'draft' && d.target_editable === true;
    var q = d.questionnaire || null;
    return {
      status: st,
      description: d.description || 'Aucune description.',
      start: formatDate(d.starts_on) || 'À définir',
      end: formatDate(d.ends_on) || 'À définir',
      interviews: formatInt(d.interviews),
      hasInterviews: d.interviews > 0,
      hasTarget: hasTarget,
      target: hasTarget ? formatInt(d.target_interviews) : 'Objectif non défini',
      progress: progressView(d.interviews, hasTarget ? d.target_interviews : null),
      editable: editable,
      targetNote: editable
        ? 'L’objectif peut être modifié tant que la campagne reste en brouillon. Après activation, il sera verrouillé.'
        : 'L’objectif est verrouillé : la campagne a été activée, il ne peut plus être modifié.',
      questionnaire: q && {
        title: q.title || 'Questionnaire sans titre',
        version: 'V' + q.version,
        versionLong: 'Version ' + q.version,
        state: QUESTIONNAIRE_STATE[q.status] || 'État inconnu',
        note: q.status === 'published' ? 'Version publiée — référence conservée pour cette campagne.' : 'Référence conservée pour cette campagne.',
      },
    };
  }

  /** Saisie de l'objectif : '' = retirer l'objectif (null) ; sinon entier positif. Le serveur revalide tout. */
  function parseTarget(raw, badInput) {
    var msg = 'Saisissez un nombre entier positif (par exemple 1500), ou laissez le champ vide pour retirer l’objectif.';
    var t = String(raw == null ? '' : raw).trim();
    if (badInput) return { ok: false, error: msg };
    if (t === '') return { ok: true, value: null };
    if (!/^\d+$/.test(t) || +t < 1 || +t > TARGET_MAX) return { ok: false, error: msg };
    return { ok: true, value: parseInt(t, 10) };
  }

  /** Message pour une erreur de la modification de l'objectif. */
  function targetError(res) {
    var s = res.status;
    if (s === 0) return 'Réseau indisponible. L’objectif n’a pas été modifié : vérifiez votre connexion puis réessayez.';
    if (res.code === 'TARGET_LOCKED' || s === 409) return 'L’objectif est verrouillé : la campagne n’est plus un brouillon. Rechargez la page pour voir son état actuel.';
    if (s === 404) return 'Cette campagne n’existe plus.';
    if (s === 400) return 'Le serveur a refusé cette valeur : saisissez un nombre entier positif, ou laissez le champ vide.';
    if (s === 401) return 'Votre session a expiré. Reconnectez-vous.';
    if (s === 403) return 'Accès refusé : seul un administrateur de l’enquête peut modifier l’objectif.';
    if (s === 429) return 'Trop de demandes. Patientez quelques instants avant de réessayer.';
    return 'Une erreur du serveur est survenue. L’objectif n’a pas été modifié. Réessayez dans un instant.';
  }

  /** Message pour le chargement du détail : introuvable, accès, erreur serveur, réseau. */
  function loadError(res) {
    var s = res.status;
    if (s === 404) return { kind: 'notfound', message: 'Cette campagne est introuvable. Elle a peut-être été supprimée.' };
    if (s === 0) return { kind: 'error', message: 'Réseau indisponible. Vérifiez votre connexion.' };
    if (s === 403) return { kind: 'error', message: 'Accès refusé : seul un administrateur de l’enquête peut consulter une campagne.' };
    if (s === 400) return { kind: 'notfound', message: 'Cette adresse ne désigne aucune campagne.' };
    return { kind: 'error', message: 'Impossible de charger la campagne : une erreur du serveur est survenue.' };
  }

  return {
    isUuid: isUuid, progressView: progressView, detailView: detailView, parseTarget: parseTarget, targetError: targetError, loadError: loadError,
    NAME_MIN: NAME_MIN, NAME_MAX: NAME_MAX, DESC_MAX: DESC_MAX, TARGET_MAX: TARGET_MAX,
    isIdempotencyKey: isIdempotencyKey, newIdempotencyKey: newIdempotencyKey,
    isValidDate: isValidDate, validateForm: validateForm, serverError: serverError, versionLabel: versionLabel,
    PAGE_SIZE: PAGE_SIZE, STATUS: STATUS, STATUS_OPTIONS: STATUS_OPTIONS, PERIOD_OPTIONS: PERIOD_OPTIONS,
    periodRange: periodRange, buildParams: buildParams, hasFilters: hasFilters, formatDate: formatDate, periodLines: periodLines,
    rangeLabel: rangeLabel, cards: cards, formatInt: formatInt,
  };
});
