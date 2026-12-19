'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { X509Certificate } = require('crypto');
const { validateXML } = require('xmllint-wasm');
const { CONFIG } = require('./config');
const { loadNationalLedger, findNationalLedgerEntry } = require('./national-ledger');
const { readNationalOfficialNfse } = require('./national-document');
const { executeHttpRequest, DEFAULT_SEFIN_PRODUCTION_URL, DEFAULT_SEFIN_RESTRICTED_URL } = require('./national-emissor-provider');
const { createSheetIfNotExists, readSheetValues, updateSheetValues, appendSheetValues } = require('./google');
const { buildCancellationRequest, submitOnce } = require('./national-cancellation');

const TAB = 'Eventos NFS-e Nacional';
const HEADER = ['environment', 'access_key', 'request_id', 'item_index', 'event_type', 'status', 'updated_at', 'event_id'];

async function validateCancellationXml(xml, certData) {
  const dir = path.join(__dirname, 'schemas', 'national-v1.01', 'Schemas', '1.01');
  const load = name => ({ fileName: name, contents: fs.readFileSync(path.join(dir, name), 'utf8') });
  const valid = await validateXML({ xml: [{ fileName: 'event.xml', contents: xml }], schema: [load('pedRegEvento_v1.01.xsd')], preload: ['tiposEventos_v1.01.xsd', 'tiposComplexos_v1.01.xsd', 'tiposSimples_v1.01.xsd', 'xmldsig-core-schema.xsd'].map(load) });
  if (!valid.valid) throw new Error('CANCEL_XSD_INVALID');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nfse-event-'));
  try {
    const xmlPath = path.join(tmp, 'request.xml');
    const keyPath = path.join(tmp, 'public-key.pem');
    // KeyInfo fica fora de SignedInfo e do elemento assinado. Substituí-lo na
    // cópia de verificação obriga xmlsec a usar apenas a chave do A1 carregado,
    // sem depender da cadeia ICP-Brasil instalada no runner.
    const keyInfos = xml.match(/<KeyInfo(?:\s[^>]*)?>[\s\S]*?<\/KeyInfo>/g) || [];
    if (keyInfos.length !== 1) throw new Error('CANCEL_KEYINFO_INVALID');
    const verificationXml = xml.replace(keyInfos[0], '<KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><KeyName>pinned-a1</KeyName></KeyInfo>');
    const publicKey = new X509Certificate(certData.pemCert).publicKey.export({ type: 'spki', format: 'pem' });
    fs.writeFileSync(xmlPath, verificationXml, { mode: 0o600 });
    fs.writeFileSync(keyPath, publicKey, { mode: 0o600 });
    const result = spawnSync('xmlsec1', ['--verify', '--pubkey-pem:pinned-a1', keyPath, '--id-attr:Id', 'infPedReg', xmlPath], { encoding: 'utf8' });
    if (result.error || result.status !== 0) {
      if (process.env.NODE_ENV === 'test') console.error(String(result.stderr || result.error || '').slice(0, 1200));
      throw new Error('CANCEL_XMLSEC_VERIFY_FAILED');
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function cancelNationalInvoice({ environment, requestId, itemIndex, expectedKey, reason, certData }) {
  if (!['production', 'homologation'].includes(environment)) throw new Error('CANCEL_ENVIRONMENT_INVALID');
  if (!requestId || !/^\d{50}$/.test(String(expectedKey || ''))) throw new Error('CANCEL_IDENTITY_REQUIRED');
  if (!certData?.loaded || !certData?.isValid) throw new Error('CERT_INVALID');
  if (environment === 'production' && process.env.NATIONAL_PRODUCTION_WRITE_ENABLED !== 'true') throw new Error('NATIONAL_PRODUCTION_WRITE_DISABLED');
  if (process.env.NFE_ISSUE_KILL_SWITCH === 'true') throw new Error('NFE_ISSUE_KILL_SWITCH_ACTIVE');
  const spreadsheetId = process.env.NFE_SPREADSHEET_ID || CONFIG.SHEETS.SPREADSHEET_ID;
  const entries = await loadNationalLedger();
  const entry = findNationalLedgerEntry(entries, { environment, requestId, itemIndex });
  if (!entry || entry.status !== 'ISSUED' || entry.nfse_chave !== expectedKey) throw new Error('CANCEL_LEDGER_IDENTITY_MISMATCH');
  await readNationalOfficialNfse({ entry, environment, certData });
  const signed = buildCancellationRequest({ accessKey: expectedKey, authorCnpj: CONFIG.PRESTADOR.CNPJ_DIGITS, environment, reason, certData });
  await createSheetIfNotExists(spreadsheetId, TAB);
  let rows = await readSheetValues(spreadsheetId, `'${TAB}'!A:H`);
  if (!rows.length) { await updateSheetValues(spreadsheetId, `'${TAB}'!A1:H1`, [HEADER], 'RAW'); rows = [HEADER]; }
  if (JSON.stringify(rows[0]) !== JSON.stringify(HEADER)) throw new Error('CANCEL_EVENT_LEDGER_SCHEMA_INVALID');
  const matches = rows.map((row, i) => ({ row, i })).filter(({ row }) => row[0] === environment && row[1] === expectedKey && row[4] === '101101');
  if (matches.length > 1) throw new Error('CANCEL_EVENT_LEDGER_DUPLICATE');
  let index = matches[0]?.i;
  const store = {
    read: async () => index == null ? null : { status: rows[index][5] },
    record: async (_, status, eventId) => {
      const row = [environment, expectedKey, requestId, String(itemIndex), '101101', status, new Date().toISOString(), eventId];
      if (index == null) { await appendSheetValues(spreadsheetId, `'${TAB}'!A:H`, [row], 'RAW'); index = rows.length; rows.push(row); }
      else { await updateSheetValues(spreadsheetId, `'${TAB}'!A${index + 1}:H${index + 1}`, [row], 'RAW'); rows[index] = row; }
    }
  };
  const result = await submitOnce({ accessKey: expectedKey, signedXml: signed.xml, certData, transport: executeHttpRequest,
    baseUrl: environment === 'production' ? DEFAULT_SEFIN_PRODUCTION_URL : DEFAULT_SEFIN_RESTRICTED_URL,
    store, validateXml: xml => validateCancellationXml(xml, certData) });
  if (result.xml) {
    const output = path.join(__dirname, 'official-event');
    fs.mkdirSync(output, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(output, 'cancellation.xml'), result.xml, { mode: 0o600 });
  }
  return { status: result.status, nfseNumero: entry.nfse_numero, accessKey: expectedKey, eventId: result.eventId || '', processedAt: result.processedAt || '' };
}

module.exports = { cancelNationalInvoice, validateCancellationXml };

if (require.main === module) {
  (async () => {
    const { loadCertificate } = require('./certificate');
    const certData = await loadCertificate({ certPassword: process.env.NFE_CERT_PASSWORD });
    const result = await cancelNationalInvoice({ environment: process.env.INPUT_ENVIRONMENT, requestId: process.env.INPUT_REQUEST_ID,
      itemIndex: Number(process.env.INPUT_ITEM_INDEX || '1'), expectedKey: process.env.INPUT_ACCESS_KEY,
      reason: process.env.INPUT_CANCELLATION_REASON, certData });
    console.log(JSON.stringify(result));
  })().catch(err => { console.error(`CANCEL_OPERATION_FAILED: ${err.message}`); process.exitCode = 1; });
}
