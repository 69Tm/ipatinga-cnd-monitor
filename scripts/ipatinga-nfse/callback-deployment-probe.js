'use strict';
const value = String(process.env.CALLBACK_PROBE_URL || '');
const crypto = require('crypto');
const deployments = require('./callback-known-deployments.json');
let label = value ? 'UNKNOWN_DEPLOYMENT' : 'NOT_CONFIGURED';
try {
  const parsed = new URL(value);
  const parts = parsed.pathname.split('/').filter(Boolean);
  const id = parts[parts.length - 2] || '';
  const hash = crypto.createHash('sha256').update(id).digest('hex');
  const match = deployments.find(d => d.hash === hash);
  if (match) label = 'VERSION_' + match.version;
  const any = parts.map(p => crypto.createHash('sha256').update(p).digest('hex')).map(h => deployments.find(d => d.hash === h)).find(Boolean);
  console.log('CALLBACK_URL_SHAPE=' + JSON.stringify({ scriptGoogle: parsed.hostname === 'script.google.com', pathSegments: parts.length,
    endpoint: parts.at(-1) === 'exec' ? 'exec' : parts.at(-1) === 'dev' ? 'dev' : 'other', anyVersionMatch: any ? any.version : null }));
} catch (_) {}
console.log('CALLBACK_DEPLOYMENT_CLASS=' + label);
