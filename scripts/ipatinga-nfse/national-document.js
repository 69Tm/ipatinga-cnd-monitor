'use strict';

const crypto = require('crypto');
const { XMLParser, XMLValidator } = require('fast-xml-parser');
const { CONFIG } = require('./config');
const { createNationalIssuerProvider } = require('./national-emissor-provider');

// Preserva os bytes do XML retornado pela SEFIN e exige correspondência com o ledger.
function validateNationalOfficialXml(xml, entry, environment) {
  if (!['production', 'homologation'].includes(environment)) throw new Error('NATIONAL_DOCUMENT_ENVIRONMENT_INVALID');
  if (entry?.environment && String(entry.environment).toLowerCase() !== environment) throw new Error('NATIONAL_DOCUMENT_ENVIRONMENT_MISMATCH');
  if (!entry || entry.status !== 'ISSUED') throw new Error('NATIONAL_DOCUMENT_LEDGER_NOT_ISSUED');
  const key = String(entry.nfse_chave || '').trim().toUpperCase();
  const dpsId = String(entry.dps_id || '').trim();
  const number = String(entry.nfse_numero || '').trim();
  if (!/^[A-Z0-9]{50}$/.test(key) || !/^DPS\d{42}$/.test(dpsId) || !/^\d+$/.test(number)) {
    throw new Error('NATIONAL_DOCUMENT_LEDGER_IDENTITY_INCOMPLETE');
  }
  if (typeof xml !== 'string' || XMLValidator.validate(xml) !== true) throw new Error('NATIONAL_DOCUMENT_XML_INVALID');
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, removeNSPrefix: true });
  const doc = parser.parse(xml);
  const info = doc?.NFSe?.infNFSe;
  const dps = info?.DPS?.infDPS;
  const actualKey = String(info?.['@_Id'] || '').replace(/^NFS/i, '').toUpperCase();
  const actualNumber = String(info?.nNFSe || '').trim();
  const actualDps = String(dps?.['@_Id'] || '').trim();
  const issuer = String(dps?.prest?.CNPJ || '').trim();
  const env = String(dps?.tpAmb || '').trim();
  if (actualKey !== key || actualNumber !== number || actualDps !== dpsId || issuer !== CONFIG.PRESTADOR.CNPJ_DIGITS || env !== (environment === 'production' ? '1' : '2')) {
    throw new Error('NATIONAL_DOCUMENT_IDENTITY_MISMATCH');
  }
  const bytes = Buffer.from(xml, 'utf8');
  return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), nfseNumero: number, accessKey: key, dpsId };
}

async function readNationalOfficialNfse({ entry, environment, certData }, dependencies = {}) {
  if (!certData || !certData.loaded || !certData.isValid) throw new Error('CERT_INVALID');
  const provider = dependencies.provider || createNationalIssuerProvider({ environment });
  const response = await provider.getNfse({ accessKey: entry?.nfse_chave, certData });
  if (!response || response.status !== 'FOUND') throw new Error(`NATIONAL_DOCUMENT_QUERY_FAILED: HTTP ${response?.statusCode || 'UNKNOWN'}`);
  return validateNationalOfficialXml(response.xml, entry, environment);
}

module.exports = { validateNationalOfficialXml, readNationalOfficialNfse };
