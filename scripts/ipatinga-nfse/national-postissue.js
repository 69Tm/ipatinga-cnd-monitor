'use strict';
const { fetchNationalOfficialDocument } = require('./documents');

// O resultado fiscal é preservado mesmo se o arquivamento precisar de nova tentativa.
async function archiveAfterNationalIssue({ summary, operation, environment, requestId, itemIndex, certData, dryRun }, dependencies = {}) {
  const nationalOperation = operation === 'reconcile_dps' || (operation === 'issue' && summary?.provider === 'NATIONAL_ISSUER');
  if (!nationalOperation || environment !== 'production' || dryRun || !['ISSUED', 'ALREADY_ISSUED'].includes(summary?.status)) return null;
  try {
    const result = await (dependencies.fetchNationalOfficialDocument || fetchNationalOfficialDocument)({
      requestId, itemIndex, environment, certData, dryRun: false
    });
    return result?.status === 'ARCHIVED_PENDING_STATUS' ? 'ARCHIVED_PENDING_STATUS' : 'DOCUMENT_PENDING';
  } catch (_) { return 'DOCUMENT_PENDING'; }
}
module.exports = { archiveAfterNationalIssue };
