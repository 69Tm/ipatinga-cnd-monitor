'use strict';
const { loadCertificate } = require('./certificate');
const { createNationalIssuerProvider, DEFAULT_SEFIN_RESTRICTED_URL, DEFAULT_ADN_RESTRICTED_URL } = require('./national-emissor-provider');

async function main() {
  const certData = await loadCertificate({ allowExpired: false });
  const dpsId = 'DPS313130723130240700010500901000000000000011';
  const sefin = createNationalIssuerProvider({ environment: 'homologation', baseUrl: DEFAULT_SEFIN_RESTRICTED_URL });
  const dps = await sefin.getDps({ dpsId, certData });
  if (dps.status !== 'FOUND' || !/^[A-Z0-9]{50}$/.test(dps.chaveAcesso || '')) throw new Error('DPS_QUERY_INCONCLUSIVE');
  const adn = createNationalIssuerProvider({ environment: 'homologation', baseUrl: DEFAULT_ADN_RESTRICTED_URL });
  const res = await adn.getEvents({ accessKey: dps.chaveAcesso, certData });
  let info = { statusCode: res.statusCode, bodyLength: res.body.length };
  try {
    const body = JSON.parse(res.body);
    const rawError = body.erro || body.Erro || body.erros || body.Erros || {};
    const error = Array.isArray(rawError) ? rawError[0] || {} : rawError;
    info.fields = Object.keys(body);
    info.errorCode = String(error.codigo || error.Codigo || '');
    info.errorDescription = String(error.descricao || error.Descricao || '').replace(/[0-9]/g, '#').slice(0, 200);
  } catch (_) { info.responseFormat = res.body.trim().startsWith('<') ? 'XML_OR_HTML' : 'OTHER'; }
  console.log('NATIONAL_EVENTS_READ_ONLY=' + JSON.stringify(info));
}
main().catch(err => { console.error('EVENT_DIAGNOSTIC_FAILED:', err.code || err.message); process.exitCode = 1; });
