'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const forge = require('node-forge');
const { validateXML } = require('xmllint-wasm');
const zlib = require('zlib');
const { buildCancellationRequest, parseCancellationEvent, submitOnce } = require('../national-cancellation');
const { validateCancellationXml } = require('../national-cancellation-live');

async function run() {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2025-01-01T00:00:00Z');
  cert.validity.notAfter = new Date('2030-01-01T00:00:00Z');
  cert.setSubject([{ name: 'commonName', value: 'Test only' }]);
  cert.setIssuer([{ name: 'commonName', value: 'Test only' }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const certData = { loaded: true, isValid: true, pemKey: forge.pki.privateKeyToPem(keys.privateKey), pemCert: forge.pki.certificateToPem(cert) };
  const params = { accessKey: '1'.repeat(50), authorCnpj: '1'.repeat(14), environment: 'homologation', reason: 'Valor informado incorretamente na nota fiscal.', certData, now: new Date('2026-12-18T15:00:00Z') };
  const result = buildCancellationRequest(params);
  assert.strictEqual(result.id, `PRE${params.accessKey}101101`);
  assert.throws(() => buildCancellationRequest({ ...params, reason: 'curto' }), /CANCEL_REASON_INVALID/);
  assert.throws(() => buildCancellationRequest({ ...params, accessKey: 'x' }), /CANCEL_ACCESS_KEY_INVALID/);
  const dir = path.join(__dirname, '..', 'schemas', 'national-v1.01', 'Schemas', '1.01');
  const load = name => ({ fileName: name, contents: fs.readFileSync(path.join(dir, name), 'utf8') });
  const validation = await validateXML({ xml: [{ fileName: 'pedido.xml', contents: result.xml }], schema: [load('pedRegEvento_v1.01.xsd')], preload: ['tiposEventos_v1.01.xsd', 'tiposComplexos_v1.01.xsd', 'tiposSimples_v1.01.xsd', 'xmldsig-core-schema.xsd'].map(load) });
  assert.ok(validation.valid, JSON.stringify(validation.errors));
  if (process.env.GITHUB_ACTIONS === 'true') {
    process.env.NODE_ENV = 'test';
    try {
      await validateCancellationXml(result.xml, certData);
      await assert.rejects(() => validateCancellationXml(result.xml.replace('Valor informado incorretamente', 'Valor informado erroneamente  '), certData), /CANCEL_XMLSEC_VERIFY_FAILED/);
    } finally { delete process.env.NODE_ENV; }
  }
  let record = null; let posts = 0;
  const store = { read: async () => record, record: async (_, status) => { record = { status }; } };
  const eventXml = `<evento><infEvento Id="EVT${params.accessKey}101101001"><nSeqEvento>001</nSeqEvento><pedRegEvento><infPedReg><chNFSe>${params.accessKey}</chNFSe><e101101/></infPedReg></pedRegEvento></infEvento></evento>`;
  const body = JSON.stringify({ eventoXmlGZipB64: zlib.gzipSync(Buffer.from(eventXml)).toString('base64') });
  const eventItem = { chaveAcesso: params.accessKey, tipoEvento: 101101, numeroPedidoRegistroEvento: 1, arquivoXml: zlib.gzipSync(Buffer.from(eventXml)).toString('base64') };
  assert.strictEqual(parseCancellationEvent({ eventos: [eventItem] }, params.accessKey).status, 'CANCELLED');
  const shortSequence = eventXml.replace('<nSeqEvento>001</nSeqEvento>', '<nSeqEvento>1</nSeqEvento>');
  assert.strictEqual(parseCancellationEvent({ eventos: [{ ...eventItem, arquivoXml: zlib.gzipSync(Buffer.from(shortSequence)).toString('base64') }] }, params.accessKey).status, 'CANCELLED');
  assert.strictEqual(parseCancellationEvent({ eventos: [{ ...eventItem, arquivoXml: Buffer.from(eventItem.arquivoXml).toString('base64') }] }, params.accessKey).status, 'CANCELLED');
  assert.throws(() => parseCancellationEvent({ eventos: [{ ...eventItem, chaveAcesso: '2'.repeat(50) }] }, params.accessKey), /CANCEL_EVENT_LIST_IDENTITY_MISMATCH/);
  assert.throws(() => parseCancellationEvent({ eventos: [eventItem, eventItem] }, params.accessKey), /CANCEL_EVENT_LIST_IDENTITY_MISMATCH/);
  const transport = async ({ method }) => { if (method === 'GET') return { statusCode: 404 }; posts++; return { statusCode: 200, body }; };
  const options = { accessKey: params.accessKey, signedXml: result.xml, certData, transport, store, validateXml: async () => {}, baseUrl: 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional' };
  assert.strictEqual((await submitOnce(options)).status, 'CANCELLED');
  await assert.rejects(() => submitOnce(options), /CANCEL_RECONCILIATION_REQUIRED/);
  assert.strictEqual(posts, 1);
  assert.strictEqual((await submitOnce({ ...options, transport: async () => ({ statusCode: 200, body }) })).status, 'CANCELLED');
  assert.strictEqual(posts, 1);
  record = null;
  await assert.rejects(() => submitOnce({ ...options, transport: async () => ({ statusCode: 403 }) }), /CANCEL_PRECHECK_HTTP_403/);
  assert.strictEqual(record, null);
  record = null;
  await assert.rejects(() => submitOnce({ ...options, transport: async ({ method }) => { if (method === 'GET') return { statusCode: 404 }; throw new Error('TIMEOUT'); } }), /TIMEOUT/);
  await assert.rejects(() => submitOnce(options), /CANCEL_RECONCILIATION_REQUIRED/);
  assert.strictEqual(posts, 1);
  console.log('National cancellation request: XML signature and official XSD validated');
}
if (require.main === module) run().catch(err => { console.error(err); process.exitCode = 1; });
module.exports = { run };
