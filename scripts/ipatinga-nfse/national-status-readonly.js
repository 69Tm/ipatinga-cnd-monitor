'use strict';

const { loadCertificate } = require('./certificate');
const { loadNationalLedger, findNationalLedgerEntry } = require('./national-ledger');
const { readNationalOfficialNfse } = require('./national-document');
const { executeHttpRequest, DEFAULT_SEFIN_PRODUCTION_URL, DEFAULT_SEFIN_RESTRICTED_URL } = require('./national-emissor-provider');
const { parseCancellationEvent } = require('./national-cancellation');

// A consulta individual é suportada pela SEFIN, inclusive quando a listagem
// genérica de eventos não responde. Qualquer formato desconhecido fica pendente.
// Além de cancelamentos, análise fiscal e bloqueios exigem revisão. Um evento
// encontrado nunca é interpretado como ausência de cancelamento.
const EVENT_TYPES = Object.freeze(['101101', '101103', '105102', '105104', '105105', '305101', '305102', '305103']);

function classifyAbsentEvent(res, environment) {
  if (!res || res.statusCode !== 404) return false;
  let data;
  try { data = typeof res.body === 'string' ? JSON.parse(res.body) : res.body; } catch (_) { return false; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const allowed = ['dataHoraProcessamento', 'tipoAmbiente', 'versaoAplicativo'];
  return Object.keys(data).length === allowed.length && Object.keys(data).every(k => allowed.includes(k)) &&
    String(data.tipoAmbiente) === (environment === 'production' ? '1' : '2') &&
    typeof data.dataHoraProcessamento === 'string' && !Number.isNaN(Date.parse(data.dataHoraProcessamento)) &&
    typeof data.versaoAplicativo === 'string' && data.versaoAplicativo.trim().length > 0;
}

async function inspectNationalStatus({ entry, environment, certData }, dependencies = {}) {
  if (!['production', 'homologation'].includes(environment)) throw new Error('NATIONAL_STATUS_ENVIRONMENT_INVALID');
  if (!entry || entry.environment !== environment || entry.status !== 'ISSUED' || entry.provider !== 'NATIONAL_ISSUER' || !/^[A-Z0-9]{50}$/.test(String(entry.nfse_chave || ''))) throw new Error('NATIONAL_STATUS_LEDGER_IDENTITY_INVALID');
  if (!certData?.loaded || !certData?.isValid) throw new Error('CERT_INVALID');
  const readDocument = dependencies.readDocument || readNationalOfficialNfse;
  const transport = dependencies.transport || executeHttpRequest;
  // A consulta e validação do XML amarram chave, DPS, número, emissor e ambiente.
  await readDocument({ entry, environment, certData });
  const baseUrl = environment === 'production' ? DEFAULT_SEFIN_PRODUCTION_URL : DEFAULT_SEFIN_RESTRICTED_URL;
  const results = [];
  for (const type of EVENT_TYPES) {
    let response;
    try {
      response = await transport({ method: 'GET', url: `${baseUrl}/nfse/${entry.nfse_chave}/eventos/${type}/1`, headers: { Accept: 'application/json' }, certData, timeout: 15000 });
    } catch (_) { return { status: 'STATUS_INDETERMINATE', checked: results, reason: 'EVENT_QUERY_FAILED' }; }
    const httpStatus = response?.statusCode || 0;
    results.push({ eventType: type, httpStatus });
    if (classifyAbsentEvent(response, environment)) continue;
    if (httpStatus === 200 && type === '101101') {
      try {
        const event = parseCancellationEvent(response.body, entry.nfse_chave);
        if (event.status === 'CANCELLED') return { status: 'CANCELLED', checked: results };
      } catch (_) {}
    }
    return { status: 'STATUS_INDETERMINATE', checked: results, reason: httpStatus === 200 ? 'EVENT_REQUIRES_REVIEW' : 'EVENT_RESPONSE_UNRECOGNIZED' };
  }
  // Não promove documento, nem afirma que eventos de outros tipos não existem.
  return { status: 'NO_CANCELLATION_EVENT_FOUND', checked: results };
}

module.exports = { EVENT_TYPES, classifyAbsentEvent, inspectNationalStatus };

if (require.main === module) {
  (async () => {
    const environment = process.env.INPUT_ENVIRONMENT;
    const requestId = String(process.env.INPUT_REQUEST_ID || '').trim();
    const itemIndex = Number(process.env.INPUT_ITEM_INDEX);
    if (!requestId || !Number.isSafeInteger(itemIndex) || itemIndex < 1) throw new Error('NATIONAL_STATUS_REQUEST_INVALID');
    const certData = await loadCertificate({ certPassword: process.env.NFE_CERT_PASSWORD });
    const entries = await loadNationalLedger();
    const matches = entries.filter(e => e.environment === environment && e.request_id === requestId && Number(e.item_index) === itemIndex);
    if (matches.length !== 1) throw new Error('NATIONAL_STATUS_LEDGER_AMBIGUOUS');
    const entry = findNationalLedgerEntry(entries, { environment, requestId, itemIndex });
    const result = await inspectNationalStatus({ entry, environment, certData });
    console.log(JSON.stringify(result));
    if (result.status === 'STATUS_INDETERMINATE') process.exitCode = 1;
  })().catch(e => { console.error(`NATIONAL_STATUS_FAILED: ${e.message}`); process.exitCode = 1; });
}
