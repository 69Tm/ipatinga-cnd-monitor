'use strict';
const value = String(process.env.CALLBACK_PROBE_URL || '');
const crypto = require('crypto');
const deployments = require('./callback-known-deployments.json');
let label = value ? 'UNKNOWN_DEPLOYMENT' : 'NOT_CONFIGURED';
try {
  const parts = new URL(value).pathname.split('/').filter(Boolean);
  const id = parts[parts.length - 2] || '';
  const hash = crypto.createHash('sha256').update(id).digest('hex');
  const match = deployments.find(d => d.hash === hash);
  if (match) label = 'VERSION_' + match.version;
} catch (_) {}
console.log('CALLBACK_DEPLOYMENT_CLASS=' + label);
