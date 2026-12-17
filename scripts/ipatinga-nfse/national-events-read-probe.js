'use strict';
const { loadCertificate, cleanupCertificate } = require('./certificate');
const { loadNationalLedger } = require('./national-ledger');
const { createNationalIssuerProvider, executeHttpRequest, DEFAULT_SEFIN_RESTRICTED_URL, DEFAULT_ADN_RESTRICTED_URL } = require('./national-emissor-provider');
async function main() {
  try {
    const certData = await loadCertificate();
    if (!certData.loaded || !certData.isValid) throw Error('CERT_INVALID');
    const ledger = await loadNationalLedger();
    const eligible = ledger.filter(e => e.environment === 'homologation' && e.source_type === 'TEST_RESTRICTED' && e.status === 'ISSUED' && /^[A-Z0-9]{50}$/.test(e.nfse_chave || ''));
    if (!eligible.length) throw Error('NO_TEST_DOCUMENT');
    const key = eligible[eligible.length - 1].nfse_chave;
    const sefin = createNationalIssuerProvider({ environment: 'homologation', baseUrl: DEFAULT_SEFIN_RESTRICTED_URL });
    const nfse = await sefin.getNfse({ accessKey:key, certData });
    if (nfse.status !== 'FOUND') throw Error('TEST_DOCUMENT_NOT_FOUND');
    const adn = createNationalIssuerProvider({ environment:'homologation', baseUrl:DEFAULT_ADN_RESTRICTED_URL });
    const result = await adn.getEvents({ accessKey:key, certData });
    const code = String(result.body || '').match(/E\d{4}/)?.[0] || 'NONE';
    console.log(`ADN_EVENTS_STATUS=${Number(result.statusCode)} CODE=${code}`);
    try {
      const p = JSON.parse(String(result.body || ''));
      const shape = Array.isArray(p) ? `ARRAY_LENGTH_${p.length}` : p && typeof p === 'object' ? `OBJECT_KEYS_${Object.keys(p).sort().join('_')}` : 'OTHER';
      console.log(`ADN_EVENTS_SHAPE=${shape}`);
    } catch (_) { console.log('ADN_EVENTS_SHAPE=NON_JSON'); }
    for (const type of ['101101','105102']) {
      const r = await executeHttpRequest({ method:'GET', url:`${DEFAULT_SEFIN_RESTRICTED_URL}/nfse/${key}/eventos/${type}`, certData, timeout:15000 });
      const c = String(r.body || '').match(/E\d{4}/)?.[0] || 'NONE';
      console.log(`SEFIN_EVENT_TYPE_${type}_STATUS=${Number(r.statusCode)} CODE=${c}`);
    }
  } finally { cleanupCertificate(); }
}
main().catch(() => { console.error('EVENT_PROBE_FAILED'); process.exitCode=1; });
