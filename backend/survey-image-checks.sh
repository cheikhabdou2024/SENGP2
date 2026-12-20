#!/usr/bin/env bash
# Contrôles des images SEN GP Survey AVANT toute publication (utilisé par le buildspec CodeBuild ; à lancer depuis la racine de l'archive).
#   survey-image-checks.sh run <image-B> <image-A>   contrôles statiques + démarrage réel des deux conteneurs (nécessite Docker)
#   survey-image-checks.sh static <image-B> <image-A>
#   survey-image-checks.sh behavior-b <url-de-base>  vérifie une instance de l'image B déjà démarrée (sans base de données)
#   survey-image-checks.sh behavior-a <url-de-base> <jeton>   vérifie une instance de l'image A déjà démarrée
# Tout échec arrête le script avec un code non nul (set -e) : aucune image ne doit être poussée dans ce cas.
set -euo pipefail

fail() { echo "CHECK FAILED: $*" >&2; exit 1; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }
expect() { # expect <attendu> <description> <curl args...>
  local want="$1" what="$2"; shift 2
  local got; got="$(code "$@")" || got="curl-error"
  [ "$got" = "$want" ] || fail "$what: expected HTTP $want, got $got"
}
wait_health() { # wait_health <url>
  local i
  for i in $(seq 1 40); do
    if curl -fsS --max-time 5 "$1/api/v1/survey/health" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  fail "the service did not answer on $1/api/v1/survey/health"
}

behavior_b() {
  local u="$1"
  wait_health "$u"
  expect 200 "B health" "$u/api/v1/survey/health"
  # Aucune route de SEN GP, aucune route de diagnostic, même avec un en-tête de jeton.
  for p in /health /api/v1/health /api/v1/auth/login /api/v1/missions /api/v1/payments/webhook /api/v1/survey/_proxy-diagnostic; do
    expect 404 "B unknown route $p" "$u$p"
  done
  expect 404 "B diagnostic with a token header" -H 'X-Diag-Token: any-token-value' "$u/api/v1/survey/_proxy-diagnostic"
}

behavior_a() {
  local u="$1" t="$2"
  [ "${#t}" -ge 32 ] || fail "diagnostic token too short"
  wait_health "$u"
  expect 200 "A health" "$u/api/v1/survey/health"
  expect 404 "A diagnostic without token" "$u/api/v1/survey/_proxy-diagnostic"
  expect 404 "A diagnostic with a wrong token" -H 'X-Diag-Token: wrong-token' "$u/api/v1/survey/_proxy-diagnostic"
  # Aucune route métier n'est servie par l'image A.
  for p in /api/v1/survey/campaigns /api/v1/survey/questionnaires/active /api/v1/survey/auth/login /api/v1/survey/ready /api/v1/auth/login /health; do
    expect 404 "A business route $p" "$u$p"
  done
  expect 204 "A diagnostic with the token (first use)" -H "X-Diag-Token: $t" "$u/api/v1/survey/_proxy-diagnostic"
  expect 404 "A diagnostic with the token (second use: single use)" -H "X-Diag-Token: $t" "$u/api/v1/survey/_proxy-diagnostic"
}

static_checks() {
  local B="$1" A="$2"
  # Image B : pas de diagnostic, pas de code SEN GP, pas de dépendance tierce, pas de secret.
  docker run --rm --entrypoint sh "$B" -c '
    set -e
    test ! -e dist/survey/diagnostic.js
    if grep -rIliE "x-diag-|proxy_diagnostic|createDiagnosticApp" dist; then echo "diagnostic traces found" >&2; exit 1; fi
    test ! -e dist/app.js && test ! -d dist/routes && test ! -d dist/controllers && test ! -d dist/config
    for p in redis aws-sdk twilio nodemailer socket.io multer winston stripe qrcode axios express-rate-limit; do test ! -d node_modules/$p; done
    test ! -e .env
    if grep -rIlE "postgres(ql)?://[^[:space:]]+:[^[:space:]]+@" dist certs; then echo "connection string found" >&2; exit 1; fi
    test -f certs/rds-global-bundle.pem && test -f dist/survey/migrations/007_rate_limiter.sql
  ' || fail "image B content"
  local envdump; envdump="$(docker inspect "$B" --format '{{json .Config.Env}}')"
  if echo "$envdump" | grep -iE 'secret|password|token|DATABASE_URL' >/dev/null; then fail "secret-like variable in image B"; fi
  [ "$(docker run --rm --entrypoint id "$B" -u)" != 0 ] || fail "image B runs as root"
  # Image A : le diagnostic y est, rien d'autre ne change côté secrets ni utilisateur.
  docker run --rm --entrypoint sh "$A" -c 'test -f dist/survey/diagnostic.js && test ! -e .env' || fail "image A content"
  envdump="$(docker inspect "$A" --format '{{json .Config.Env}}')"
  if echo "$envdump" | grep -iE 'secret|password|token|DATABASE_URL' >/dev/null; then fail "secret-like variable in image A"; fi
  [ "$(docker run --rm --entrypoint id "$A" -u)" != 0 ] || fail "image A runs as root"
}

run_checks() {
  local B="$1" A="$2" token
  static_checks "$B" "$A"
  token="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  trap 'docker rm -f survey-check-b survey-check-a >/dev/null 2>&1 || true' EXIT
  # B : hors production et sans base (le contrôle de santé ne dépend pas de la base) ; la production sans clé d'effacement est couverte par les tests d'intégration.
  docker run -d --name survey-check-b -p 18080:8080 -e NODE_ENV=test -e PORT=8080 "$B" >/dev/null
  behavior_b "http://127.0.0.1:18080"
  # A : en mode diagnostic (jeton posé), uniquement santé + diagnostic.
  docker run -d --name survey-check-a -p 18081:8080 -e NODE_ENV=test -e PORT=8080 -e SURVEY_DIAG_TOKEN="$token" "$A" >/dev/null
  behavior_a "http://127.0.0.1:18081" "$token"
  echo "ALL IMAGE CHECKS PASSED"
}

case "${1:-}" in
  run) run_checks "${2:?image B}" "${3:?image A}" ;;
  static) static_checks "${2:?image B}" "${3:?image A}" ;;
  behavior-b) behavior_b "${2:?url}" ;;
  behavior-a) behavior_a "${2:?url}" "${3:?token}" ;;
  *) echo "usage: $0 run|static <image-B> <image-A> | behavior-b <url> | behavior-a <url> <token>" >&2; exit 2 ;;
esac
