'use strict';
const { loadNationalLedger } = require('./national-ledger');
const { reconcileNationalDps } = require('./issue');
const { loadCertificate, cleanupCertificate } = require('./certificate');
const { archiveAfterNationalIssue } = require('./national-postissue');

const ELIGIBLE = new Set(['SUBMITTING', 'UNKNOWN_AFTER_TIMEOUT', 'PROVIDER_INFRA_UNAVAILABLE']);

async function recoverNationalPending({ certData }, dependencies = {}) {
  const entries = await (dependencies.loadNationalLedger || loadNationalLedger)(dependencies);
  const pending = entries.filter(e => String(e.environment || '').toLowerCase() === 'production' && ELIGIBLE.has(e.status));
  const keys = new Set();
  for (const entry of pending) {
    const index = String(entry.item_index || '').trim();
    const key = `${String(entry.environment).toLowerCase()}:${entry.request_id}:${index}`;
    if (!entry.request_id || !/^[1-9]\d*$/.test(index) || !Number.isSafeInteger(Number(index)) || !entry.dps_id || keys.has(key) ||
        entries.filter(e => String(e.environment || '').toLowerCase() === 'production' && e.request_id === entry.request_id && String(e.item_index) === index).length !== 1) {
      throw new Error('NATIONAL_RECOVERY_LEDGER_AMBIGUOUS');
    }
    keys.add(key);
  }
  const summary = { examined: pending.length, issued: 0, unresolved: 0, documentsPending: 0 };
  for (const entry of pending) {
    try {
      const res = await (dependencies.reconcileNationalDps || reconcileNationalDps)({
        environment: 'production', requestId: entry.request_id, itemIndex: Number(entry.item_index), certData
      }, dependencies);
      if (res.status === 'ISSUED') {
        summary.issued++;
        const archiveStatus = await (dependencies.archiveAfterNationalIssue || archiveAfterNationalIssue)({
          summary: res, operation: 'reconcile_dps', environment: 'production', requestId: entry.request_id,
          itemIndex: Number(entry.item_index), certData, dryRun: false
        }, dependencies);
        if (archiveStatus !== 'ARCHIVED_PENDING_STATUS') summary.documentsPending++;
      } else summary.unresolved++;
    } catch (_) { summary.unresolved++; }
  }
  return summary;
}

async function main() {
  try {
    const certData = await loadCertificate();
    if (!certData.loaded || !certData.isValid) throw new Error('CERT_INVALID');
    const result = await recoverNationalPending({ certData });
    console.log(`NATIONAL_RECOVERY_EXAMINED=${result.examined}`);
    console.log(`NATIONAL_RECOVERY_ISSUED=${result.issued}`);
    console.log(`NATIONAL_RECOVERY_UNRESOLVED=${result.unresolved}`);
    console.log(`NATIONAL_RECOVERY_DOCUMENTS_PENDING=${result.documentsPending}`);
    if (result.unresolved || result.documentsPending) process.exitCode = 1;
  } finally { cleanupCertificate(); }
}
if (require.main === module) main().catch(() => { console.error('NATIONAL_RECOVERY_FAILED'); process.exitCode = 1; });
module.exports = { recoverNationalPending };
