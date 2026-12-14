/* Coque commune des pages d'administration : nom du compte, menu du compte et menu latéral (tablette, mobile).
 * Chargée après session.js et guard.js. Aucune donnée d'enquête ici. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var S = window.SurveySession.load();

  function initials(name) {
    var p = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '?';
    return (p[0][0] + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
  }

  if (S) {
    var label = window.SurveySession.labelFor(S.account.role);
    $('user-name').textContent = S.account.full_name;
    $('user-role').textContent = label;
    $('avatar').textContent = initials(S.account.full_name);
    $('user-btn').setAttribute('aria-label', 'Compte de ' + S.account.full_name + ' (' + label + ')');
  }

  function setOpen(btn, panel, open) {
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    panel.hidden = !open;
  }
  var userBtn = $('user-btn');
  var userMenu = $('user-menu');
  userBtn.addEventListener('click', function (e) { e.stopPropagation(); setOpen(userBtn, userMenu, userMenu.hidden); });
  document.addEventListener('click', function (e) { if (!userMenu.hidden && !userMenu.contains(e.target)) setOpen(userBtn, userMenu, false); });

  var side = $('sidebar');
  var scrim = $('scrim');
  var toggle = $('menu-toggle');
  function setSide(open) {
    side.classList.toggle('is-open', open);
    scrim.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.setAttribute('aria-label', open ? 'Fermer le menu' : 'Ouvrir le menu');
  }
  toggle.addEventListener('click', function () { setSide(!side.classList.contains('is-open')); });
  scrim.addEventListener('click', function () { setSide(false); });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    setSide(false);
    if (!userMenu.hidden) { setOpen(userBtn, userMenu, false); userBtn.focus(); }
  });
})();
