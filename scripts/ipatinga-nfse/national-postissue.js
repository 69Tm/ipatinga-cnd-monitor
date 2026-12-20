'use strict';
const { fetchNationalOfficialDocument } = require('./documents');
const { cancelTestInvoiceIfRequired } = require('./national-test-autocancel');

// O resultado fiscal é preservado mesmo se o arquivamento precisar de nova tentativa.
async function archiveAfterNationalIssue({ summary, operation, environment, requestId, itemIndex, certData, dryRun }, dependencies = {}) {
  const nationalOperation = operation === 'reconcile_dps' || (operation === 'issue' && summary?.provider === 'NATIONAL_ISSUER');
  if (!nationalOperation || environment !== 'production' || dryRun || !['ISSUED', 'ALREADY_ISSUED'].includes(summary?.status)) return null;
  if (process.env.NATIONAL_TEST_AUTOCANCEL_ENABLED === 'true' || dependencies.testAutocancelEnabled === true) {
    try {
      const cancel = dependencies.cancelTestInvoiceIfRequired || cancelTestInvoiceIfRequired;
      await cancel({requestId,itemIndex,environment,certData}, dependencies);
    } catch (_) { /* a fila independente retoma o cancelamento */ }
  }
  try {
    const result = await (dependencies.fetchNationalOfficialDocument || fetchNationalOfficialDocument)({
      requestId, itemIndex, environment, certData, dryRun: false
    });
    return result?.status === 'ARCHIVED_PENDING_STATUS' ? 'ARCHIVED_PENDING_STATUS' : 'DOCUMENT_PENDING';
  } catch (_) { return 'DOCUMENT_PENDING'; }
}
module.exports = { archiveAfterNationalIssue };
