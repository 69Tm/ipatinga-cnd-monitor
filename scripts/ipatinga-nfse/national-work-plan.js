'use strict';
const DOC_HEADERS = ['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status'];
const AMBIGUOUS = new Set(['SUBMITTING','UNKNOWN_AFTER_TIMEOUT','PROVIDER_INFRA_UNAVAILABLE']);
function parseNationalLedgerRows(rows) {
  const first = ['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status'];
  if (!Array.isArray(rows) || !Array.isArray(rows[0]) || first.some((h,i) => rows[0][i] !== h) ||
    rows[0][9] !== 'nfse_numero' || rows[0][10] !== 'nfse_chave' || rows[0][18] !== 'provider') throw Error('NATIONAL_SCHEMA_INVALID');
  if (rows.slice(1).some(r => !Array.isArray(r))) throw Error('NATIONAL_SCHEMA_INVALID');
  return rows.slice(1).filter(r => r.some(c => String(c || '').trim())).map(r => ({
    environment:r[0], request_id:r[1], item_index:r[2], dps_id:r[3], status:r[6], nfse_numero:r[9], nfse_chave:r[10],
    attempt_count:r[12], last_attempt_at:r[13], provider_error_codes:r[14], provider:r[18]
  }));
}
function planNationalWork(entries, docRows) {
  if (!Array.isArray(entries) || !Array.isArray(docRows) || !Array.isArray(docRows[0]) || DOC_HEADERS.some((h, i) => docRows[0][i] !== h)) throw Error('NATIONAL_DOCUMENT_SCHEMA_INVALID');
  const production = entries.filter(e => String(e.environment || '').toLowerCase() === 'production');
  const selected = production.filter(e => AMBIGUOUS.has(e.status) || (e.status === 'ISSUED' && e.provider === 'NATIONAL_ISSUER'));
  const result = { reconcile: [], archive: [], verify: [] };
  for (const e of selected) {
    const index = String(e.item_index || '').trim();
    if (!e.request_id || !/^[1-9]\d*$/.test(index) || !Number.isSafeInteger(Number(index)) || !e.dps_id ||
      production.filter(other => other.request_id === e.request_id && String(other.item_index) === index).length !== 1) throw Error('NATIONAL_RECOVERY_LEDGER_AMBIGUOUS');
    if (AMBIGUOUS.has(e.status)) { result.reconcile.push(e); continue; }
    if (!/^\d+$/.test(String(e.nfse_numero || '')) || !/^[A-Z0-9]{50}$/.test(String(e.nfse_chave || ''))) throw Error('NATIONAL_ISSUED_IDENTITY_INVALID');
    const matching = docRows.slice(1).filter(d => String(d[0] || '') === e.request_id && String(d[1] || '') === index && String(d[4] || '') === 'NFSE_XML');
    if (matching.length > 1) throw Error('NATIONAL_DOCUMENT_AMBIGUOUS');
    if (matching.length) {
      const d = matching[0];
      if (String(d[2] || '') || String(d[3] || '') !== String(e.nfse_numero) || String(d[5] || '') !== 'SEFIN_NACIONAL') throw Error('NATIONAL_DOCUMENT_IDENTITY_MISMATCH');
      if (['ARCHIVED_PENDING_STATUS','READY','CANCELLED'].includes(String(d[8] || '')) && d[6] && !String(d[6]).startsWith('OFFICIAL_BYTES_VALIDATED_') && /^[a-f0-9]{64}$/i.test(String(d[7] || ''))) {
        if (String(d[8]) === 'ARCHIVED_PENDING_STATUS') result.verify.push(e);
        continue;
      }
    }
    result.archive.push(e);
  }
  return result;
}
// Apenas erros determinísticos cujo tratamento já existe na engine. Nunca
// retomar timeouts, infraestrutura, fixtures ou erros fiscais desconhecidos.
function planCorrectableRetries(entries, now = Date.now()) {
  if (!Array.isArray(entries) || !Number.isFinite(now)) throw Error('NATIONAL_RETRY_PLAN_INVALID');
  const allowed = new Set(['E0008','E0314','E0120']);
  const production = entries.filter(e => String(e.environment || '').toLowerCase() === 'production');
  return production.filter(e => {
    if (e.status !== 'REJECTED_CORRECTABLE' || e.provider !== 'NATIONAL_ISSUER' || !/^[a-f0-9]{12,32}$/i.test(String(e.request_id || '')) ||
        !/^[1-9]\d*$/.test(String(e.item_index || '')) || !e.dps_id) return false;
    const attempts = Number(e.attempt_count), time = Date.parse(e.last_attempt_at || '');
    const codes = String(e.provider_error_codes || '').split(',').map(x=>x.trim()).filter(Boolean);
    if (!Number.isInteger(attempts) || attempts < 1 || attempts >= 5 || !Number.isFinite(time) || now - time < 180000 || now - time > 172800000 ||
        !codes.length || codes.some(code => !allowed.has(code))) return false;
    if (production.filter(x => x.request_id === e.request_id && String(x.item_index) === String(e.item_index)).length !== 1) throw Error('NATIONAL_RETRY_LEDGER_AMBIGUOUS');
    return true;
  }).slice(0, 3);
}
module.exports = { planNationalWork, parseNationalLedgerRows, planCorrectableRetries, DOC_HEADERS };
