#!/usr/bin/env bash
# Génère une CA de TEST et un certificat serveur (SAN DNS:localhost uniquement, pas d'IP) pour les tests TLS de Survey.
# Usage : gen-certs.sh <dossier>   Produit : ca.crt, server.crt, server.key, wrong-ca.crt (une autre CA, pour le test « mauvaise CA »).
# Jamais utilisé en production : le service Survey vérifie le bundle CA RDS officiel.
set -euo pipefail
dir="${1:?usage: gen-certs.sh <dir>}"
mkdir -p "$dir"
cd "$dir"
export MSYS_NO_PATHCONV=1
mkca() { # name
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$1.key" -out "$1.crt" -days 3 -subj "/CN=Survey test CA $1" >/dev/null 2>&1
}
mkca ca
mkca wrong-ca
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" >/dev/null 2>&1
printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n' > ext.cnf
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 3 -extfile ext.cnf >/dev/null 2>&1
chmod 600 server.key
rm -f server.csr ext.cnf ca.srl
ls ca.crt wrong-ca.crt server.crt server.key
