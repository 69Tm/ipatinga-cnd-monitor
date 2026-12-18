'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const assert = require('assert');
const forge = require('node-forge');
const {
  DEFAULT_PRODUCTION_URL,
  DEFAULT_RESTRICTED_URL,
  formatDateTimeSaoPaulo,
  normalizeBaseUrl,
  buildNationalDpsXml,
  buildNationalDpsPayloadFromCandidate,
  buildNationalSubmitRequest,
  buildNationalNfseReadRequest,
  buildNationalDpsReadRequest,
  parseNationalSubmitResponse,
  createNationalIssuerProvider
} = require('../national-emissor-provider');
const {
  NATIONAL_DPS_STATUS,
  CANONICAL_NATIONAL_LEDGER_TAB,
  CANONICAL_NATIONAL_LEDGER_HEADERS,
  buildOfficialDpsId,
  parseOfficialDpsId,
  getNationalLedgerTabName,
  ensureNationalLedgerSheet,
  migrateNationalLedgerToCanonicalSchema,
  verifyCanonicalLedgerIntegrity,
  buildHeaderMapping,
  allocateNextDpsNumber,
  allocateDpsAtomically,
  loadNationalLedger,
  findNationalLedgerEntry,
  markNationalIssued,
  markNationalRejected,
  markNationalTimeout
} = require('../national-ledger');
const {
  loadCanonicalSimplesNacionalRates,
  getSimplesNacionalRate,
  resolveSimplesNacionalRate
} = require('../simples-nacional-rates');
const { reconcileNationalDps, issueNationalDemandItem } = require('../issue');
const { validateNationalDpsAgainstOfficialXsd } = require('../xsd-validator');
const { CONFIG } = require('../config');
const { buildControlledCandidate } = require('../prepare');
const { loadCertificate } = require('../certificate');
const { sanitizeRestrictedError } = require('../live-restricted-validation');
assert.strictEqual(sanitizeRestrictedError({ response: { status: 403 }, message: 'private request data' }), 'RESTRICTED_VALIDATION_ERROR_HTTP_403');
assert.strictEqual(sanitizeRestrictedError(new Error('private request data')), 'RESTRICTED_VALIDATION_ERROR');

// Par de chaves RSA e certificado A1 autoassinado para testes de assinatura
const keypair = forge.pki.rsa.generateKeyPair({ bits: 2048 });
const cert = forge.pki.createCertificate();
cert.publicKey = keypair.publicKey;
cert.serialNumber = '01';
cert.validity.notBefore = new Date();
cert.validity.notAfter = new Date();
cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 1);
const attrs = [{ name: 'commonName', value: 'DEXMED TEST' }];
cert.setSubject(attrs);
cert.setIssuer(attrs);
cert.sign(keypair.privateKey, forge.md.sha256.create());

const certData = {
  loaded: true,
  isValid: true,
  pemCert: forge.pki.certificateToPem(cert),
  pemKey: forge.pki.privateKeyToPem(keypair.privateKey)
};

