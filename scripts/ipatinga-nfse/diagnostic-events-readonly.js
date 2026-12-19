'use strict';

// Diagnóstico de leitura: não registra eventos, não emite e não escreve no Sheets.
const { loadCertificate } = require('./certificate');
const { loadNationalLedger } = require('./national-ledger');
const { executeHttpRequest, DEFAULT_SEFIN_PRODUCTION_URL } = require('./national-emissor-provider');
const { parseCancellationEvent } = require('./national-cancellation');

async function main() {
  const certData = await loadCertificate({ certPassword: process.env.NFE_CERT_PASSWORD });
  if (!certData.loaded || !certData.isValid) throw new Error('CERT_INVALID');
  const entries = (await loadNationalLedger()).filter(e => e.environment === 'production' && e.status === 'ISSUED' && /^\d{50}$/.test(e.nfse_chave));
  const selected = entries.filter(e => String(e.nfse_numero) === '2').concat(entries.filter(e => String(e.nfse_numero) !== '2').slice(0, 1));
  console.log(`ISSUED_PRODUCTION_COUNT=${entries.length} DIAGNOSTIC_SAMPLE_COUNT=${selected.length}`);
  for (const entry of selected) {
    for (const kind of ['all', '101101', '105102', '305101', '305102', '305103']) {
      const suffix = kind === 'all' ? 'eventos' : `eventos/${kind}/1`;
      const res = await executeHttpRequest({ method: 'GET', url: `${DEFAULT_SEFIN_PRODUCTION_URL}/nfse/${entry.nfse_chave}/${suffix}`, headers: { Accept: 'application/json' }, certData, timeout: 30000 });
      let body = {}; try { body = JSON.parse(res.body || '{}'); } catch (_) {}
      const errors = body.erros || body.Erros || (body.erro ? [body.erro] : []);
      const codes = Array.isArray(errors) ? errors.map(x => String(x.codigo || x.Codigo || '')).filter(x => /^[A-Z]\d+$/.test(x)).join(',') : '';
      const count = Array.isArray(body.eventos) ? body.eventos.length : -1;
      let canceled = false;
      if (kind === '101101' && res.statusCode === 200) { try { canceled = parseCancellationEvent(body, entry.nfse_chave).status === 'CANCELLED'; } catch (_) {} }
      const shape = Object.keys(body).filter(k => /^[a-zA-Z]+$/.test(k)).join(',');
      console.log(`SAMPLE=${entry.nfse_numero === '2' ? 'CANCELED_REFERENCE' : 'OTHER'} KIND=${kind} HTTP=${res.statusCode} ERROR_CODES=${codes || 'NONE'} EVENT_COUNT=${count} RESPONSE_KEYS=${shape || 'NONE'} VERIFIED_CANCEL=${canceled}`);
    }
  }
}
main().catch(e => { console.error('READ_ONLY_EVENT_DIAGNOSTIC_FAILED=' + e.message); process.exitCode = 1; });
