'use strict';
const { google } = require('googleapis');
async function main() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({ credentials, scopes: [
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/spreadsheets.readonly'
  ] });
  const id = process.env.NFE_SPREADSHEET_ID;
  const drive = google.drive({ version: 'v3', auth });
  const sheets = google.sheets({ version: 'v4', auth });
  const file = await drive.files.get({ fileId: id, fields: 'capabilities(canEdit)' });
  const book = await sheets.spreadsheets.get({ spreadsheetId: id,
    fields: 'sheets(properties(title),protectedRanges(warningOnly,requestingUserCanEdit,range))' });
  const ledger = book.data.sheets.find(s => s.properties?.title === 'Ledger NFS-e Nacional');
  console.log(`SHEET_EDIT_CAPABILITY=${Boolean(file.data.capabilities?.canEdit)}`);
  console.log(`LEDGER_PRESENT=${Boolean(ledger)}`);
  const protectedRanges = ledger?.protectedRanges || [];
  console.log(`LEDGER_PROTECTED_RANGES=${protectedRanges.length}`);
  console.log(`LEDGER_DENYING_RANGES=${protectedRanges.filter(r => !r.warningOnly && !r.requestingUserCanEdit).length}`);
  const writeAuth = new google.auth.GoogleAuth({ credentials, scopes: [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/drive.file'
  ] });
  const access = await (await writeAuth.getClient()).getAccessToken();
  const tokenInfo = await google.oauth2('v2').tokeninfo({ access_token: access.token });
  const scopes = String(tokenInfo.data.scope || '').split(' ');
  console.log(`SHEETS_WRITE_SCOPE=${scopes.includes('https://www.googleapis.com/auth/spreadsheets')}`);
}
main().catch(e => { console.error(`DIAGNOSTIC_FAILED_STATUS=${Number(e?.code) || 0}`); process.exitCode = 1; });
