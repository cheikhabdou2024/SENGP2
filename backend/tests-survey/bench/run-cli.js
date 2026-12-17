'use strict';
// Lanceur des commandes TypeScript d'administration pour les tests (ts-node sans vérification de types). Usage : run-cli.js <fichier.ts> [arguments…]
process.env.TS_NODE_TRANSPILE_ONLY = '1';
const script = process.argv[2];
process.argv.splice(1, 2, script);
require('ts-node/register');
require(require('path').resolve(script));
