'use strict';
const zlib = require('zlib');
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
      const lot = p?.LoteDFe;
      console.log(`ADN_LOT_SHAPE=${Array.isArray(lot) ? 'ARRAY_LENGTH_' + lot.length : lot === null ? 'NULL' : typeof lot}`);
      if (Array.isArray(lot) && lot.length) console.log(`ADN_LOT_ITEM_KEYS=${Object.keys(lot[0] || {}).sort().join('_')}`);
      if (Array.isArray(lot)) for (const item of lot) {
        const type = String(item.TipoDocumento || '');
        console.log(`ADN_DOCUMENT_TYPE=${/^[A-Za-z0-9_-]{1,30}$/.test(type) ? type : 'OTHER'}`);
        console.log(`ADN_KEY_MATCH=${String(item.ChaveAcesso || '').toUpperCase() === key}`);
        let xml = String(item.ArquivoXml || '');
        if (!xml.startsWith('<')) {
          try { const b = Buffer.from(xml, 'base64'); try { xml = zlib.gunzipSync(b).toString('utf8'); } catch (_) { xml = b.toString('utf8'); } } catch (_) { xml = ''; }
        }
        const eventTypes = [...new Set((xml.match(/e\d{6}/g) || []).map(s => s.slice(1)))].sort();
        console.log(`ADN_EVENT_TYPES=${eventTypes.length ? eventTypes.join(',') : 'NONE'}`);
      }
      const errors = p?.Erros;
      console.log(`ADN_ERRORS_SHAPE=${Array.isArray(errors) ? 'ARRAY_LENGTH_' + errors.length : errors === null ? 'NULL' : typeof errors}`);
      const status = String(p?.StatusProcessamento ?? '');
      console.log(`ADN_PROCESSING_STATUS=${/^[A-Za-z0-9_-]{1,40}$/.test(status) ? status : 'OTHER'}`);
      console.log(`ADN_ENVIRONMENT=${[1,2,'1','2'].includes(p?.TipoAmbiente) ? p.TipoAmbiente : 'OTHER'}`);
    } catch (_) { console.log('ADN_EVENTS_SHAPE=NON_JSON'); }
    const allEvents = await executeHttpRequest({ method:'GET', url:`${DEFAULT_SEFIN_RESTRICTED_URL}/nfse/${key}/eventos`, certData, timeout:15000 });
    const allCode = String(allEvents.body || '').match(/E\d{4}/)?.[0] || 'NONE';
    console.log(`SEFIN_ALL_EVENTS_STATUS=${Number(allEvents.statusCode)} CODE=${allCode}`);
    try {
      const payload = JSON.parse(String(allEvents.body || ''));
      console.log(`SEFIN_ALL_EVENTS_SHAPE=${Array.isArray(payload) ? 'ARRAY_LENGTH_' + payload.length : payload && typeof payload === 'object' ? 'OBJECT_KEYS_' + Object.keys(payload).sort().join('_') : 'OTHER'}`);
    } catch (_) { console.log('SEFIN_ALL_EVENTS_SHAPE=NON_JSON'); }
    for (const type of ['101101','105102']) {
      const r = await executeHttpRequest({ method:'GET', url:`${DEFAULT_SEFIN_RESTRICTED_URL}/nfse/${key}/eventos/${type}`, certData, timeout:15000 });
      const c = String(r.body || '').match(/E\d{4}/)?.[0] || 'NONE';
      console.log(`SEFIN_EVENT_TYPE_${type}_STATUS=${Number(r.statusCode)} CODE=${c}`);
      const exact = await executeHttpRequest({ method:'GET', url:`${DEFAULT_SEFIN_RESTRICTED_URL}/nfse/${key}/eventos/${type}/1`, certData, timeout:15000 });
      const exactCode = String(exact.body || '').match(/E\d{4}/)?.[0] || 'NONE';
      console.log(`SEFIN_EVENT_TYPE_${type}_SEQ_1_STATUS=${Number(exact.statusCode)} CODE=${exactCode}`);
      try { const body = JSON.parse(String(exact.body || '')); console.log(`SEFIN_EVENT_TYPE_${type}_SEQ_1_SHAPE=${Array.isArray(body) ? 'ARRAY_LENGTH_' + body.length : body && typeof body === 'object' ? 'OBJECT_KEYS_' + Object.keys(body).sort().join('_') : 'OTHER'}`); } catch (_) { console.log(`SEFIN_EVENT_TYPE_${type}_SEQ_1_SHAPE=NON_JSON`); }
    }
  } finally { cleanupCertificate(); }
}
main().catch(() => { console.error('EVENT_PROBE_FAILED'); process.exitCode=1; });
