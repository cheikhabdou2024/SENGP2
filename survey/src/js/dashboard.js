/* Tableau de bord administrateur : calculs à partir des SEULES données des API existantes
 * (comptes et liste des réponses). Rien n'est inventé : ce qui n'est pas calculable reste « indisponible ».
 *
 * Règles (voir docs/survey/dashboard-rules.md) :
 *  - Un « entretien soumis » est une réponse envoyée avec un questionnaire : statut submitted, valid ou flagged.
 *    Brouillon (consentement seul) et rejeté ne comptent pas. Le compteur ne dénombre PAS des personnes distinctes.
 *  - Une période est un nombre de JOURS CALENDAIRES en heure de Dakar (Africa/Dakar, UTC+0 toute l'année), aujourd'hui inclus.
 *    La période précédente est la fenêtre de même longueur qui la précède immédiatement. Bornes incluses (jour entier).
 *  - Un entretien est daté par submitted_at (à défaut created_at).
 *  - Lecture limitée à MAX_PAGES pages de PAGE entretiens (les plus récents). Si la limite est atteinte, les données sont
 *    PARTIELLES : les nombres issus des entretiens sont des minimums et aucune variation n'est présentée. */
(function (root, factory) {
  var lib = factory();
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveyDashboard = lib;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  var DAY = 24 * 3600 * 1000;
  var TZ = 'Africa/Dakar';
  var COUNTED = { submitted: 1, valid: 1, flagged: 1 };
  var PAGE = 100;      // maximum accepté par l'API
  var MAX_PAGES = 20;  // garde-fou : 2 000 entretiens lus au plus par chargement

  /** Lit tous les entretiens page par page. fetchPage(limit, offset) -> Promise<{ok, data, message}>.
   *  partial = true dès que MAX_PAGES pages pleines ont été lues : on ne peut pas savoir s'il en reste (cas de
   *  2 000 exactement compris, par prudence). */
  function loadAll(fetchPage) {
    var rows = [];
    function page(i) {
      return fetchPage(PAGE, i * PAGE).then(function (r) {
        if (!r.ok) return { ok: false, message: r.message };
        var data = r.data || [];
        rows = rows.concat(data);
        if (data.length === PAGE) {
          if (i + 1 >= MAX_PAGES) return { ok: true, rows: rows, partial: true };
          return page(i + 1);
        }
        return { ok: true, rows: rows, partial: false };
      });
    }
    return page(0);
  }

  var PERIODS = [
    { key: 'all', label: 'Toutes les dates', days: null },
    { key: '7', label: '7 derniers jours', days: 7 },
    { key: '30', label: '30 derniers jours', days: 30 },
    { key: '90', label: '90 derniers jours', days: 90 },
  ];
  function periodByKey(key) {
    for (var i = 0; i < PERIODS.length; i++) if (PERIODS[i].key === key) return PERIODS[i];
    return PERIODS[0];
  }

  // ---- Jours calendaires en heure de Dakar (indépendant du fuseau de l'appareil) ----
  var fmt = null;
  function parts(ms) {
    if (!fmt) fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
    var out = {};
    fmt.formatToParts(new Date(ms)).forEach(function (p) { out[p.type] = p.value; });
    return out;
  }
  /** Numéro de jour (jours depuis 1970) du jour calendaire de Dakar contenant cet instant. NaN si date invalide. */
  function dayNumber(ms) {
    if (typeof ms !== 'number' || isNaN(ms)) return NaN;
    var p = parts(ms);
    return Date.UTC(+p.year, +p.month - 1, +p.day) / DAY;
  }
  function dayLabel(n) {
    var d = new Date(n * DAY);
    return ('0' + d.getUTCDate()).slice(-2) + '/' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '/' + d.getUTCFullYear();
  }
  /** Fenêtres de jours { cur:[a,b], prev:[c,d] } pour N jours, aujourd'hui inclus. */
  function windows(days, now) {
    var today = dayNumber(now);
    return { cur: [today - days + 1, today], prev: [today - 2 * days + 1, today - days] };
  }
  /** Texte de la période affichée, ex. « du 24/06/2026 au 30/06/2026 (heure de Dakar) ». */
  function describe(days, now) {
    if (!days) return 'Depuis le début de la collecte';
    var w = windows(days, now).cur;
    return 'Du ' + dayLabel(w[0]) + ' au ' + dayLabel(w[1]) + ' (heure de Dakar)';
  }

  function when(r) { return new Date(r.submitted_at || r.created_at).getTime(); }
  function counted(responses) {
    return (responses || []).filter(function (r) { return COUNTED[r.status] && r.questionnaire_version; });
  }
  function inWindow(list, win) {
    return list.filter(function (r) { var d = dayNumber(when(r)); return d >= win[0] && d <= win[1]; });
  }
  function inPeriod(list, days, now) { return days ? inWindow(list, windows(days, now).cur) : list; }

  /** Entretiens soumis sur la période + variation par rapport à la période précédente (si calculable et si les données sont complètes). */
  function interviews(responses, days, now, partial) {
    var all = counted(responses);
    if (!days) return { count: all.length, previous: null, delta: null, ranged: false, partial: !!partial };
    var w = windows(days, now);
    var cur = inWindow(all, w.cur).length;
    var prev = inWindow(all, w.prev).length;
    // Données partielles : la période précédente (plus ancienne) peut être incomplète, donc aucune variation.
    var delta = !partial && prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null;
    return { count: cur, previous: prev, delta: delta, ranged: true, partial: !!partial };
  }

  /** Comptes activés (statut active) sur le total des enquêteurs, et parmi eux ceux ayant réalisé au moins un entretien sur la période. */
  function investigators(accounts, responses, days, now, partial) {
    var inv = (accounts || []).filter(function (a) { return a.role === 'investigator'; });
    var activeIds = {};
    inv.forEach(function (a) { if (a.status === 'active') activeIds[a.id] = true; });
    var activated = Object.keys(activeIds).length;
    var withInterviews = null;
    if (responses) {
      var seen = {};
      inPeriod(counted(responses), days, now).forEach(function (r) { if (activeIds[r.investigator_id]) seen[r.investigator_id] = true; });
      withInterviews = Object.keys(seen).length;
    }
    return { activated: activated, total: inv.length, withInterviews: withInterviews, partial: !!partial && withInterviews !== null };
  }

  /** Équipes = enquêteurs regroupés par superviseur. Pas d'objectif connu : pas de progression inventée. */
  function teams(accounts, responses, days, now, partial) {
    var accs = accounts || [];
    var byId = {};
    accs.forEach(function (a) { byId[a.id] = a; });
    var perInv = {};
    inPeriod(counted(responses), days, now).forEach(function (r) { perInv[r.investigator_id] = (perInv[r.investigator_id] || 0) + 1; });
    var groups = {};
    accs.filter(function (a) { return a.role === 'investigator'; }).forEach(function (a) {
      var key = a.supervisor_id && byId[a.supervisor_id] ? a.supervisor_id : '_none';
      var g = groups[key];
      if (!g) {
        var sup = key === '_none' ? null : byId[key];
        g = groups[key] = { name: sup ? (sup.zone || 'Équipe de ' + sup.full_name) : 'Sans superviseur', investigators: 0, interviews: 0 };
      }
      g.investigators += 1;
      g.interviews += perInv[a.id] || 0;
    });
    var isPartial = !!partial;
    return Object.keys(groups).map(function (k) { groups[k].partial = isPartial; return groups[k]; })
      .sort(function (a, b) { return b.interviews - a.interviews || a.name.localeCompare(b.name, 'fr'); });
  }

  /** Date (jj/mm/aaaa, heure de Dakar) du plus ancien entretien lu ; null s'il n'y en a pas de datable. */
  function oldestDate(responses) {
    var min = NaN;
    (responses || []).forEach(function (r) {
      var d = dayNumber(when(r));
      if (!isNaN(d) && (isNaN(min) || d < min)) min = d;
    });
    return isNaN(min) ? null : dayLabel(min);
  }

  function formatInt(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); }

  function initials(name) {
    var p = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '?';
    return (p[0][0] + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
  }

  return {
    PAGE: PAGE, MAX_PAGES: MAX_PAGES, loadAll: loadAll, TZ: TZ, PERIODS: PERIODS, periodByKey: periodByKey, dayNumber: dayNumber, windows: windows, describe: describe,
    oldestDate: oldestDate, interviews: interviews, investigators: investigators, teams: teams, formatInt: formatInt, initials: initials, counted: counted,
  };
});
