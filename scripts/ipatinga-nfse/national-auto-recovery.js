'use strict';
const { reconcileNationalDps } = require('./issue');
const { loadCertificate, cleanupCertificate } = require('./certificate');
const { archiveAfterNationalIssue } = require('./national-postissue');
const { readSheetValues } = require('./google');
const { CONFIG } = require('./config');
const { planNationalWork, parseNationalLedgerRows } = require('./national-work-plan');
const { finalizeNationalDocument } = require('./national-finalize-document');

async function recoverNationalPending({ certData }, dependencies = {}) {
  const read = dependencies.readSheetValues || readSheetValues;
  const spreadsheetId = dependencies.spreadsheetId || CONFIG.SHEETS.SPREADSHEET_ID;
  const entries = parseNationalLedgerRows(await read(spreadsheetId, "'Ledger NFS-e Nacional'!A:S"));
  const docs = await read(spreadsheetId, "'Documentos NFS-e'!A:K");
  const plan = planNationalWork(entries, docs);
  const finalizationEnabled = dependencies.finalizationEnabled ?? (process.env.NATIONAL_STATUS_FINALIZATION_ENABLED === 'true');
  const summary = { examined: plan.reconcile.length, issued: 0, unresolved: 0, documentsPending: 0, archiveRetries: plan.archive.length, statusChecks: finalizationEnabled ? plan.verify.length : 0, documentsReady: 0, cancelled: 0 };
  for (const entry of plan.reconcile) {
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
  for (const entry of plan.archive) {
    try {
      const status = await (dependencies.archiveAfterNationalIssue || archiveAfterNationalIssue)({
        summary: { status: 'ALREADY_ISSUED', provider: 'NATIONAL_ISSUER' }, operation: 'issue', environment: 'production',
        requestId: entry.request_id, itemIndex: Number(entry.item_index), certData, dryRun: false
      }, dependencies);
      if (status !== 'ARCHIVED_PENDING_STATUS') summary.documentsPending++;
    } catch (_) { summary.documentsPending++; }
  }
  for (const entry of finalizationEnabled ? plan.verify : []) {
    try {
      const result = await (dependencies.finalizeNationalDocument || finalizeNationalDocument)({ entry, certData }, dependencies);
      if (result.status === 'READY') summary.documentsReady++;
      else if (result.status === 'CANCELLED') summary.cancelled++;
      else summary.documentsPending++;
    } catch (_) { summary.documentsPending++; }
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
    console.log(`NATIONAL_RECOVERY_ARCHIVE_RETRIES=${result.archiveRetries}`);
    console.log(`NATIONAL_RECOVERY_STATUS_CHECKS=${result.statusChecks}`);
    console.log(`NATIONAL_RECOVERY_DOCUMENTS_READY=${result.documentsReady}`);
    console.log(`NATIONAL_RECOVERY_CANCELLED=${result.cancelled}`);
    if (result.unresolved || result.documentsPending) process.exitCode = 1;
  } finally { cleanupCertificate(); }
}
if (require.main === module) main().catch(() => { console.error('NATIONAL_RECOVERY_FAILED'); process.exitCode = 1; });
module.exports = { recoverNationalPending };
