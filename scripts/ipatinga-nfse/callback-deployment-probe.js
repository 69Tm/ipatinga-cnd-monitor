'use strict';
const value = String(process.env.CALLBACK_PROBE_URL || '');
let label = 'MISSING_OR_UNKNOWN';
try {
  const parts = new URL(value).pathname.split('/').filter(Boolean);
  const id = parts[parts.length - 2] || '';
  if (id.endsWith('lo6Flim')) label = 'VERSION_43';
  else if (id.endsWith('nivr9y-D8U')) label = 'VERSION_41';
  else if (['wE5buNfx', 'th8y-D8F', 'l1Mqa6-IPw3RTg'].some(s => id.endsWith(s))) label = 'OTHER_VERSION';
} catch (_) {}
console.log('CALLBACK_DEPLOYMENT_CLASS=' + label);