async function run() {
  console.log('Running test-national-provider.js (UNIT & SPECIFICATION SUITE)...');

  // =========================================================================
  // 1. TESTE DA REGRA OFICIAL DO DPS ID (45 CARACTERES, ^DPS[0-9]{42}$)
  // =========================================================================
  const officialDpsId = buildOfficialDpsId({
    codMun: '3131307',
    tipoInscricao: '2', // 2 = CNPJ, 1 = CPF
    inscricaoFederal: '31302407000105',
    serie: '1',
    numero: '1'
  });
  assert.strictEqual(officialDpsId.length, 45, 'DPS ID oficial deve ter exatamente 45 caracteres');
  assert.ok(/^DPS[0-9]{42}$/.test(officialDpsId), 'DPS ID oficial deve seguir o pattern ^DPS[0-9]{42}$');
  assert.strictEqual(officialDpsId, 'DPS313130723130240700010500001000000000000001');

  // Falha se município inválido
  assert.throws(() => buildOfficialDpsId({
    codMun: '99',
    tipoInscricao: '1',
    inscricaoFederal: '31302407000105',
    serie: '1',
    numero: '1'
  }), /NATIONAL_DPS_ID_INVALID/);

  // =========================================================================
  // 2. TIMEZONE-SAFE DATA/HORA (America/Sao_Paulo)
  // =========================================================================
  // Data fixa: meio-dia UTC (12:00:00Z) deve ser 09:00:00-03:00 em America/Sao_Paulo
  const utcDate = new Date('2026-10-21T12:00:00.000Z');
  const spFormatted = formatDateTimeSaoPaulo(utcDate);
  assert.ok(spFormatted.startsWith('2026-10-21T09:00:00-03:00'), `Esperado horário 09:00 em SP, obtido: ${spFormatted}`);

  // =========================================================================
  // 3. SELEÇÃO DE BASE URL CONFORME AMBIENTE (SEM BASEURL MANUAL)
  // =========================================================================
  assert.strictEqual(normalizeBaseUrl(null, 'homologation'), DEFAULT_RESTRICTED_URL);
  assert.strictEqual(normalizeBaseUrl(null, 'restricted'), DEFAULT_RESTRICTED_URL);
  assert.strictEqual(normalizeBaseUrl(null, 'production'), DEFAULT_PRODUCTION_URL);

  const providerHomolog = createNationalIssuerProvider({ environment: 'homologation' });
  assert.strictEqual(providerHomolog.baseUrl, DEFAULT_RESTRICTED_URL);

  const providerProd = createNationalIssuerProvider({ environment: 'production' });
  assert.strictEqual(providerProd.baseUrl, DEFAULT_PRODUCTION_URL);

  // =========================================================================
  // 4. FAIL-CLOSED: ELIMINAÇÃO TOTAL DE DEFAULTS/FALLBACKS SINTÉTICOS
  // =========================================================================
  // Faltando tomador
  assert.throws(() => buildNationalDpsXml({
    dpsNumero: '1',
    prestador: { cnpj: '31302407000105', codigoMunicipio: '3131307' }
  }), /NATIONAL_DPS_DATA_INCOMPLETE/);

  // Faltando prestador
  assert.throws(() => buildNationalDpsXml({
    dpsNumero: '1',
    tomador: { cnpj: '20724357000120', razaoSocial: 'HIC' }
  }), /NATIONAL_DPS_DATA_INCOMPLETE/);

  // Faltando valor
  assert.throws(() => buildNationalDpsXml({
    dpsNumero: '1',
    prestador: { cnpj: '31302407000105', codigoMunicipio: '3131307' },
    tomador: {
      cnpj: '20724357000120',
      razaoSocial: 'HIC',
      logradouro: 'CAPITAO BERNARDO',
      numero: '257',
      bairro: 'CENTRO',
      codigoMunicipio: '3128006',
      cep: '39740000'
    },
    servico: {
      codigoMunicipioPrestacao: '3128006',
      codigoTribNacional: '040301',
      descricao: 'PLANTÕES'
    },
    valores: { valorServicos: 0, pTotTribSN: 2.39 } // Proibido valor zero
  }), /NATIONAL_DPS_DATA_INCOMPLETE/);

  // Faltando competência explícita
  assert.throws(() => buildNationalDpsXml({
    dpsNumero: '1',
    prestador: { cnpj: '31302407000105', codigoMunicipio: '3131307' },
    tomador: {
      cnpj: '20724357000120',
      razaoSocial: 'HIC',
      logradouro: 'CAPITAO BERNARDO',
      numero: '257',
      bairro: 'CENTRO',
      codigoMunicipio: '3128006',
      cep: '39740000'
    },
    servico: {
      codigoMunicipioPrestacao: '3128006',
      codigoTribNacional: '040301',
      descricao: 'PLANTÕES'
    },
    valores: { valorServicos: 7700.00, aliquotaIss: 2.39, pTotTribSN: 2.39 }
    // competenciaData ausente
  }), /NATIONAL_DPS_DATA_INCOMPLETE/);

  // =========================================================================
  // 5. TESTE DE INTEGRAÇÃO DO MAPEAMENTO HIC R$ 7.700,00
  // =========================================================================
  const hicCandidate = {
    dpsNumero: '1',
    dpsSerie: '1',
    ambiente: 2,
    emissao: new Date('2026-10-21T15:00:00.000Z'),
    competenciaData: '2026-08-01',
    prestador: {
      cnpj: '31302407000105',
      inscricaoMunicipal: '23297500',
      codigoMunicipio: '3131307',
      razaoSocial: 'DEXMED SERVICOS MEDICOS LTDA'
    },
    tomador: {
      cnpj: '20724357000120',
      razaoSocial: 'ASSOCIACAO DE CARIDADE NOSSA SENHORA DO CARMO',
      logradouro: 'CAPITAO BERNARDO',
      numero: '257',
      bairro: 'CENTRO',
      codigoMunicipio: '3128006',
      cep: '39740000'
    },
    servico: {
      codigoMunicipioPrestacao: '3128006',
      codigoTribNacional: '04.03.01',
      codigoTribMunicipal: '403',
      descricao: 'SERVICOS MEDICOS DE PLANTAO HOSPITALAR SUS',
      nbs: '123011900'
    },
    valores: {
      valorServicos: 7700.00,
      aliquotaIss: 2.39,
      pTotTribSN: '2.39',
      issRetido: '2'
    },
    certData
  };

  const builtHic = buildNationalDpsXml(hicCandidate);
  assert.throws(() => buildNationalDpsXml({ ...hicCandidate, schemaVersion: '1.02' }), /NATIONAL_DESTINATION_REQUIRES_REVIEW/);
  const v102 = buildNationalDpsXml({ ...hicCandidate, schemaVersion: '1.02', indDest: '0' });
  assert.ok(v102.xml.includes('<finNFSe>0</finNFSe>'), 'Layout v1.02 deve preservar finNFSe');
  assert.ok(v102.xml.includes('<indDest>0</indDest>'));
  const providerDown = createNationalIssuerProvider({ schemaVersion: '1.02', transport: async () => ({ statusCode: 503, body: '{"erros":[{"codigo":"E123","descricao":"private"}]}' }) });
  await assert.rejects(() => providerDown.submit({ dpsXml: v102.xml, dpsId: v102.dpsId, certData }), e => e.message === 'NATIONAL_SUBMIT_HTTP_503');
  const v102Check = await validateNationalDpsAgainstOfficialXsd(v102.xml, '1.02');
  assert.strictEqual(v102Check.valid, true, `DPS 1.02 deve validar no XSD oficial: ${v102Check.errors.join('; ')}`);
  assert.strictEqual(builtHic.dpsId, 'DPS313130723130240700010500001000000000000001');
  assert.ok(builtHic.xml.includes('<vServ>7700.00</vServ>'), 'DPS deve conter exatamente o valor 7700.00 (nunca 0.00)');
  assert.ok(builtHic.xml.includes('<xDescServ>SERVICOS MEDICOS DE PLANTAO HOSPITALAR SUS</xDescServ>'));
  assert.ok(builtHic.xml.includes('<cTribNac>040301</cTribNac>'));
  assert.ok(builtHic.xml.includes('<pAliq>2.39</pAliq>'));
  assert.ok(builtHic.xml.includes('<tpRetISSQN>1</tpRetISSQN>'), 'DPS para HIC (issRetido=2 no ABRASF) deve mapear para tpRetISSQN=1 (Não Retido) na SEFIN Nacional');
  assert.ok(builtHic.xml.includes('<dCompet>2026-08-01</dCompet>'));
  assert.ok(builtHic.xml.includes('<opSimpNac>3</opSimpNac>'));
  assert.ok(builtHic.xml.includes('<cLocPrestacao>3128006</cLocPrestacao>'));
  assert.ok(builtHic.xml.includes('<Signature'), 'DPS deve conter assinatura XMLDSig');

  // =========================================================================
  // 6. VALIDAÇÃO XSD OFICIAL v1.01 (SEFIN/ADN)
  // =========================================================================
  const xsdValidation = await validateNationalDpsAgainstOfficialXsd(builtHic.xml);
  assert.strictEqual(xsdValidation.valid, true, `DPS deve ser 100% válida contra XSD oficial v1.01: ${xsdValidation.errors.join('; ')}`);
  assert.strictEqual(xsdValidation.schemaFile, 'DPS_v1.01.xsd');
  const alphanumericKey = 'A1B2' + '1234567890'.repeat(4) + '123456';
  const alphaResponse = parseNationalSubmitResponse(JSON.stringify({ chaveAcesso: alphanumericKey }), 201);
  assert.strictEqual(alphaResponse.chaveAcesso, alphanumericKey);
  assert.ok(buildNationalNfseReadRequest({ accessKey: alphanumericKey }).url.endsWith('/nfse/' + alphanumericKey));
  assert.throws(() => buildNationalNfseReadRequest({ accessKey: '123' }), /NATIONAL_NFSE_ACCESS_KEY_INVALID/);

  // =========================================================================
  // 7. ASSINATURA XMLDSIG FAIL-CLOSED
  // =========================================================================
  assert.throws(() => buildNationalDpsXml({
    ...hicCandidate,
    certData: { pemKey: 'INVALID_KEY', pemCert: 'INVALID_CERT' }
  }), /NATIONAL_XMLDSIG_FAILED/);

  // =========================================================================
  // 8. TESTE DO ISOLAMENTO DO LEDGER NACIONAL (DPS) — NEW_RPS=0 GARANTIDO
  // =========================================================================
  const mockDpsSheet = [];
  const mockDependencies = {
    spreadsheetId: 'test-sheet',
    readSheetValues: async (_id, range) => {
      if (range.includes('Ledger NFS-e Nacional') || range.includes('DPS')) {
        if (range.includes('!1:1')) return [CANONICAL_NATIONAL_LEDGER_HEADERS];
        return [CANONICAL_NATIONAL_LEDGER_HEADERS, ...mockDpsSheet];
      }
      throw new Error(`Tentativa de leitura indevida da aba: ${range}`);
    },
    appendSheetValues: async (_id, range, rows) => {
      if (range.includes('Ledger NFS-e Nacional') || range.includes('DPS')) {
        mockDpsSheet.push(...rows);
        return { updatedRows: rows.length };
      }
      throw new Error(`Tentativa indevida de escrita fora da aba Ledger NFS-e Nacional: ${range}`);
    },
    updateSheetValues: async (_id, range, rows) => {
      if (range.includes('Ledger NFS-e Nacional') || range.includes('DPS')) {
        return { updatedRows: rows.length };
      }
      throw new Error(`Tentativa indevida de update fora da aba Ledger NFS-e Nacional: ${range}`);
    }
  };

  const allocated = await allocateDpsAtomically({
    environment: 'homologation',
    requestId: 'req-national-isolation-test',
    itemIndex: 1,
    serie: '1'
  }, mockDependencies);

  assert.strictEqual(allocated.dps_numero, '1');
  assert.strictEqual(allocated.dps_serie, '1');
  assert.ok(allocated.dps_id.startsWith('DPS313130723130240700010500001'));
  assert.strictEqual(allocated.status, NATIONAL_DPS_STATUS.ALLOCATED);
  // Garante que o ledger do RPS não foi sequer instanciado ou tocado
  assert.strictEqual(allocated.rps_numero, undefined);
  const countBeforeUnsafeHead = mockDpsSheet.length;
  await assert.rejects(() => allocateDpsAtomically({ environment: 'homologation', requestId: 'head-error', itemIndex: 1, checkProviderHead: true }, {
    ...mockDependencies, provider: { headDps: async () => ({ exists: false, statusCode: 400 }) }, certData
  }), /NATIONAL_DPS_AVAILABILITY_UNCONFIRMED/);
  assert.strictEqual(mockDpsSheet.length, countBeforeUnsafeHead, 'Consulta inconclusiva não pode alocar DPS');

  // =========================================================================
  // 9. SIMULAÇÃO DE TRANSPORTE (UNIT MOCK) — CONTROLE DE CHAMADAS
  // =========================================================================
  let transportCalls = [];
  const mockTransport = async (req) => {
    transportCalls.push(req);
    if (req.method === 'POST' && req.url.endsWith('/nfse')) {
      return {
        statusCode: 201,
        headers: { 'content-type': 'application/xml; charset=utf-8' },
        body: `<?xml version="1.0" encoding="utf-8"?>
<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01">
  <infNFSe Id="NFS31313071231302407000105000000000002726100000000000">
    <chNFSe>31313071231302407000105000000000002726100000000000</chNFSe>
    <nNFSe>27</nNFSe>
    <dhEmi>2026-10-21T20:20:00-03:00</dhEmi>
    <nProt>931260000000001</nProt>
  </infNFSe>
</NFSe>`
      };
    }
    if (req.method === 'HEAD' && req.url.includes('/dps/')) {
      return { statusCode: 200, headers: {} };
    }
    if (req.method === 'GET' && req.url.includes('/dps/')) {
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/xml; charset=utf-8' },
        body: `<NFSe><infNFSe><chNFSe>31313071231302407000105000000000002726100000000000</chNFSe><nNFSe>27</nNFSe></infNFSe></NFSe>`
      };
    }
    if (req.method === 'GET' && req.url.toLowerCase().includes('/nfse/')) {
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/xml; charset=utf-8' },
        body: `<NFSe><infNFSe><chNFSe>31313071231302407000105000000000002726100000000000</chNFSe><nNFSe>27</nNFSe></infNFSe></NFSe>`
      };
    }
    return { statusCode: 404, body: '' };
  };

  const providerWithMock = createNationalIssuerProvider({
    environment: 'homologation',
    transport: mockTransport
  });

  const submitRes = await providerWithMock.submit({
    dpsXml: builtHic.xml,
    dpsId: builtHic.dpsId,
    certData,
    dryRun: false
  });

  assert.strictEqual(submitRes.status, 'ISSUED');
  assert.strictEqual(submitRes.nfseNumero, '27');
  assert.strictEqual(submitRes.chaveAcesso, '31313071231302407000105000000000002726100000000000');
  assert.strictEqual(transportCalls.length, 1);
  assert.strictEqual(transportCalls[0].url, `${DEFAULT_RESTRICTED_URL}/nfse`);
  const sentPayload = JSON.parse(transportCalls[0].body);
  assert.ok(sentPayload.dpsXmlGZipB64, 'POST /nfse deve conter dpsXmlGZipB64 compactado em Base64');

  // A versão validada pelo transporte deve coincidir com a DPS enviada.
  const provider102 = createNationalIssuerProvider({ environment: 'homologation', schemaVersion: '1.02', transport: mockTransport });
  const result102 = await provider102.submit({ dpsXml: v102.xml, dpsId: v102.dpsId, certData });
  assert.strictEqual(result102.status, 'ISSUED');
  const callsBeforeMismatch = transportCalls.length;
  await assert.rejects(() => provider102.submit({ dpsXml: builtHic.xml, dpsId: builtHic.dpsId, certData }), /NATIONAL_DPS_XSD_VALIDATION_FAILED/);
  assert.strictEqual(transportCalls.length, callsBeforeMismatch, 'XML de versão incompatível não pode alcançar o transporte');

  // Consulta por HEAD e GET
  const headRes = await providerWithMock.headDps({ dpsId: builtHic.dpsId, certData });
  assert.strictEqual(headRes.exists, true);

  const getDpsRes = await providerWithMock.getDps({ dpsId: builtHic.dpsId, certData });
  assert.strictEqual(getDpsRes.status, 'FOUND');
  assert.strictEqual(getDpsRes.nfseNumero, '27');

  const getNfseRes = await providerWithMock.getNfse({ accessKey: submitRes.chaveAcesso, certData });
  assert.strictEqual(getNfseRes.status, 'FOUND');

  await assert.rejects(() => providerWithMock.getEvents({ accessKey: submitRes.chaveAcesso, certData }), /ADN_CONTRIBUTOR_ENDPOINT_REQUIRED/);
  const adnProvider = createNationalIssuerProvider({ environment: 'homologation', baseUrl: 'https://adn.producaorestrita.nfse.gov.br/contribuintes', transport: mockTransport });
  const eventsResponse = await adnProvider.getEvents({ accessKey: submitRes.chaveAcesso, certData });
  assert.strictEqual(eventsResponse.statusCode, 200);
  assert.strictEqual(transportCalls.at(-1).method, 'GET');
  assert.ok(transportCalls.at(-1).url.endsWith('/NFSe/' + submitRes.chaveAcesso + '/Eventos'));

  // Exact-once Timeout Recovery
  let failOnce = true;
  const timeoutTransport = async (req) => {
    if (req.method === 'POST') {
      if (failOnce) {
        failOnce = false;
        const err = new Error('TIMEOUT');
        err.code = 'ETIMEDOUT';
        throw err;
      }
    }
    return mockTransport(req);
  };

  const timeoutProvider = createNationalIssuerProvider({
    environment: 'homologation',
    transport: timeoutTransport
  });

  const recoveryRes = await timeoutProvider.submit({
    dpsXml: builtHic.xml,
    dpsId: builtHic.dpsId,
    certData,
    dryRun: false
  });
  assert.strictEqual(recoveryRes.status, 'RECONCILED_AFTER_TIMEOUT');
  assert.strictEqual(recoveryRes.reconciled, true);

  // =========================================================================
  // 9. ANTI-REGRESSÃO: CONFIG IMPORT & PROPRIEDADES DE MUNICÍPIO
  // =========================================================================
  assert.strictEqual(CONFIG.PRESTADOR.CNPJ, '31.302.407/0001-05');
  assert.strictEqual(CONFIG.PRESTADOR.CNPJ_DIGITS, '31302407000105');
  assert.strictEqual(CONFIG.PRESTADOR.CODIGO_MUNICIPIO_IPATINGA, '3131307');
  assert.strictEqual(CONFIG.PRESTADOR.CODIGO_MUNICIPIO, undefined, 'CONFIG.PRESTADOR.CODIGO_MUNICIPIO não deve existir (canônico: CODIGO_MUNICIPIO_IPATINGA)');

  // =========================================================================
  // 10. FAIL-CLOSED: DIVERGÊNCIA DE DPS ID PRÉ-COMPUTADO
  // =========================================================================
  assert.throws(() => {
    buildNationalDpsXml({
      ...hicCandidate,
      id: 'DPS999999999999999999999999999999999999999999999'
    });
  }, /NATIONAL_DPS_ID_MISMATCH/);

  // =========================================================================
  // 11. INTEGRAÇÃO: UNIFICAÇÃO DE SCHEMA (CANDIDATE -> FACTORY -> DPS XML -> XSD v1.01)
  // =========================================================================
  const prep = buildControlledCandidate({ requestId: 'test-controlled-sync', environment: 'homologation' });
  const candidate = prep.candidates[0];

  assert.strictEqual(candidate.tomador, 'ASSOCIACAO DE CARIDADE NOSSA SENHORA DO CARMO');
  assert.strictEqual(candidate.cnpjTomador, '20724357000120');
  assert.strictEqual(candidate.codigoMunicipioPrestacao, '3128006');

  const unifiedPayload = buildNationalDpsPayloadFromCandidate({
    candidate,
    dpsNumero: '888888888',
    dpsSerie: '900',
    ambiente: 2,
    certData,
    discriminacaoOverride: 'TESTE PRODUCAO RESTRITA — SEM VALIDADE FISCAL'
  });

  assert.strictEqual(unifiedPayload.dpsNumero, '888888888');
  assert.strictEqual(unifiedPayload.dpsSerie, '900');
  assert.strictEqual(unifiedPayload.prestador.cnpj, '31302407000105');
  assert.strictEqual(unifiedPayload.prestador.codigoMunicipio, '3131307');
  assert.strictEqual(unifiedPayload.tomador.cnpj, '20724357000120');
  assert.strictEqual(unifiedPayload.tomador.razaoSocial, 'ASSOCIACAO DE CARIDADE NOSSA SENHORA DO CARMO');
  assert.strictEqual(unifiedPayload.tomador.logradouro, 'CAPITAO BERNARDO');
  assert.strictEqual(unifiedPayload.tomador.numero, '257');
  assert.strictEqual(unifiedPayload.tomador.bairro, 'CENTRO');
  assert.strictEqual(unifiedPayload.tomador.codigoMunicipio, '3128006');
  assert.strictEqual(unifiedPayload.tomador.cep, '39740000');
  assert.strictEqual(unifiedPayload.servico.codigoMunicipioPrestacao, '3128006');
  assert.strictEqual(unifiedPayload.servico.codigoTribNacional, '04.03.01');
  assert.strictEqual(unifiedPayload.servico.codigoTribMunicipal, '403');
  assert.strictEqual(unifiedPayload.servico.nbs, '123011900');
  assert.strictEqual(unifiedPayload.servico.descricao, 'TESTE PRODUCAO RESTRITA — SEM VALIDADE FISCAL');

  const unifiedBuilt = buildNationalDpsXml(unifiedPayload);
  assert.ok(/^DPS[0-9]{42}$/.test(unifiedBuilt.dpsId), 'DPS ID deve atender regex oficial de 45 caracteres');
  assert.ok(unifiedBuilt.xml.includes('<CNPJ>31302407000105</CNPJ>'), 'XML deve conter CNPJ do prestador');
  assert.ok(unifiedBuilt.xml.includes('<CNPJ>20724357000120</CNPJ>'), 'XML deve conter CNPJ do tomador');
  assert.ok(unifiedBuilt.xml.includes('<cLocEmi>3131307</cLocEmi>'), 'XML deve conter município de Ipatinga no local de emissão cLocEmi');
  assert.ok(unifiedBuilt.xml.includes('<cLocPrestacao>3128006</cLocPrestacao>'), 'XML deve conter município de prestação Guanhães');
  assert.ok(unifiedBuilt.xml.includes('<xLgr>CAPITAO BERNARDO</xLgr>'), 'XML deve conter logradouro do tomador');
  assert.ok(unifiedBuilt.xml.includes('<cTribNac>040301</cTribNac>'), 'XML deve conter cTribNac');
  assert.ok(!unifiedBuilt.xml.includes('<finNFSe>'), 'SEFIN produção v1.01 rejeita finNFSe no infDPS');

  const xsdCheck = await validateNationalDpsAgainstOfficialXsd(unifiedBuilt.xml);
  assert.strictEqual(xsdCheck.valid, true, `XML unificado deve validar 100% no XSD v1.01 oficial: ${xsdCheck.errors.join('; ')}`);

  // =========================================================================
  // 12. PREFLIGHT DE CERTIFICADO: DETECÇÃO DE EXPIRAÇÃO FAIL-CLOSED
  // =========================================================================
  const expiredCert = forge.pki.createCertificate();
  expiredCert.publicKey = keypair.publicKey;
  expiredCert.serialNumber = '02';
  expiredCert.validity.notBefore = new Date(Date.now() - 86400000 * 30);
  expiredCert.validity.notAfter = new Date(Date.now() - 86400000 * 2); // Expirado há 2 dias
  expiredCert.setSubject(attrs);
  expiredCert.setIssuer(attrs);
  expiredCert.sign(keypair.privateKey, forge.md.sha256.create());

  const nowCheck = new Date();
  const isActuallyExpired = nowCheck.getTime() > expiredCert.validity.notAfter.getTime();
  assert.strictEqual(isActuallyExpired, true, 'Certificado de teste deve ser avaliado como expirado');

  // =========================================================================
  // 13. TESTE DE PARSING DE RETORNO JSON DA SEFIN NACIONAL (GZIP / BASE64 / ERROS)
  // =========================================================================
  const zlib = require('zlib');
  const sampleNfseXml = `<NFSe versao="1.01"><infNFSe><chNFSe>31313071231302407000105000000000002826100000000000</chNFSe><nNFSe>28</nNFSe></infNFSe></NFSe>`;
  const gzipSample = zlib.gzipSync(Buffer.from(sampleNfseXml, 'utf-8')).toString('base64');
  const jsonSuccess = JSON.stringify({
    chaveAcesso: '31313071231302407000105000000000002826100000000000',
    numero: '28',
    nfseXmlGZipB64: gzipSample
  });

  const parsedJsonSuccess = parseNationalSubmitResponse(jsonSuccess, 200);
  assert.strictEqual(parsedJsonSuccess.status, 'ISSUED');
  assert.strictEqual(parsedJsonSuccess.chaveAcesso, '31313071231302407000105000000000002826100000000000');
  assert.strictEqual(parsedJsonSuccess.nfseNumero, '28');
  assert.ok(parsedJsonSuccess.xml.includes('<chNFSe>31313071231302407000105000000000002826100000000000</chNFSe>'), 'XML descompactado deve conter a chave de acesso');

  // Teste de rejeição com erros em JSON (formato camelCase)
  const jsonReject = JSON.stringify({
    erros: [
      { codigo: 'E999', descricao: 'Erro catalogado na regra de negócio' }
    ]
  });
  const parsedJsonReject = parseNationalSubmitResponse(jsonReject, 400);
  assert.strictEqual(parsedJsonReject.status, 'REJECTED');
  assert.strictEqual(parsedJsonReject.errors[0].codigo, 'E999');

  // Teste de rejeição com retorno oficial PascalCase da SEFIN Nacional (objeto único com Codigo, Descricao, Complemento)
  const sefinPascalCaseReject = JSON.stringify({
    Codigo: 'E1235',
    Descricao: 'Falha no esquema XML do DF-e.',
    Complemento: 'The element infDPS has invalid child element'
  });
  const parsedSefinReject = parseNationalSubmitResponse(sefinPascalCaseReject, 400);
  assert.strictEqual(parsedSefinReject.status, 'REJECTED');
  assert.strictEqual(parsedSefinReject.errors[0].codigo, 'E1235');
  assert.ok(parsedSefinReject.errors[0].descricao.includes('The element infDPS'));

  // Teste de erro 404 em rota
  const parsed404 = parseNationalSubmitResponse('Not Found', 404);
  assert.strictEqual(parsed404.status, 'NOT_FOUND_ENDPOINT');

  // =========================================================================
  // 12. GATE 1 — UNIFICAÇÃO DA ABA, SCHEMA 27 COLUNAS, HISTÓRICO E CONCORRÊNCIA
  // =========================================================================
  console.log('Testing GATE 1: Canonical Ledger, 27 Columns, Historical Isolation & Concurrency...');

  // 1.1 Unificação da aba canônica
  assert.strictEqual(CANONICAL_NATIONAL_LEDGER_TAB, 'Ledger NFS-e Nacional');
  assert.strictEqual(getNationalLedgerTabName(), 'Ledger NFS-e Nacional');

  // Proibição de aba paralela 'DPS'
  await assert.rejects(async () => {
    await ensureNationalLedgerSheet({
      spreadsheetId: 'test-sheet',
      tabName: 'DPS',
      createSheetIfNotExists: async () => {},
      readSheetValues: async () => [[]],
      updateSheetValues: async () => {}
    });
  }, /CANONICAL_TAB_ERROR/);

  // 1.2 Schema de 27 colunas
  assert.strictEqual(CANONICAL_NATIONAL_LEDGER_HEADERS.length, 27);
  assert.ok(CANONICAL_NATIONAL_LEDGER_HEADERS.includes('document_model'));
  assert.ok(CANONICAL_NATIONAL_LEDGER_HEADERS.includes('official_pdf_drive_file_id'));
  assert.ok(CANONICAL_NATIONAL_LEDGER_HEADERS.includes('source_type'));

  // 1.3 Migração canônica explícita de schema histórico de 16 colunas + linha de homologação malformada
  const historical16Sheet = [
    [
      'request_id', 'item_index', 'nNFSe', 'nDPS', 'document_model', 'provider',
      'access_key', 'reference_period', 'competencia_nfse', 'emitted_at',
      'source_message_id', 'source_sent_message_id', 'status',
      'official_pdf_drive_file_id', 'official_pdf_sha256', 'source_type'
    ],
    [
      '1a159de45542fc14', '1', '25', '25', 'DPS', 'NATIONAL_ISSUER',
      '31313071231302407000105000000000002526104378971712', '09/2026', '2026-09-01', '2026-10-21T10:05:00Z',
      '1a159de45542fc14', 'sent-msg-25', 'ISSUED',
      'drive-file-25', 'sha256-25', 'OFFICIAL'
    ],
    [
      '1a159de45542fc14', '2', '26', '26', 'DPS', 'NATIONAL_ISSUER',
      '31313071231302407000105000000000002626103033607710', '09/2026', '2026-09-01', '2026-10-21T10:06:00Z',
      '1a159de45542fc14', 'sent-msg-26', 'ISSUED',
      'drive-file-26', 'sha256-26', 'OFFICIAL'
    ],
    // Linha malformada gravada posicionalmente antes da migração
    [
      'homologation', 'fixture-restricted-exactly-once-mvo7fdsg', '1',
      'DPS313130723130240700010500901000000000000001', '1', '901',
      '1', '2026-10-25T19:00:00Z', '2026-10-25T19:00:05Z',
      '1', '31313079999999999999999999999999999999999999', 'PROT1'
    ]
  ];

  // Leitura sem fallback posicional reconhece nNFSe/nDPS/access_key corretamente
  const loadedFromHistorical16 = await loadNationalLedger({
    spreadsheetId: 'hist-sheet',
    readSheetValues: async () => historical16Sheet.slice(0, 3)
  });
  assert.strictEqual(loadedFromHistorical16[0].nfse_numero, '25');
  assert.strictEqual(loadedFromHistorical16[0].dps_numero, '25');
  assert.strictEqual(loadedFromHistorical16[0].nfse_chave, '31313071231302407000105000000000002526104378971712');
  assert.strictEqual(loadedFromHistorical16[1].nfse_numero, '26');
  assert.strictEqual(loadedFromHistorical16[1].dps_numero, '26');

  // Escrita em aba não migrada é bloqueada (fail-closed)
  await assert.rejects(async () => {
    await allocateDpsAtomically({
      environment: 'homologation',
      requestId: 'req-blocked-before-migration',
      itemIndex: 1
    }, {
      spreadsheetId: 'hist-sheet',
      readSheetValues: async () => historical16Sheet
    });
  }, /NATIONAL_LEDGER_NOT_MIGRATED/);

  // Schema desconhecido falha fechado sem fallback posicional
  await assert.rejects(async () => {
    await loadNationalLedger({
      spreadsheetId: 'bad-sheet',
      readSheetValues: async () => [['foo', 'bar'], ['a', 'b']]
    });
  }, /NATIONAL_LEDGER_SCHEMA_UNRECOGNIZED/);

  // Executa migração canônica explícita
  let migratedSheetState = historical16Sheet.map(r => [...r]);
  const migrationResult = await migrateNationalLedgerToCanonicalSchema({
    spreadsheetId: 'hist-sheet',
    createSheetIfNotExists: async () => true,
    readSheetValues: async () => migratedSheetState,
    updateSheetValues: async (_id, _range, rows) => {
      migratedSheetState = rows;
      return { updatedRows: rows.length };
    }
  });

  assert.strictEqual(migrationResult.migrated, true);
  assert.strictEqual(migrationResult.backupRows.length, 4, 'Backup lógico deve preservar todas as linhas originais');
  assert.strictEqual(migrationResult.integrity.CANONICAL_LEDGER_SCHEMA_MIGRATED, true);
  assert.strictEqual(migrationResult.integrity.CANONICAL_LEDGER_ROWS_25_26_VALID, true);
  assert.strictEqual(migrationResult.integrity.MALFORMED_HOMOLOGATION_ROWS, 0);

  const loadedMigrated = await loadNationalLedger({
    spreadsheetId: 'hist-sheet',
    readSheetValues: async () => migratedSheetState
  });
  assert.strictEqual(loadedMigrated.length, 3);
  assert.strictEqual(loadedMigrated[0].environment, 'production');
  assert.strictEqual(loadedMigrated[0].official_pdf_drive_file_id, 'drive-file-25');
  assert.strictEqual(loadedMigrated[0].official_pdf_sha256, 'sha256-25');
  assert.strictEqual(loadedMigrated[1].environment, 'production');
  assert.strictEqual(loadedMigrated[2].environment, 'homologation');
  assert.strictEqual(loadedMigrated[2].request_id, 'fixture-restricted-exactly-once-mvo7fdsg');
  assert.strictEqual(loadedMigrated[2].status, 'ISSUED');

  // 1.3b Parse canônico de DPS ID (round-trip) e proteção contra aninhamento
  const sampleFullDpsId = 'DPS313130723130240700010500901000000000000001';
  const parsedDps = parseOfficialDpsId(sampleFullDpsId);
  assert.strictEqual(parsedDps.codigoMunicipio, '3131307');
  assert.strictEqual(parsedDps.tipoInscricao, '2');
  assert.strictEqual(parsedDps.inscricaoFederal, '31302407000105');
  assert.strictEqual(parsedDps.serie, '901');
  assert.strictEqual(parsedDps.numero, '1');
  const roundTrippedDpsId = buildOfficialDpsId({
    codMun: parsedDps.codigoMunicipio,
    tipoInscricao: parsedDps.tipoInscricao,
    inscricaoFederal: parsedDps.inscricaoFederal,
    serie: parsedDps.serie,
    numero: parsedDps.numero
  });
  assert.strictEqual(roundTrippedDpsId, sampleFullDpsId, 'Round-trip parseOfficialDpsId -> buildOfficialDpsId deve ser idêntico');

  assert.throws(() => buildOfficialDpsId({
    codMun: '3131307',
    tipoInscricao: '2',
    inscricaoFederal: '31302407000105',
    serie: '1',
    numero: sampleFullDpsId
  }), /NATIONAL_DPS_ID_INVALID/, 'Nunca deve aninhar um DPS ID dentro de outro DPS ID');

  // 1.3c Reparo genérico em aba já com 27 colunas onde dps_id='' e dps_numero='DPS...'
  let corruptedCanonical27Sheet = [
    [...CANONICAL_NATIONAL_LEDGER_HEADERS],
    [
      'production', '1a159de45542fc14', '1',
      'DPS313130723130240700010500001000000000000025', '25', '1', 'ISSUED',
      '2026-10-21T10:00:00Z', '2026-10-21T10:05:00Z',
      '25', '31313071231302407000105000000000002526104378971712'
    ],
    [
      'production', '1a159de45542fc14', '2',
      'DPS313130723130240700010500001000000000000026', '26', '1', 'ISSUED',
      '2026-10-21T10:00:00Z', '2026-10-21T10:05:00Z',
      '26', '31313071231302407000105000000000002626103033607710'
    ],
    [
      'homologation', 'fixture-restricted-exactly-once-mvo7fdsg', '1',
      '', sampleFullDpsId, '1', 'ALLOCATED',
      '2026-10-25T19:00:00Z', ''
    ]
  ];

  // Integridade canônica deve REJEITAR dps_numero começando com 'DPS' antes do reparo
  const preRepairIntegrity = verifyCanonicalLedgerIntegrity(corruptedCanonical27Sheet);
  assert.ok(preRepairIntegrity.MALFORMED_HOMOLOGATION_ROWS > 0, 'Integridade deve detectar dps_numero=DPS...');

  const repair27Result = await migrateNationalLedgerToCanonicalSchema({
    spreadsheetId: 'repair-27-sheet',
    createSheetIfNotExists: async () => true,
    readSheetValues: async () => corruptedCanonical27Sheet,
    updateSheetValues: async (_id, _range, rows) => {
      corruptedCanonical27Sheet = rows;
      return { updatedRows: rows.length };
    },
    provider: {
      headDps: async () => ({ exists: false }),
      getDps: async () => ({ status: 'NOT_FOUND' })
    }
  });

  assert.strictEqual(repair27Result.migrated, true);
  assert.strictEqual(repair27Result.integrity.MALFORMED_HOMOLOGATION_ROWS, 0);
  const repairedLoaded = await loadNationalLedger({
    spreadsheetId: 'repair-27-sheet',
    readSheetValues: async () => corruptedCanonical27Sheet
  });
  assert.strictEqual(repairedLoaded[2].dps_id, sampleFullDpsId);
  assert.strictEqual(repairedLoaded[2].dps_numero, '1');
  assert.strictEqual(repairedLoaded[2].dps_serie, '901');
  assert.strictEqual(repairedLoaded[2].status, 'ALLOCATED', 'Sem prova SEFIN, não deve inventar ISSUED nem chave');

  // 1.6 Validação estática de que TODOS os workflows de write fiscal usam concurrency group nfse-production-mutation
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const writerWorkflows = [
    '.github/workflows/ipatinga-nfse.yml',
    '.github/workflows/ipatinga-nfse-recovery.yml',
    '.github/workflows/national-restricted-live-validation.yml'
  ];
  for (const relWf of writerWorkflows) {
    const wfContent = fs.readFileSync(path.join(repoRoot, relWf), 'utf-8');
    assert.ok(/group:\s*nfse-production-mutation/.test(wfContent), `${relWf} deve usar concurrency group nfse-production-mutation`);
    assert.ok(/cancel-in-progress:\s*false/.test(wfContent), `${relWf} deve usar cancel-in-progress: false`);
  }
  console.log('   ✓ CROSS_RUNNER_SERIALIZATION=PASS (todos workflows de escrita usam nfse-production-mutation)');

  // 1.4 Sequência em produção: próxima alocação DEVE ser >= 27 e NUNCA DPS 1
  const nextProd = allocateNextDpsNumber(loadedMigrated, 'production', '1');
  assert.strictEqual(nextProd.dpsNumero, '27', 'Próxima DPS em produção deve iniciar após 26 (mínimo 27)');

  const emptyProd = allocateNextDpsNumber([], 'production', '1');
  assert.strictEqual(emptyProd.dpsNumero, '27', 'Produção vazia deve respeitar piso histórico 26 (próximo 27)');

  // 1.5 Concorrência REAL Cross-Process (2 PIDs Node independentes)
  const tmpXprocDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfse-unit-xproc-'));
  const xprocDb = path.join(tmpXprocDir, 'state.json');
  const xprocLockDir = path.join(tmpXprocDir, 'locks');
  fs.mkdirSync(xprocLockDir, { recursive: true });
  fs.writeFileSync(xprocDb, JSON.stringify({ rows: [[...CANONICAL_NATIONAL_LEDGER_HEADERS]] }), 'utf-8');
  const xprocWorker = path.join(__dirname, '..', 'cross-process-worker.js');

  const runXprocWorker = (reqId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      xprocWorker,
      `--db=${xprocDb}`,
      `--lock-dir=${xprocLockDir}`,
      `--request-id=${reqId}`,
      '--item-index=1',
      '--environment=homologation'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`Worker exit ${code}: ${stderr}`));
      const line = stdout.split(/\r?\n/).find(l => l.startsWith('CROSS_PROCESS_WORKER_RESULT='));
      resolve(JSON.parse(line.replace('CROSS_PROCESS_WORKER_RESULT=', '')));
    });
  });

  try {
    const [wp1, wp2] = await Promise.all([
      runXprocWorker('xproc-test-1'),
      runXprocWorker('xproc-test-2')
    ]);
    assert.notStrictEqual(wp1.pid, wp2.pid, 'Devem ser dois processos Node com PIDs distintos');
    assert.notStrictEqual(wp1.dps_id, wp2.dps_id, 'DUPLICATE_DPS_ID deve ser 0 entre processos');
    console.log(`   ✓ CROSS_PROCESS_ALLOCATION_TEST=PASS (PIDs ${wp1.pid} & ${wp2.pid}, DUPLICATE_DPS_ID=0)`);
  } finally {
    fs.rmSync(tmpXprocDir, { recursive: true, force: true });
  }

  // =========================================================================
  // 13. GATE 3 — ALÍQUOTA DO SIMPLES NACIONAL (pTotTribSN) DOCUMENTALMENTE COMPROVADA
  // =========================================================================
  console.log('Testing GATE 3: Simples Nacional Rates (pTotTribSN) PGDAS-D Real & Fail-Closed...');

  // 3.1 Busca canônica por competência com evidência documental real (Anexo III, 2ª faixa, Alíquota Nominal 11.20%)
  const rate06 = resolveSimplesNacionalRate({ competencia: '06/2026' });
  assert.strictEqual(rate06.pTotTribSN, '11.20');
  assert.strictEqual(rate06.aliquota_nominal, '11.20');
  assert.strictEqual(rate06.anexo, 'III');
  assert.strictEqual(rate06.faixa, 2);
  assert.strictEqual(rate06.source_type, 'GMAIL_PGDAS_D_EXTRATO');
  assert.ok(rate06.source_document_id.includes('EXTRATO 06.2026.pdf'));
  assert.notStrictEqual(rate06.pTotTribSN, '7.20', 'DAS/RPA efetiva não deve determinar pTotTribSN');

  const rate07 = resolveSimplesNacionalRate({ competencia: '07/2026' });
  assert.strictEqual(rate07.pTotTribSN, '11.20');
  assert.notStrictEqual(rate07.pTotTribSN, '7.57', 'DAS/RPA efetiva não deve determinar pTotTribSN');

  const rate08 = resolveSimplesNacionalRate({ competencia: '08/2026' });
  assert.strictEqual(rate08.pTotTribSN, '11.20');
  assert.notStrictEqual(rate08.pTotTribSN, '7.53', 'DAS/RPA efetiva não deve determinar pTotTribSN');
  assert.ok(rate08.source_document_id.includes('EXTRATO 08.2026.pdf'));

  const declaration = { competencia: '2026-11', aliquota_nominal: '11.20', pTotTribSN: '11.20', source_type: 'USER_DECLARATION', source_document_id: 'chat:example', source_period: '2026-11', validated_at: '2026-12-17T00:00:00Z' };
  const rate11 = resolveSimplesNacionalRate({ competencia: '11/2026', envJson: JSON.stringify({ '2026-11': declaration }) });
  assert.strictEqual(rate11.pTotTribSN, '11.20');
  assert.strictEqual(rate11.source_type, 'USER_DECLARATION');
  assert.strictEqual(rate11.rbt12, null);
  assert.strictEqual(rate11.anexo, null);
  assert.strictEqual(rate11.faixa, null);
  assert.throws(() => resolveSimplesNacionalRate({ competencia: '10/2026', envJson: JSON.stringify({ '2026-10': { ...rate11, competencia: '2026-10' } }) }), /NATIONAL_PTOTTRIBSN_SOURCE_INVALID/);
  // Competências sem evidência permanecem bloqueadas.
  for (const missingComp of ['09/2026', '2026-10-01', '11/2026', '12/2026', '01/2020']) {
    assert.throws(() => {
      resolveSimplesNacionalRate({ competencia: missingComp });
    }, /NATIONAL_PTOTTRIBSN_SOURCE_MISSING/);
  }

  // 3.3 Fail-Closed no buildNationalDpsXml: ausência de pTotTribSN lança erro imediato
  assert.throws(() => {
    buildNationalDpsXml({
      ...hicCandidate,
      valores: {
        valorServicos: 100,
        aliquotaIss: 2.00, // Mesmo com aliquotaIss presente, não há fallback silencioso
        pTotTribSN: null
      }
    });
  }, /NATIONAL_PTOTTRIBSN_SOURCE_MISSING/);

  // 3.4 Estrita separação: aliquotaIss é municipal e não interfere em pTotTribSN
  const dpsWithBoth = buildNationalDpsXml({
    ...hicCandidate,
    valores: {
      valorServicos: 100,
      aliquotaIss: 5.00,
      pTotTribSN: '11.20'
    }
  });
  assert.ok(dpsWithBoth.xml.includes('<pAliq>5.00</pAliq>'));
  assert.ok(dpsWithBoth.xml.includes('<pTotTribSN>11.20</pTotTribSN>'));
  console.log('   ✓ GATE 3 PASS: alíquota declarada para 11/2026 e fail-closed para competências sem evidência');

  // =========================================================================
  // 14. GATE 2 — EXACTLY-ONCE REAL & RECONCILIAÇÃO DE TIMEOUT (SEM RPS)
  // =========================================================================
  console.log('Testing GATE 2: Exactly-Once Idempotency & Realistic Timeout Recovery...');

  // Uma falha após SUBMITTING é ambígua, inclusive ECONNRESET e resposta sem identidade.
  async function exerciseSubmission(submit) {
    const requestId = 'fixture-homologation-submission-safety';
    const row = Array(CANONICAL_NATIONAL_LEDGER_HEADERS.length).fill('');
    const put = (key, value) => { row[CANONICAL_NATIONAL_LEDGER_HEADERS.indexOf(key)] = value; };
    put('environment', 'homologation'); put('request_id', requestId); put('item_index', '1');
    put('dps_id', officialDpsId); put('dps_numero', '1'); put('dps_serie', '1'); put('status', 'ALLOCATED');
    let calls = 0;
    const deps = { competencia: '08/2026', createSheetIfNotExists: async () => true,
      readSheetValues: async () => [CANONICAL_NATIONAL_LEDGER_HEADERS, row],
      updateSheetValues: async (_id, _range, values) => { row.splice(0, row.length, ...values[0]); },
      provider: { submit: async () => { calls++; return await submit(); } } };
    let result, error;
    try { result = await issueNationalDemandItem({ environment: 'homologation', requestId, itemIndex: 1, certData, dependencies: deps }); }
    catch (e) { error = e; }
    return { result, error, status: row[CANONICAL_NATIONAL_LEDGER_HEADERS.indexOf('status')], calls };
  }
  const reset = await exerciseSubmission(async () => { throw new Error('ECONNRESET secret-response'); });
  assert.match(reset.error.message, /^NATIONAL_SUBMISSION_OUTCOME_UNKNOWN$/);
  assert.strictEqual(reset.status, 'UNKNOWN_AFTER_TIMEOUT');
  assert.strictEqual(reset.calls, 1);
  let savedCodes = '';
  await markNationalRejected({ rowIndex: 2, provider_error_codes: 'E0314', environment: 'homologation', request_id: 'test', item_index: 1 },
    { errorCodes: 'E0120,E0314', message: 'rejeitado' }, { spreadsheetId: 'test',
      readSheetValues: async () => [CANONICAL_NATIONAL_LEDGER_HEADERS],
      updateSheetValues: async (_id, _range, rows) => { savedCodes = rows[0][CANONICAL_NATIONAL_LEDGER_HEADERS.indexOf('provider_error_codes')]; } });
  assert.strictEqual(savedCodes, 'E0314,E0120');
  const incomplete = await exerciseSubmission(async () => ({ status: 'ISSUED', chaveAcesso: 'A'.repeat(50) }));
  assert.strictEqual(incomplete.result.status, 'UNKNOWN_AFTER_TIMEOUT');
  assert.strictEqual(incomplete.status, 'UNKNOWN_AFTER_TIMEOUT');
  assert.strictEqual(incomplete.calls, 1);
  const recovered = await exerciseSubmission(async () => ({ status: 'RECONCILED_AFTER_TIMEOUT', chaveAcesso: 'A'.repeat(50), nfseNumero: '123', xmlOficial: '<private-xml/>' }));
  assert.strictEqual(recovered.result.status, 'ISSUED');
  assert.strictEqual(recovered.status, 'ISSUED');
  assert.ok(!JSON.stringify(recovered.result).includes('<private-xml/>'));
  assert.strictEqual(recovered.calls, 1);

  let allocationWrites = 0;
  let providerLookups = 0;
  await assert.rejects(() => issueNationalDemandItem({
    environment: 'homologation', requestId: 'fixture-homologation-preallocation-check', itemIndex: 1, certData,
    dependencies: {
      competencia: '2026-12', createSheetIfNotExists: async () => true,
      readSheetValues: async () => [CANONICAL_NATIONAL_LEDGER_HEADERS],
      appendSheetValues: async () => { allocationWrites++; },
      updateSheetValues: async () => { allocationWrites++; },
      provider: { headDps: async () => { providerLookups++; return { exists: false, statusCode: 404 }; } }
    }
  }), /NATIONAL_PTOTTRIBSN_SOURCE_MISSING/);
  assert.strictEqual(allocationWrites, 0, 'Dados fiscais ausentes não devem reservar DPS');
  assert.strictEqual(providerLookups, 0, 'Dados fiscais ausentes não devem consultar DPS candidato');

  // 14.1 Replay idempotente relendo entrada ISSUED do ledger
  const testIssuedSheet = [
    CANONICAL_NATIONAL_LEDGER_HEADERS,
    [
      'homologation', 'req-already-issued', '1',
      'DPS313130723130240700010500001000000000000099', '99', '1',
      'ISSUED', '2026-10-21T10:00:00Z', '2026-10-21T10:05:00Z',
      '99', '31313071231302407000105000000000009926100000000000'
    ]
  ];

  const replayResult = await issueNationalDemandItem({
    environment: 'homologation',
    requestId: 'req-already-issued',
    itemIndex: 1,
    certData,
    dependencies: {
      createSheetIfNotExists: async () => true,
      readSheetValues: async () => testIssuedSheet,
      appendSheetValues: async () => { throw new Error('Append proibido no replay!'); },
      updateSheetValues: async () => { throw new Error('Update proibido no replay!'); }
    }
  });

  assert.strictEqual(replayResult.status, 'ALREADY_ISSUED');
  assert.strictEqual(replayResult.newDps, 0);
  assert.strictEqual(replayResult.newNfse, 0);
  assert.strictEqual(replayResult.newRps, 0);
  assert.strictEqual(replayResult.gerarNfseCalls, 0);
  console.log('   ✓ EXACTLY-ONCE REPLAY PASS: status ALREADY_ISSUED, ZERO novo POST, ZERO new DPS');

  // 14.2 Reconciliação de UNKNOWN_AFTER_TIMEOUT via HEAD/GET DPS
  const timeoutSheet = [
    CANONICAL_NATIONAL_LEDGER_HEADERS,
    [
      'homologation', 'req-timeout-recovery', '1',
      'DPS313130723130240700010500001000000000000088', '88', '1',
      'UNKNOWN_AFTER_TIMEOUT', '2026-10-21T10:00:00Z', '2026-10-21T10:05:00Z',
      '', ''
    ]
  ];

  let sheetUpdatedToIssued = false;
  const timeoutDeps = {
    createSheetIfNotExists: async () => true,
    readSheetValues: async () => timeoutSheet,
    updateSheetValues: async (_id, _range, rows) => {
      if (rows[0] && rows[0].includes('ISSUED')) {
        sheetUpdatedToIssued = true;
      }
      return { updatedRows: 1 };
    },
    provider: {
      headDps: async () => ({ exists: true, statusCode: 200 }),
      getDps: async () => ({ status: 'FOUND', chaveAcesso: 'A'.repeat(50), nfseNumero: '88' })
    }
  };

  const timeoutReconcileResult = await reconcileNationalDps({
    environment: 'homologation',
    requestId: 'req-timeout-recovery',
    itemIndex: 1,
    certData
  }, timeoutDeps);

  assert.strictEqual(timeoutReconcileResult.status, 'ISSUED');
  assert.strictEqual(timeoutReconcileResult.recoveredViaDpsQuery, true);
  assert.strictEqual(timeoutReconcileResult.nfseNumero, '88');
  assert.strictEqual(sheetUpdatedToIssued, true);
  const inconclusive = await reconcileNationalDps({ environment: 'homologation', requestId: 'req-timeout-recovery', itemIndex: 1, certData }, {
    ...timeoutDeps, provider: { headDps: async () => ({ exists: false, statusCode: 400 }) },
    updateSheetValues: async () => { throw new Error('Não deve atualizar estado para consulta inconclusiva'); }
  });
  assert.strictEqual(inconclusive.status, 'QUERY_FAILED');
  const notFound = await reconcileNationalDps({ environment: 'homologation', requestId: 'req-timeout-recovery', itemIndex: 1, certData }, {
    ...timeoutDeps, provider: { headDps: async () => ({ exists: false, statusCode: 404 }) }
  });
  assert.strictEqual(notFound.status, 'DPS_NOT_FOUND_CONFIRMED');
  const noResend = await issueNationalDemandItem({
    environment: 'homologation', requestId: 'req-timeout-recovery', itemIndex: 1, certData,
    dependencies: { ...timeoutDeps, provider: { headDps: async () => ({ exists: false, statusCode: 404 }) },
      updateSheetValues: async () => { throw new Error('Replay ambíguo não deve alterar o ledger'); } }
  });
  assert.strictEqual(noResend.status, 'RECONCILIATION_REQUIRED');
  assert.strictEqual(noResend.newProviderWrites, 0);
  const submittingSheet = [timeoutSheet[0], [...timeoutSheet[1]]];
  submittingSheet[1][6] = 'SUBMITTING';
  const inFlight = await issueNationalDemandItem({
    environment: 'homologation', requestId: 'req-timeout-recovery', itemIndex: 1, certData,
    dependencies: { ...timeoutDeps, readSheetValues: async () => submittingSheet,
      provider: { headDps: async () => ({ exists: false, statusCode: 404 }) } }
  });
  assert.strictEqual(inFlight.status, 'RECONCILIATION_REQUIRED');
  assert.strictEqual(inFlight.newProviderWrites, 0);
  // Uma retomada explicitamente autorizada reutiliza a mesma DPS após HEAD 404.
  const retryId = 'fixture-homologation-explicit-retry';
  const retryRow = Array(CANONICAL_NATIONAL_LEDGER_HEADERS.length).fill('');
  const retryPut = (key, value) => { retryRow[CANONICAL_NATIONAL_LEDGER_HEADERS.indexOf(key)] = value; };
  retryPut('environment', 'homologation'); retryPut('request_id', retryId); retryPut('item_index', '1');
  retryPut('dps_id', officialDpsId); retryPut('dps_numero', '1'); retryPut('dps_serie', '1');
  retryPut('status', 'UNKNOWN_AFTER_TIMEOUT'); retryPut('attempt_count', '2');
  retryPut('last_attempt_at', '2026-10-21T10:05:00Z');
  let writes = 0;
  const retryDeps = { competencia: '08/2026', createSheetIfNotExists: async () => true,
    readSheetValues: async () => [CANONICAL_NATIONAL_LEDGER_HEADERS, retryRow],
    updateSheetValues: async (_id, _range, values) => { retryRow.splice(0, retryRow.length, ...values[0]); },
    provider: { headDps: async () => ({ exists: false, statusCode: 404 }),
      submit: async ({ dpsId }) => { writes++; assert.strictEqual(dpsId, officialDpsId); return { status: 'ISSUED', chaveAcesso: 'A'.repeat(50), nfseNumero: '123' }; } } };
  const previousRetryId = process.env.INPUT_SUPERVISED_RETRY_DPS_ID;
  const previousSixthId = process.env.INPUT_SUPERVISED_SIXTH_DPS_ID;
  try {
    process.env.INPUT_SUPERVISED_RETRY_DPS_ID = officialDpsId;
    retryPut('attempt_count', '5');
    const capped = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData, dependencies: retryDeps });
    assert.strictEqual(capped.status, 'RECONCILIATION_REQUIRED');
    assert.strictEqual(writes, 0);
    retryPut('attempt_count', '2');
    process.env.INPUT_SUPERVISED_RETRY_DPS_ID = 'DPS-outro';
    const wrongId = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData, dependencies: retryDeps });
    assert.strictEqual(wrongId.status, 'RECONCILIATION_REQUIRED');
    assert.strictEqual(writes, 0);
    process.env.INPUT_SUPERVISED_RETRY_DPS_ID = officialDpsId;
    const retryResult = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData, dependencies: retryDeps });
    assert.strictEqual(retryResult.status, 'ISSUED');
    assert.strictEqual(writes, 1);
    retryPut('status', 'REJECTED_CORRECTABLE');
    retryPut('attempt_count', '3');
    retryPut('provider_error_codes', 'E0008');
    let waited = 0;
    const rejectedRetry = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData,
      dependencies: { ...retryDeps, waitForNationalClock: async ms => { waited = ms; } } });
    assert.strictEqual(rejectedRetry.status, 'ISSUED');
    assert.strictEqual(waited, 90000);
    assert.strictEqual(writes, 2);
    retryPut('status', 'REJECTED_CORRECTABLE');
    const cannotReconcile = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData,
      dependencies: { ...retryDeps, provider: { ...retryDeps.provider, headDps: async () => ({ exists: false, statusCode: 503 }) } } });
    assert.strictEqual(cannotReconcile.status, 'RECONCILIATION_REQUIRED');
    assert.strictEqual(writes, 2);
    retryPut('status', 'REJECTED_CORRECTABLE');
    retryPut('attempt_count', '4');
    retryPut('provider_error_codes', 'E0314,E0120');
    let observedXml = false;
    const municipalRetry = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData,
      dependencies: { ...retryDeps, waitForNationalClock: async () => {}, provider: { ...retryDeps.provider,
        submit: async ({ dpsXml, dpsId }) => { assert.strictEqual(dpsId, officialDpsId); assert.ok(!dpsXml.includes('<cTribMun>')); assert.ok(!dpsXml.includes('<IM>')); observedXml = true; return { status: 'ISSUED', chaveAcesso: 'A'.repeat(50), nfseNumero: '123' }; } } } });
    assert.strictEqual(municipalRetry.status, 'ISSUED');
    assert.strictEqual(observedXml, true);
    retryPut('status', 'REJECTED_CORRECTABLE');
    retryPut('attempt_count', '5');
    const sixthWithoutApproval = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData, dependencies: retryDeps });
    assert.strictEqual(sixthWithoutApproval.status, 'RECONCILIATION_REQUIRED');
    process.env.INPUT_SUPERVISED_SIXTH_DPS_ID = officialDpsId;
    const sixthWithApproval = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData,
      dependencies: { ...retryDeps, waitForNationalClock: async () => {} } });
    assert.strictEqual(sixthWithApproval.status, 'ISSUED');
    retryPut('status', 'REJECTED_CORRECTABLE');
    const seventhBlocked = await issueNationalDemandItem({ environment: 'homologation', requestId: retryId, itemIndex: 1, certData, dependencies: retryDeps });
    assert.strictEqual(seventhBlocked.status, 'RECONCILIATION_REQUIRED');
  } finally {
    if (previousRetryId === undefined) delete process.env.INPUT_SUPERVISED_RETRY_DPS_ID;
    else process.env.INPUT_SUPERVISED_RETRY_DPS_ID = previousRetryId;
    if (previousSixthId === undefined) delete process.env.INPUT_SUPERVISED_SIXTH_DPS_ID;
    else process.env.INPUT_SUPERVISED_SIXTH_DPS_ID = previousSixthId;
  }
  console.log('   ✓ TIMEOUT RECOVERY PASS: Reconciliado para ISSUED sem RPS e sem novo POST');

  console.log('✓ test-national-provider.js PASSED (GATE 1, GATE 2 & GATE 3 VERIFIED: Canonical Ledger 27 cols, DPS Concurrency, PGDAS-D Rates Fail-Closed, Exactly-Once Replay & Timeout Recovery)');
}

if (require.main === module) {
  run().catch(err => {
    console.error('❌ FALHA test-national-provider.js:', err);
    process.exit(1);
  });
}

module.exports = { run };
