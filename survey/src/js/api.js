/* SEN GP Survey : appels à l'API Enquête. Les réponses ne sont jamais injectées en HTML. */
(function () {
  'use strict';

  async function request(method, path, body, withAuth, extraHeaders) {
    var headers = { Accept: 'application/json' };
    if (extraHeaders) Object.keys(extraHeaders).forEach(function (k) { headers[k] = extraHeaders[k]; });
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (withAuth !== false) {
      var s = window.SurveySession.load();
      if (s) headers.Authorization = 'Bearer ' + s.token;
    }
    var res;
    try {
      res = await fetch(window.SURVEY_API_BASE + path, {
        method: method,
        headers: headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      return { ok: false, status: 0, message: 'Réseau indisponible. Vérifiez votre connexion.' };
    }
    var json = null;
    try { json = await res.json(); } catch (e) { /* corps vide */ }
    // Administrateur sans second facteur : toute page le renvoie vers l'activation (seule route permise).
    if (res.status === 403 && json && json.code === 'MFA_ENROLLMENT_REQUIRED' && !/securite\.html$/.test(location.pathname)) location.replace('securite.html?obligatoire=1');
    if (res.status === 401 && withAuth !== false) {
      // Jeton expiré, révoqué ou compte suspendu : retour à la connexion.
      window.SurveySession.clear();
      if (!/connexion\.html$/.test(location.pathname)) location.replace('connexion.html?expired=1');
    }
    return {
      ok: res.ok,
      status: res.status,
      data: json && json.data,
      message: json && json.message,
      meta: json && json.meta,
      code: json && json.code,
      errors: json && json.errors,
    };
  }

  function qs(params) {
    return Object.keys(params || {}).filter(function (k) { return params[k] !== undefined && params[k] !== ''; })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
  }

  /** Téléchargement d'un export CSV (réponse non JSON). Renvoie le texte, le nom de fichier, l'empreinte et le nombre de lignes annoncés par le serveur. */
  async function download(path) {
    var headers = { Accept: 'text/csv' };
    var s = window.SurveySession.load();
    if (s) headers.Authorization = 'Bearer ' + s.token;
    var res;
    try { res = await fetch(window.SURVEY_API_BASE + path, { method: 'GET', headers: headers }); }
    catch (e) { return { ok: false, status: 0, message: 'Réseau indisponible. Vérifiez votre connexion.' }; }
    if (res.status === 401) { window.SurveySession.clear(); location.replace('connexion.html?expired=1'); return { ok: false, status: 401, message: 'Session expirée.' }; }
    if (!res.ok) {
      var json = null;
      try { json = await res.json(); } catch (e) { /* corps vide */ }
      return { ok: false, status: res.status, message: (json && json.message) || 'Export impossible.', code: json && json.code };
    }
    var cd = res.headers.get('Content-Disposition') || '';
    var m = /filename="([^"]+)"/.exec(cd);
    return { ok: true, status: 200, text: await res.text(), filename: m ? m[1] : 'export.csv', sha256: res.headers.get('X-Export-Sha256'), rows: res.headers.get('X-Export-Rows') };
  }

  window.SurveyApi = {
    retentionOverview: function () { return request('GET', '/compliance/retention'); },
    erasureRequests: function () { return request('GET', '/erasure-requests'); },
    erasureRequestCreate: function (payload) { return request('POST', '/erasure-requests', payload); },
    erasureRequestUpdate: function (id, payload) { return request('PATCH', '/erasure-requests/' + encodeURIComponent(id), payload); },
    questionnairesList: function () { return request('GET', '/questionnaires'); },
    questionnaireGet: function (id) { return request('GET', '/questionnaires/' + encodeURIComponent(id)); },
    questionnaireCreate: function (payload) { return request('POST', '/questionnaires', payload); },
    questionnaireSave: function (id, definition) { return request('PUT', '/questionnaires/' + encodeURIComponent(id), { definition: definition }); },
    questionnairePublish: function (id, consentValidated) { return request('POST', '/questionnaires/' + encodeURIComponent(id) + '/publish', { consent_validated: consentValidated === true }); },
    questionnaireRetire: function (id) { return request('POST', '/questionnaires/' + encodeURIComponent(id) + '/retire', {}); },
    login2fa: function (mfaToken, code) { return request('POST', '/auth/login/2fa', { mfa_token: mfaToken, code: code }, false); },
    acceptInvitation: function (token, password) { return request('POST', '/auth/invitation/accept', { token: token, password: password }, false); },
    forgotPassword: function (email) { return request('POST', '/auth/forgot-password', { email: email }, false); },
    resetPasswordWithToken: function (token, password) { return request('POST', '/auth/reset-password', { token: token, password: password }, false); },
    mfaStatus: function () { return request('GET', '/auth/2fa'); },
    mfaBegin: function () { return request('POST', '/auth/2fa/begin', {}); },
    mfaConfirm: function (code) { return request('POST', '/auth/2fa/confirm', { code: code }); },
    mfaDisable: function (password, code) { return request('POST', '/auth/2fa/disable', { password: password, code: code }); },
    resetMfa: function (id) { return request('POST', '/accounts/' + encodeURIComponent(id) + '/reset-2fa', {}); },
    inviteAccount: function (id) { return request('POST', '/accounts/' + encodeURIComponent(id) + '/invite', {}); },
    importAccounts: function (csv, commit) { return request('POST', '/accounts/import', { csv: csv, commit: !!commit }); },
    notifications: function (params) { var q = qs(params); return request('GET', '/notifications' + (q ? '?' + q : '')); },
    notificationsRead: function (body) { return request('POST', '/notifications/read', body); },
    reportingOverview: function () { return request('GET', '/reporting/overview'); },
    campaignResults: function (id, params) { var q = qs(params); return request('GET', '/campaigns/' + encodeURIComponent(id) + '/results' + (q ? '?' + q : '')); },
    campaignCrosstab: function (id, params) { return request('GET', '/campaigns/' + encodeURIComponent(id) + '/crosstab?' + qs(params)); },
    exportCampaign: function (id, params) { var q = qs(params); return download('/campaigns/' + encodeURIComponent(id) + '/export' + (q ? '?' + q : '')); },
    login: function (email, password) { return request('POST', '/auth/login', { email: email, password: password }, false); },
    me: function () { return request('GET', '/auth/me'); },
    changePassword: function (current, next) {
      return request('POST', '/auth/change-password', { current_password: current, new_password: next });
    },
    accounts: function () { return request('GET', '/accounts'); },
    activeQuestionnaire: function (campaignId) { return request('GET', '/questionnaires/active' + (campaignId ? '?campaign_id=' + encodeURIComponent(campaignId) : '')); },
    myCampaigns: function () { return request('GET', '/me/campaigns'); },
    campaignProgress: function (id) { return request('GET', '/campaigns/' + encodeURIComponent(id) + '/progress'); },
    campaignAssignments: function (id) { return request('GET', '/campaigns/' + encodeURIComponent(id) + '/assignments'); },
    assignInvestigator: function (id, payload) { return request('POST', '/campaigns/' + encodeURIComponent(id) + '/assignments', payload); },
    endAssignment: function (id, aid) { return request('POST', '/campaigns/' + encodeURIComponent(id) + '/assignments/' + encodeURIComponent(aid) + '/end', {}); },
    campaignAction: function (id, action, body) { return request('POST', '/campaigns/' + encodeURIComponent(id) + '/' + action, body || {}); },
    zones: function () { return request('GET', '/zones'); },
    reviewQueue: function (params) {
      var qs = Object.keys(params || {}).filter(function (k) { return params[k] !== undefined && params[k] !== ''; }).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
      return request('GET', '/reviews/queue' + (qs ? '?' + qs : ''));
    },
    reviewQuality: function (campaignId) { return request('GET', '/reviews/quality' + (campaignId ? '?campaign_id=' + encodeURIComponent(campaignId) : '')); },
    reviewDetail: function (id) { return request('GET', '/reviews/responses/' + encodeURIComponent(id)); },
    reviewDecision: function (id, body) { return request('POST', '/reviews/responses/' + encodeURIComponent(id), body); },
    createZone: function (payload) { return request('POST', '/zones', payload); },
    submitInterview: function (payload) { return request('POST', '/responses', payload); },
    campaigns: function (params) {
      var qs = Object.keys(params || {}).filter(function (k) { return params[k] !== undefined && params[k] !== ''; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
      return request('GET', '/campaigns' + (qs ? '?' + qs : ''));
    },
    publishedQuestionnaires: function () { return request('GET', '/questionnaires/published'); },
    // `key` : clé d'idempotence (UUID v4) de CETTE intention de création : la même clé est renvoyée à chaque nouvel essai.
    createCampaign: function (payload, key) {
      return request('POST', '/campaigns', payload, true, key ? { 'Idempotency-Key': key } : undefined);
    },
    campaign: function (id) { return request('GET', '/campaigns/' + encodeURIComponent(id)); },
    updateCampaignTarget: function (id, value) { return request('PATCH', '/campaigns/' + encodeURIComponent(id) + '/target', { target_interviews: value }); },
    investigators: function (params) {
      var qs = Object.keys(params || {}).filter(function (k) { return params[k] !== undefined && params[k] !== ''; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
      return request('GET', '/investigators' + (qs ? '?' + qs : ''));
    },
    investigator: function (id) { return request('GET', '/investigators/' + encodeURIComponent(id)); },
    createInvestigator: function (payload) { return request('POST', '/investigators', payload); },
    updateInvestigator: function (id, payload) { return request('PATCH', '/investigators/' + encodeURIComponent(id), payload); },
    setInvestigatorStatus: function (id, status) { return request('POST', '/investigators/' + encodeURIComponent(id) + '/status', { status: status }); },
    resetPassword: function (id, password) { return request('POST', '/accounts/' + encodeURIComponent(id) + '/reset-password', { password: password }); },
    supervisors: function (params) {
      var qs = Object.keys(params || {}).filter(function (k) { return params[k] !== undefined && params[k] !== ''; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
      return request('GET', '/supervisors' + (qs ? '?' + qs : ''));
    },
    supervisor: function (id) { return request('GET', '/supervisors/' + encodeURIComponent(id)); },
    createSupervisor: function (payload) { return request('POST', '/supervisors', payload); },
    updateSupervisor: function (id, payload) { return request('PATCH', '/supervisors/' + encodeURIComponent(id), payload); },
    setSupervisorStatus: function (id, status) { return request('POST', '/supervisors/' + encodeURIComponent(id) + '/status', { status: status }); },
    responses: function (limit, offset) { return request('GET', '/responses?limit=' + (limit || 50) + (offset ? '&offset=' + offset : '')); },
  };
})();
