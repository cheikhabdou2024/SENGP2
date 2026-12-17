'use strict';
// Lanceur portable (Windows/Linux) du benchmark : configure ts-node puis exécute limiter-bench.ts avec les mêmes arguments.
process.env.TS_NODE_TRANSPILE_ONLY = '1';
process.env.TS_NODE_PROJECT = require('path').join(__dirname, '..', 'tsconfig.json');
require('ts-node/register');
require('./limiter-bench.ts');
