'use strict';

// Construção isolada do pedido. O envio fica desabilitado até que a
// reconciliação e a persistência de eventos sejam implementadas e testadas.
const { signXmlNode, verifyXmlSignature } = require('./xmldsig');
const { formatDateTimeSaoPaulo } = require('./national-emissor-provider');
const zlib = require('zlib');
const { XMLParser, XMLValidator } = require('fast-xml-parser');

function escapeXml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function buildCancellationRequest({ accessKey, authorCnpj, environment, reason, certData, now = new Date() }) {
  const key = String(accessKey || '').trim();
  const author = String(authorCnpj || '').trim();
  const explanation = String(reason || '').trim();
  if (!/^\d{50}$/.test(key)) throw new Error('CANCEL_ACCESS_KEY_INVALID');
  if (!/^\d{14}$/.test(author)) throw new Error('CANCEL_AUTHOR_INVALID');
  if (!['production', 'homologation'].includes(environment)) throw new Error('CANCEL_ENVIRONMENT_INVALID');
  if (explanation.length < 15 || explanation.length > 255) throw new Error('CANCEL_REASON_INVALID');
  if (!certData?.loaded || !certData?.isValid || !certData?.pemKey || !certData?.pemCert) throw new Error('CERT_INVALID');
  const id = `PRE${key}101101`;
  const when = formatDateTimeSaoPaulo(now);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><pedRegEvento xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infPedReg Id="${id}"><tpAmb>${environment === 'production' ? 1 : 2}</tpAmb><verAplic>DEXMED-1.0</verAplic><dhEvento>${when}</dhEvento><CNPJAutor>${author}</CNPJAutor><chNFSe>${key}</chNFSe><e101101><xDesc>Cancelamento de NFS-e</xDesc><cMotivo>1</cMotivo><xMotivo>${escapeXml(explanation)}</xMotivo></e101101></infPedReg></pedRegEvento>`;
  const signed = signXmlNode({ xml, targetId: id, pemKey: certData.pemKey, pemCert: certData.pemCert });
  if (!verifyXmlSignature({ signedXml: signed, pemCert: certData.pemCert })) throw new Error('CANCEL_SIGNATURE_INVALID');
  return { id, xml: signed };
}

// Só um evento oficial com a mesma chave e o tipo de cancelamento comprova
// o cancelamento. HTTP 200 ou a mera existência de XML não são suficientes.
function parseCancellationEvent(body, accessKey) {
  let data;
  try { data = typeof body === 'string' ? JSON.parse(body) : body; } catch (_) { throw new Error('CANCEL_EVENT_RESPONSE_INVALID'); }
  let encoded = data?.eventoXmlGZipB64;
  if (typeof encoded !== 'string' && Array.isArray(data?.eventos)) {
    const matches = data.eventos.filter(e => String(e?.chaveAcesso) === accessKey && Number(e?.tipoEvento) === 101101 && Number(e?.numeroPedidoRegistroEvento) === 1);
    if (matches.length !== 1 || typeof matches[0].arquivoXml !== 'string') throw new Error('CANCEL_EVENT_LIST_IDENTITY_MISMATCH');
    encoded = matches[0].arquivoXml;
  }
  if (typeof encoded !== 'string') {
    const shape = Object.entries(data || {}).map(([key, value]) => `${key}:${Array.isArray(value) ? 'array' : typeof value}`).join(',');
    const list = Array.isArray(data?.eventos) ? data.eventos : [];
    const first = list[0];
    const firstShape = first && typeof first === 'object' ? Object.entries(first).map(([key, value]) => `${key}:${Array.isArray(value) ? 'array' : typeof value}`).join(',') : typeof first;
    console.log(`CANCEL_EVENT_RESPONSE_SHAPE ${shape} count=${list.length} first=${firstShape}`);
    throw new Error('CANCEL_EVENT_XML_MISSING');
  }
  let xml;
  try {
    if (encoded.trim().startsWith('<')) xml = encoded;
    else {
      let bytes = Buffer.from(encoded, 'base64');
      // O GET da SEFIN pode encapsular o conteúdo gzip/base64 em outro base64.
      if (bytes.subarray(0, 4).toString('ascii') === 'H4sI') bytes = Buffer.from(bytes.toString('ascii'), 'base64');
      xml = (bytes[0] === 0x1f && bytes[1] === 0x8b ? zlib.gunzipSync(bytes, { maxOutputLength: 1000000 }) : bytes).toString('utf8');
    }
    if (Buffer.byteLength(xml, 'utf8') > 1000000) throw new Error('size');
  }
  catch (_) { console.log(`CANCEL_EVENT_FORMAT_ERROR encodedLength=${encoded.length} rawXml=${encoded.trim().startsWith('<')} prefixHex=${Buffer.from(encoded, 'base64').subarray(0, 4).toString('hex')}`); throw new Error('CANCEL_EVENT_XML_INVALID'); }
  if (XMLValidator.validate(xml) !== true) {
    console.log(`CANCEL_EVENT_FORMAT_ERROR encodedLength=${encoded.length} rawXml=${encoded.trim().startsWith('<')} prefixHex=${Buffer.from(encoded, 'base64').subarray(0, 4).toString('hex')} decodedLength=${xml.length} xmlPrefix=${xml.trim().startsWith('<')}`);
    throw new Error('CANCEL_EVENT_XML_INVALID');
  }
  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, removeNSPrefix: true }).parse(xml);
  const event = parsed?.evento?.infEvento;
  const request = event?.pedRegEvento?.infPedReg;
  if (!event || !request || String(request.chNFSe) !== accessKey || !Object.hasOwn(request, 'e101101') || !/^0{0,2}1$/.test(String(event.nSeqEvento)) || event['@_Id'] !== `EVT${accessKey}101101001`) {
    console.log(`CANCEL_EVENT_DIAGNOSTIC root=${Object.keys(parsed || {}).join(',')} event=${Boolean(event)} request=${Boolean(request)} keyMatches=${String(request?.chNFSe) === accessKey} typePresent=${Boolean(request && Object.hasOwn(request, 'e101101'))} sequence=${String(event?.nSeqEvento || '')} idMatches=${event?.['@_Id'] === `EVT${accessKey}101101001`}`);
    throw new Error('CANCEL_EVENT_IDENTITY_MISMATCH');
  }
  return { status: 'CANCELLED', xml, eventId: event['@_Id'], processedAt: event.dhProc };
}

// O armazenamento deve registrar SUBMITTING ANTES do POST e impedir repetição
// após erro ambíguo. O chamador consulta a SEFIN novamente para reconciliar.
async function submitOnce({ accessKey, signedXml, certData, transport, baseUrl, store, validateXml }) {
  if (!/^\d{50}$/.test(String(accessKey || ''))) throw new Error('CANCEL_ACCESS_KEY_INVALID');
  if (baseUrl !== 'https://sefin.nfse.gov.br/SefinNacional' && baseUrl !== 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional') throw new Error('CANCEL_ENDPOINT_INVALID');
  if (!certData?.loaded || !certData?.isValid) throw new Error('CERT_INVALID');
  const url = `${baseUrl}/nfse/${accessKey}/eventos/101101/1`;
  const prior = await store.read(accessKey);
  if (prior?.status === 'CANCELLED') return { status: 'ALREADY_CANCELLED' };
  const existing = await transport({ method: 'GET', url, certData, timeout: 30000 });
  if (existing.statusCode === 200) {
    const result = parseCancellationEvent(existing.body, accessKey);
    await store.record(accessKey, 'CANCELLED', result.eventId || '');
    return result;
  }
  if (existing.statusCode !== 404) throw new Error(`CANCEL_PRECHECK_HTTP_${existing.statusCode}`);
  if (prior) throw new Error('CANCEL_RECONCILIATION_REQUIRED');
  await validateXml(signedXml);
  await store.record(accessKey, 'SUBMITTING', '');
  const response = await transport({ method: 'POST', url: `${baseUrl}/nfse/${accessKey}/eventos`, certData, timeout: 30000,
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ pedidoRegistroEventoXmlGZipB64: zlib.gzipSync(Buffer.from(signedXml, 'utf8')).toString('base64') }) });
  if (response.statusCode !== 200 && response.statusCode !== 201) throw new Error(`CANCEL_POST_HTTP_${response.statusCode}_RECONCILIATION_REQUIRED`);
  const result = parseCancellationEvent(response.body, accessKey);
  await store.record(accessKey, 'CANCELLED', result.eventId || '');
  return result;
}

module.exports = { buildCancellationRequest, parseCancellationEvent, submitOnce };
