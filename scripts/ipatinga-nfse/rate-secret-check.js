'use strict';
const { resolveSimplesNacionalRate } = require('./simples-nacional-rates');
try {
  const r = resolveSimplesNacionalRate({ competencia: '2026-11' });
  if (r.pTotTribSN !== '11.20' || r.source_type !== 'USER_DECLARATION' || r.rbt12 !== null) throw Error('CHECK_FAILED');
  try { resolveSimplesNacionalRate({ competencia: '2026-12' }); throw Error('CHECK_FAILED'); }
  catch (e) { if (!String(e.message).startsWith('NATIONAL_PTOTTRIBSN_SOURCE_MISSING')) throw e; }
  console.log('RATE_SECRET_CHECK=PASS');
} catch (_) { console.error('RATE_SECRET_CHECK=FAIL'); process.exitCode = 1; }
