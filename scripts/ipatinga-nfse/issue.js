'use strict';

const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const { CONFIG, sanitize } = require('./config');
const { readSheetValues, appendSheetValues, updateSheetValues, batchUpdateSheetValues } = require('./google');
const {
  ensureLedgerSheet,
  loadLedger,
  findLedgerEntry,
  allocateRpsAtomically,
  markSubmitting,
  markSubmittedAsyncProcessing,
  markIssued,
  markRejectedCorrectable,
  markUnknownAfterTimeout,
  markProviderInfraUnavailable,
  markFailedSafe,
  RPS_STATUS,
  RECONCILIATION_STATUS,
  MAX_ATTEMPTS
} = require('./ledger');
const { prepareDemand, demandRows, tomadorRows, patternRows, buildControlledCandidate } = require('./prepare');
const { validateXmlAgainstOfficialXsd } = require('./xsd-validator');
const { signXmlNode, verifyXmlSignature } = require('./xmldsig');
const { callSoapOperation } = require('./soap');
const { buildCabecalho, parseConsultarNfseResposta } = require('./abrasf');
const { getXmlNode, getXmlValue, findXmlNode, findXmlValue, ensureArray, parseXml } = require('./xml');
const { routeProvider } = require('./provider-router');
const {
  createNationalIssuerProvider,
  buildNationalDpsXml,
  buildNationalDpsPayloadFromCandidate
} = require('./national-emissor-provider');
const {
  NATIONAL_DPS_STATUS,
  ensureNationalLedgerSheet,
  loadNationalLedger,
  findNationalLedgerEntry,
  allocateDpsAtomically,
  markNationalSubmitting,
  markNationalIssued,
  markNationalRejected,
  markNationalTimeout,
  buildOfficialDpsId
} = require('./national-ledger');
const { validateNationalDpsAgainstOfficialXsd } = require('./xsd-validator');
const { LegacyAbrasfProvider } = require('./legacy-abrasf-provider');

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isProviderInfraError(err) {
  if (!err) return false;
  const msg = String(err.message || err || '').toUpperCase();
  // Reconhece erros específicos de rede, DNS, TLS, WSDL ou falhas HTTP de servidor do provedor
  return msg.includes('WSDL') ||
         msg.includes('PARSING WSDL') ||
         msg.includes('FAILED TO LOAD EXTERNAL ENTITY') ||
         msg.includes('SOAP-ERROR') ||
         msg.includes('SOAP_HTTP_ERROR_500') ||
         msg.includes('SOAP_HTTP_ERROR_502') ||
         msg.includes('SOAP_HTTP_ERROR_503') ||
         msg.includes('SOAP_HTTP_ERROR_504') ||
         msg.includes('ENOTFOUND') ||
         msg.includes('ECONNREFUSED') ||
         msg.includes('CERT_HAS_EXPIRED') ||
         msg.includes('DEPTH_ZERO_SELF_SIGNED_CERT') ||
         msg.includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
}

function findRecordedOfficialDocument({ documentsRaw, notesRaw, requestId, itemIndex }) {
  if (!Array.isArray(documentsRaw) || documentsRaw.length < 2) return { status: 'NONE' };
  const documentHeaders = (documentsRaw[0] || []).map(value => String(value || '').trim().toLowerCase());
  const docCol = name => documentHeaders.indexOf(name);
  const requiredDocumentCols = ['request_id', 'item_index', 'nfse_numero', 'tipo', 'source', 'status'];
  if (requiredDocumentCols.some(name => docCol(name) < 0)) return { status: 'NONE' };
  const candidates = documentsRaw.slice(1).filter(row =>
    String(row[docCol('request_id')] || '').trim() === String(requestId) &&
    String(row[docCol('item_index')] || '').trim() === String(itemIndex) &&
    String(row[docCol('tipo')] || '').trim() === 'OFFICIAL_DANFSE_PDF' &&
    String(row[docCol('source')] || '').trim() === 'GMAIL_SENT_ATTACHMENT' &&
    String(row[docCol('status')] || '').trim() === 'READY'
  );
  if (candidates.length === 0) return { status: 'NONE' };
  if (candidates.length !== 1) return { status: 'AMBIGUOUS' };

  const nfseNumero = String(candidates[0][docCol('nfse_numero')] || '').trim();
  if (!nfseNumero || !Array.isArray(notesRaw) || notesRaw.length < 2) return { status: 'INCOMPLETE' };
  const noteHeaders = (notesRaw[0] || []).map(value => String(value || '').trim().toLowerCase());
  const numberCol = noteHeaders.findIndex(value => value.includes('nfs-e') || value.includes('numero nfse') || value.includes('número nfse'));
  const statusCol = noteHeaders.indexOf('status');
  const sourceCol = noteHeaders.findIndex(value => value.includes('situação api') || value.includes('situacao api'));
  if (numberCol < 0 || statusCol < 0) return { status: 'INCOMPLETE' };
  const matchingNotes = notesRaw.slice(1).filter(row => String(row[numberCol] || '').trim() === nfseNumero);
  if (matchingNotes.length !== 1) return { status: matchingNotes.length > 1 ? 'AMBIGUOUS' : 'INCOMPLETE' };
  const noteStatus = String(matchingNotes[0][statusCol] || '').trim().toUpperCase();
  const apiStatus = sourceCol >= 0 ? String(matchingNotes[0][sourceCol] || '').trim().toUpperCase() : '';
  if (noteStatus !== 'NORMAL' || (apiStatus && !apiStatus.includes('GERADA') && !apiStatus.includes('NORMAL'))) return { status: 'INCOMPLETE' };
  return { status: 'MATCHED', nfseNumero };
}

function probeUrl(url, timeoutMs = 10000) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const client = parsed.protocol === 'https:' ? https : http;
      const req = client.get(url, { timeout: timeoutMs, rejectUnauthorized: true }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          resolve({
            url,
            accessible: res.statusCode >= 200 && res.statusCode < 400,
            statusCode: res.statusCode,
            bodySample: data.slice(0, 200)
          });
        });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ url, accessible: false, error: 'TIMEOUT' });
      });
      req.on('error', (err) => {
        resolve({ url, accessible: false, error: err.message });
      });
    } catch (e) {
      resolve({ url, accessible: false, error: e.message });
    }
  });
}

/**
 * Operação leve de probe de saúde real dos Web Services municipal
 */
async function probeProviderHealth({ certData = null } = {}, dependencies = {}) {
  const prodWsdlUrl = CONFIG.ENDPOINTS.production.wsdl;
  const homWsdlUrl = CONFIG.ENDPOINTS.homologation.wsdl;

  const [prodWsdl, homWsdl] = await Promise.all([
    probeUrl(prodWsdlUrl),
    probeUrl(homWsdlUrl)
  ]);

  let prodSoapRead = { accessible: false, status: 'NOT_CHECKED' };
  if (certData && certData.isValid && prodWsdl.accessible) {
    try {
      const soapCall = dependencies.callSoapOperation || callSoapOperation;
      const testXml = buildConsultarNfsePorRpsEnvio({ rpsNumero: '1', rpsSerie: 'A', rpsTipo: '1' });
      const res = await soapCall({
        environment: 'production',
        operation: 'ConsultarNfsePorRps',
        cabecMsg: buildCabecalho(),
        dadosMsg: testXml,
        certData
      });
      prodSoapRead = { accessible: true, statusCode: res.statusCode };
    } catch (err) {
      prodSoapRead = { accessible: false, error: err.message };
    }
  }

  const productionWsdlStatus = prodWsdl.accessible ? 'UP' : 'DOWN';
  const homologationWsdlStatus = homWsdl.accessible ? 'UP' : 'DOWN';
  const productionSoapReadStatus = prodSoapRead.accessible ? 'UP' : (prodWsdl.accessible ? 'DOWN' : 'DOWN');

  return {
    operation: 'provider_health',
    status: (productionWsdlStatus === 'UP' || homologationWsdlStatus === 'UP') ? 'SUCCESS' : 'FAILED',
    PRODUCTION_WSDL: productionWsdlStatus,
    HOMOLOGATION_WSDL: homologationWsdlStatus,
    PRODUCTION_SOAP_READ: productionSoapReadStatus,
    details: {
      productionWsdl: prodWsdl,
      homologationWsdl: homWsdl,
      productionSoapRead: prodSoapRead
    },
    timestamp: new Date().toISOString()
  };
}

function buildConsultarNfsePorRpsEnvio({ rpsNumero, rpsSerie = 'A', rpsTipo = '1', cnpj = null, im = null }) {
  const cnpjClean = cnpj || CONFIG.PRESTADOR.CNPJ_DIGITS;
  const imClean = im || CONFIG.PRESTADOR.INSCRICAO_MUNICIPAL;

  return `<ConsultarNfseRpsEnvio xmlns="${CONFIG.ABRASF.SCHEMA_NAMESPACE}">` +
    `<IdentificacaoRps>` +
      `<Numero>${escapeXml(rpsNumero)}</Numero>` +
      `<Serie>${escapeXml(rpsSerie)}</Serie>` +
      `<Tipo>${escapeXml(rpsTipo)}</Tipo>` +
    `</IdentificacaoRps>` +
    `<Prestador>` +
      `<CpfCnpj><Cnpj>${escapeXml(cnpjClean)}</Cnpj></CpfCnpj>` +
      `<InscricaoMunicipal>${escapeXml(imClean)}</InscricaoMunicipal>` +
    `</Prestador>` +
  `</ConsultarNfseRpsEnvio>`;
}

function parseGerarNfseResposta(xmlString) {
  if (!xmlString) return { hasNfse: false, numero: null, codigoVerificacao: null, dataEmissao: null, mensagens: [], isAsyncAccepted: false };
  
  const parsed = parseXml(xmlString);
  const root = getXmlNode(parsed, ['GerarNfseResposta', 'tc:GerarNfseResposta']) || parsed;

  const listaNfse = getXmlNode(root, ['ListaNfse', 'tc:ListaNfse']);
  const compNfse = (listaNfse ? getXmlNode(listaNfse, ['CompNfse', 'tc:CompNfse']) : null) ||
                   getXmlNode(root, ['CompNfse', 'tc:CompNfse']) ||
                   root;
  const nfseNode = getXmlNode(compNfse, ['Nfse', 'tc:Nfse']) || compNfse;
  const infNfse = getXmlNode(nfseNode, ['InfNfse', 'tc:InfNfse']) ||
                  getXmlNode(compNfse, ['InfNfse', 'tc:InfNfse']) ||
                  nfseNode;

  // Extração estrita sem busca recursiva para não colidir com o RPS
  const numero = getXmlValue(infNfse, ['Numero', 'tc:Numero', 'NumeroNfse', 'tc:NumeroNfse']);
  const codigoVerificacao = getXmlValue(infNfse, ['CodigoVerificacao', 'tc:CodigoVerificacao']);
  const dataEmissao = getXmlValue(infNfse, ['DataEmissao', 'tc:DataEmissao']);

  const mensagens = [];

  // 1. ListaMensagemRetorno
  const listaMensagem = findXmlNode(root, 'ListaMensagemRetorno') || findXmlNode(root, 'ListaMensagensRetorno');
  if (listaMensagem) {
    const msgs = ensureArray(listaMensagem.MensagemRetorno || listaMensagem['tc:MensagemRetorno']);
    for (const m of msgs.filter(Boolean)) {
      mensagens.push({
        codigo: findXmlValue(m, 'Codigo') || findXmlValue(m, 'code'),
        mensagem: findXmlValue(m, 'Mensagem') || findXmlValue(m, 'message'),
        correcao: findXmlValue(m, 'Correcao') || findXmlValue(m, 'correction')
      });
    }
  }

  // 2. Mensagem direta ou ADN
  let isAsyncAccepted = false;
  const msgDireta = findXmlNode(root, 'Mensagem') || findXmlNode(root, 'Confirmacao');
  if (msgDireta) {
    const cod = findXmlValue(msgDireta, 'Codigo') || findXmlValue(msgDireta, 'Status') || '';
    const msg = findXmlValue(msgDireta, 'Mensagem') || (typeof msgDireta === 'string' ? msgDireta : '');
    if (cod || msg) {
      mensagens.push({ codigo: cod, mensagem: msg, correcao: '' });
      if (String(msg).toLowerCase().includes('solicita') && String(msg).toLowerCase().includes('recebida')) {
        isAsyncAccepted = true;
      }
    }
  }

  // 3. Busca recursiva genérica de MensagemRetorno se não achou nada
  if (mensagens.length === 0) {
    const mr = findXmlNode(root, 'MensagemRetorno');
    if (mr) {
      mensagens.push({
        codigo: findXmlValue(mr, 'Codigo'),
        mensagem: findXmlValue(mr, 'Mensagem'),
        correcao: findXmlValue(mr, 'Correcao')
      });
    }
  }

  return {
    hasNfse: Boolean(numero && codigoVerificacao),
    numero: numero ? String(numero).trim() : null,
    codigoVerificacao: codigoVerificacao ? String(codigoVerificacao).trim() : null,
    dataEmissao: dataEmissao ? String(dataEmissao).trim() : null,
    mensagens,
    isAsyncAccepted
  };
}

async function reconcileRps({ environment = 'production', requestId = null, itemIndex = 1, rpsNumero = null, rpsSerie = 'A', rpsTipo = '1', certData = null }, dependencies = {}) {
  if (!certData || !certData.loaded || !certData.isValid) {
    throw new Error('CERT_INVALID: Reconciliação requer certificado A1 válido.');
  }

  await ensureLedgerSheet(dependencies);
  const ledgerEntries = await loadLedger(dependencies);

  let ledgerEntry = null;
  if (requestId) {
    ledgerEntry = findLedgerEntry(ledgerEntries, { environment, requestId, itemIndex });
  } else if (rpsNumero) {
    ledgerEntry = ledgerEntries.find(e =>
      e.environment?.toLowerCase() === String(environment).toLowerCase() &&
      String(e.rps_numero) === String(rpsNumero)
    ) || null;
  }

  const targetRpsNum = ledgerEntry ? ledgerEntry.rps_numero : rpsNumero;
  const targetRpsSer = ledgerEntry ? ledgerEntry.rps_serie : rpsSerie;
  const targetRpsTip = ledgerEntry ? ledgerEntry.rps_tipo : rpsTipo;

  if (!targetRpsNum) {
    throw new Error('RECONCILE_TARGET_NOT_FOUND: Nenhum RPS especificado ou localizado no Ledger.');
  }

  const consultarRpsXml = buildConsultarNfsePorRpsEnvio({
    rpsNumero: targetRpsNum,
    rpsSerie: targetRpsSer,
    rpsTipo: targetRpsTip
  });

  const soapCall = dependencies.callSoapOperation || callSoapOperation;
  let queryRes = null;

  try {
    queryRes = await soapCall({
      environment,
      operation: 'ConsultarNfsePorRps',
      cabecMsg: buildCabecalho(),
      dadosMsg: consultarRpsXml,
      certData
    });
  } catch (err) {
    return {
      status: RECONCILIATION_STATUS.QUERY_FAILED,
      environment,
      requestId: ledgerEntry?.request_id || requestId,
      itemIndex: ledgerEntry?.item_index || itemIndex,
      rpsNumero: targetRpsNum,
      error: err.message
    };
  }

  let parsedQuery = null;
  try {
    parsedQuery = parseConsultarNfseResposta(queryRes.outputXml);
  } catch (err) {
    return {
      status: RECONCILIATION_STATUS.AMBIGUOUS,
      environment,
      requestId: ledgerEntry?.request_id || requestId,
      itemIndex: ledgerEntry?.item_index || itemIndex,
      rpsNumero: targetRpsNum,
      error: `PARSING_ERROR: ${err.message}`
    };
  }

  // 1. NFS-e Encontrada
  if (parsedQuery.notas && parsedQuery.notas.length > 0) {
    const nota = parsedQuery.notas[0];
    if (ledgerEntry) {
      ledgerEntry = await markIssued(ledgerEntry, {
        nfseNumero: nota.numero,
        nfseChave: nota.codigoVerificacao,
        dataEmissao: nota.dataEmissao
      }, dependencies);
    }
    return {
      status: RECONCILIATION_STATUS.ISSUED,
      environment,
      requestId: ledgerEntry?.request_id || requestId,
      itemIndex: ledgerEntry?.item_index || itemIndex,
      rpsNumero: targetRpsNum,
      rpsSerie: targetRpsSer,
      rpsTipo: targetRpsTip,
      nfseNumero: nota.numero,
      nfseChave: nota.codigoVerificacao,
      dataEmissao: nota.dataEmissao,
      tomador: nota.tomador,
      valorServicos: nota.valorServicos
    };
  }

  // 2. Mensagens do Provedor
  const msgs = parsedQuery.mensagens || [];
  const msgCodes = msgs.map(m => String(m.codigo || '').toUpperCase());
  const msgTexts = msgs.map(m => String(m.mensagem || ''));

  // Códigos de "RPS não encontrado / não cadastrado"
  const isNotFound = msgCodes.some(c => ['E4', 'E10', 'E159', 'E212', 'E182', 'E04'].includes(c)) ||
                     msgTexts.some(t => /nao encontrado|nao localizado|inexistente|sem dados/i.test(t));

  if (isNotFound) {
    return {
      status: RECONCILIATION_STATUS.RPS_NOT_FOUND_CONFIRMED,
      environment,
      requestId: ledgerEntry?.request_id || requestId,
      itemIndex: ledgerEntry?.item_index || itemIndex,
      rpsNumero: targetRpsNum,
      providerErrorCodes: msgCodes.join(', '),
      providerMessage: msgTexts.join('; ') || 'RPS nao encontrado no provedor fiscal'
    };
  }

  // Mensagens de "Lote/RPS em processamento"
  const isProcessing = msgTexts.some(t => /processamento|aguarde|adn|sefaz/i.test(t));
  if (isProcessing) {
    if (ledgerEntry && ledgerEntry.status !== RPS_STATUS.SUBMITTED_ASYNC_PROCESSING) {
      ledgerEntry = await markSubmittedAsyncProcessing(ledgerEntry, { providerMessage: msgTexts.join('; ') }, dependencies);
    }
    return {
      status: RECONCILIATION_STATUS.PROCESSING,
      environment,
      requestId: ledgerEntry?.request_id || requestId,
      itemIndex: ledgerEntry?.item_index || itemIndex,
      rpsNumero: targetRpsNum,
      providerMessage: msgTexts.join('; ')
    };
  }

  return {
    status: RECONCILIATION_STATUS.AMBIGUOUS,
    environment,
    requestId: ledgerEntry?.request_id || requestId,
    itemIndex: ledgerEntry?.item_index || itemIndex,
    rpsNumero: targetRpsNum,
    providerErrorCodes: msgCodes.join(', '),
    providerMessage: msgTexts.join('; ')
  };
}

/**
 * Emite NFS-e em ambiente especificado (production ou homologation)
 */

/**
 * Reconciliação direta de DPS no Emissor Nacional (sem uso de RPS legado)
 */
async function reconcileNationalDps({ environment = 'homologation', requestId = null, itemIndex = 1, dpsId = null, certData = null }, dependencies = {}) {
  await ensureNationalLedgerSheet(dependencies);
  const nationalEntries = await loadNationalLedger(dependencies);

  let nationalEntry = null;
  if (requestId) {
    nationalEntry = findNationalLedgerEntry(nationalEntries, { environment, requestId, itemIndex });
  } else if (dpsId) {
    nationalEntry = nationalEntries.find(e =>
      e.environment?.toLowerCase() === String(environment).toLowerCase() &&
      e.dps_id === dpsId
    ) || null;
  }

  const targetDpsId = nationalEntry ? nationalEntry.dps_id : dpsId;
  if (!targetDpsId) {
    throw new Error('RECONCILE_NATIONAL_TARGET_NOT_FOUND: Nenhuma DPS especificada ou localizada no Ledger Nacional.');
  }

  const nationalProvider = dependencies.provider || createNationalIssuerProvider({
    environment,
    transport: dependencies.transport || dependencies.executeHttpRequest
  });

  let headRes;
  try {
    headRes = await nationalProvider.headDps({ dpsId: targetDpsId, certData });
  } catch (errHead) {
    return {
      status: 'QUERY_FAILED',
      environment,
      requestId: nationalEntry?.request_id || requestId,
      itemIndex: nationalEntry?.item_index || itemIndex,
      dpsId: targetDpsId,
      error: errHead.message
    };
  }

  if (headRes && headRes.exists) {
    let getDpsRes = null;
    try {
      getDpsRes = await nationalProvider.getDps({ dpsId: targetDpsId, certData });
    } catch (errGet) {
      // Ignora erro eventual no GET se HEAD já confirmou existência
    }

    const nfseChave = getDpsRes?.chaveAcesso || headRes?.chaveAcesso || nationalEntry?.nfse_chave || '';
    let nfseNumero = getDpsRes?.nfseNumero || nationalEntry?.nfse_numero || '';
    if (!/^[A-Z0-9]{50}$/.test(nfseChave)) {
      return { status: 'QUERY_FAILED', environment, requestId, itemIndex, dpsId: targetDpsId, error: 'NATIONAL_DPS_KEY_UNAVAILABLE' };
    }
    if (!nfseNumero) {
      try {
        const nfse = await nationalProvider.getNfse({ accessKey: nfseChave, certData });
        const match = nfse.status === 'FOUND' && String(nfse.xml || '').match(/<nNFSe>(\d+)<\/nNFSe>/i);
        nfseNumero = match ? match[1] : '';
      } catch (_) { /* status inconclusivo não autoriza reenvio */ }
    }
    if (!nfseNumero) {
      return { status: 'QUERY_FAILED', environment, requestId, itemIndex, dpsId: targetDpsId, error: 'NATIONAL_NFSE_NUMBER_UNAVAILABLE' };
    }

    if (nationalEntry) {
      nationalEntry = await markNationalIssued(nationalEntry, {
        nfseNumero,
        nfseChave,
        protocolo: nationalEntry.protocolo || ''
      }, dependencies);
    }

    return {
      status: 'ISSUED',
      environment,
      requestId: nationalEntry?.request_id || requestId,
      itemIndex: nationalEntry?.item_index || itemIndex,
      dpsId: targetDpsId,
      dpsNumero: nationalEntry?.dps_numero,
      dpsSerie: nationalEntry?.dps_serie,
      nfseNumero,
      nfseChave,
      newRps: 0,
      newDps: 0,
      newNfse: 1,
      recoveredViaDpsQuery: true
    };
  }

  if (!headRes || headRes.statusCode !== 404) {
    return { status: 'QUERY_FAILED', environment, requestId, itemIndex, dpsId: targetDpsId, error: `NATIONAL_DPS_HEAD_HTTP_${headRes?.statusCode || 'UNKNOWN'}` };
  }
  return {
    status: 'DPS_NOT_FOUND_CONFIRMED',
    environment,
    requestId: nationalEntry?.request_id || requestId,
    itemIndex: nationalEntry?.item_index || itemIndex,
    dpsId: targetDpsId
  };
}

/**
 * Emissão de Nota Fiscal no Emissor Nacional (DPS) com isolamento total do RPS legado (NEW_RPS=0)
 */
function assertDemandStillDispatchable(rows, requestId) {
  const matches = demandRows(rows).filter(d => d.requestId === requestId);
  if (matches.length !== 1) throw new Error('DEMAND_SUBMISSION_IDENTITY_AMBIGUOUS');
  const demand = matches[0];
  if (!['PENDENTE', 'DISPATCHED', 'PARTIAL_DISPATCH'].includes(String(demand.status || '').trim().toUpperCase()) || demand.nfseResultantes) {
    throw new Error('DEMAND_SUBMISSION_BLOCKED_BY_STATUS');
  }
}

async function issueNationalDemandItem({ environment, requestId, itemIndex = 1, certData, dryRun = false, dependencies = {}, route }) {
  if (environment === 'production' && !dryRun && process.env.NATIONAL_PRODUCTION_WRITE_ENABLED !== 'true') {
    throw new Error('NATIONAL_PRODUCTION_WRITE_DISABLED: Emissão em produção nacional requer autorização explícita via NATIONAL_PRODUCTION_WRITE_ENABLED=true.');
  }

  if (!certData || !certData.loaded || !certData.isValid) {
    throw new Error('CERT_INVALID: Emissão requer certificado A1 válido.');
  }

  const spreadsheetId = dependencies.spreadsheetId || CONFIG.SHEETS.SPREADSHEET_ID;
  const read = dependencies.readSheetValues || readSheetValues;

  if (!dryRun) {
    await ensureNationalLedgerSheet(dependencies);
  }

  // 1. Consulta Ledger Nacional (DPS) antes de qualquer ação
  let nationalEntries = await loadNationalLedger(dependencies);
  let nationalEntry = findNationalLedgerEntry(nationalEntries, {
    environment,
    requestId,
    itemIndex
  });

  if (nationalEntry) {
    if (nationalEntry.status === NATIONAL_DPS_STATUS.ISSUED) {
      return {
        status: 'ALREADY_ISSUED',
        environment,
        requestId,
        itemIndex,
        provider: 'NATIONAL_ISSUER',
        dpsId: nationalEntry.dps_id,
        dpsNumero: nationalEntry.dps_numero,
        dpsSerie: nationalEntry.dps_serie,
        nfseNumero: nationalEntry.nfse_numero,
        nfseChave: nationalEntry.nfse_chave,
        newRps: 0,
        newDps: 0,
        newNfse: 0,
        gerarNfseCalls: 0,
        message: 'Nota já emitida anteriormente para este request_id e item_index no Emissor Nacional (idempotente).'
      };
    }

    if (nationalEntry.status === NATIONAL_DPS_STATUS.FAILED_SAFE) {
      return {
        status: 'REVISAO_MANUAL',
        environment,
        requestId,
        itemIndex,
        provider: 'NATIONAL_ISSUER',
        dpsId: nationalEntry.dps_id,
        error: nationalEntry.error,
        newRps: 0,
        newDps: 0,
        newNfse: 0,
        gerarNfseCalls: 0,
        message: 'Registro em FAILED_SAFE requer intervenção/revisão manual; reemissão automática proibida.'
      };
    }

    if (nationalEntry.status === NATIONAL_DPS_STATUS.REJECTED_CORRECTABLE) {
      const approvedSixth = !dryRun && Number(nationalEntry.attempt_count) === MAX_ATTEMPTS &&
        process.env.INPUT_SUPERVISED_SIXTH_DPS_ID === nationalEntry.dps_id &&
        String(nationalEntry.provider_error_codes || '').split(',').includes('E0120');
      if (Number(nationalEntry.attempt_count) >= MAX_ATTEMPTS && !approvedSixth) {
        return { status: 'RECONCILIATION_REQUIRED', environment, requestId, itemIndex,
          dpsId: nationalEntry.dps_id, message: 'Limite de tentativas atingido.', newProviderWrites: 0 };
      }
      const rejectedCheck = await reconcileNationalDps({ environment, requestId, itemIndex, certData }, dependencies);
      if (rejectedCheck.status === 'ISSUED') return { ...rejectedCheck, newProviderWrites: 0 };
      if (rejectedCheck.status !== 'DPS_NOT_FOUND_CONFIRMED') return {
        status: 'RECONCILIATION_REQUIRED', environment, requestId, itemIndex,
        dpsId: nationalEntry.dps_id, message: 'Consulta da DPS rejeitada inconclusiva.', newProviderWrites: 0
      };
    }

    if (nationalEntry.status === NATIONAL_DPS_STATUS.SUBMITTING ||
        nationalEntry.status === NATIONAL_DPS_STATUS.UNKNOWN_AFTER_TIMEOUT ||
        nationalEntry.status === NATIONAL_DPS_STATUS.PROVIDER_INFRA_UNAVAILABLE) {
      const reconcile = await reconcileNationalDps({
        environment,
        requestId,
        itemIndex,
        certData
      }, dependencies);

      if (reconcile.status === 'ISSUED') {
        return {
          status: 'ISSUED',
          environment,
          requestId,
          itemIndex,
          provider: 'NATIONAL_ISSUER',
          dpsId: nationalEntry.dps_id,
          dpsNumero: nationalEntry.dps_numero,
          dpsSerie: nationalEntry.dps_serie,
          nfseNumero: reconcile.nfseNumero,
          nfseChave: reconcile.nfseChave,
          newRps: 0,
          newDps: 0,
          newNfse: 0,
          gerarNfseCalls: 0,
          recoveredViaDpsQuery: true,
          message: 'Nota recuperada com sucesso via reconciliação prévia DPS da SEFIN Nacional.'
        };
      }

      if (reconcile.status !== 'DPS_NOT_FOUND_CONFIRMED') {
        return {
          status: 'PROVIDER_INFRA_UNAVAILABLE',
          environment,
          requestId,
          itemIndex,
          provider: 'NATIONAL_ISSUER',
          dpsId: nationalEntry.dps_id,
          message: `Reconciliação DPS retornou ${reconcile.status}. Provedor SEFIN Nacional continua instável ou com status inconclusivo.`
        };
      }
      const explicitRetry = !dryRun && nationalEntry.status === NATIONAL_DPS_STATUS.UNKNOWN_AFTER_TIMEOUT &&
        process.env.INPUT_SUPERVISED_RETRY_DPS_ID === nationalEntry.dps_id &&
        Number(nationalEntry.attempt_count) > 0 && Number(nationalEntry.attempt_count) < MAX_ATTEMPTS &&
        Number.isFinite(Date.parse(nationalEntry.last_attempt_at)) &&
        Date.now() - Date.parse(nationalEntry.last_attempt_at) >= 30 * 60 * 1000;
      if (!explicitRetry) return {
        status: 'RECONCILIATION_REQUIRED', environment, requestId, itemIndex,
        provider: 'NATIONAL_ISSUER', dpsId: nationalEntry.dps_id,
        newRps: 0, newDps: 0, newNfse: 0, newProviderWrites: 0,
        message: 'Envio anterior ambíguo: retomada exige autorização específica e reconciliação.'
      };
    }
  }

  // 2. Prepara a demanda
  let prepared;
  if (requestId.startsWith('fixture-homologation') || requestId.startsWith('fixture-controlada') || requestId.startsWith('fixture-restricted')) {
    if (environment === 'production' && process.env.NFE_ALLOW_CONTROLLED_PRODUCTION_TEST !== 'true') {
      throw new Error('CONTROLLED_PRODUCTION_TEST_DISABLED: Fixtures controladas em produção exigem NFE_ALLOW_CONTROLLED_PRODUCTION_TEST=true.');
    }
    prepared = buildControlledCandidate({ requestId, environment, competencia: dependencies.competencia });
    if (prepared.candidates && prepared.candidates[0] && environment === 'homologation') {
      prepared.candidates[0].codigoTribMunicipal = null;
    }
  } else {
    const [demandasRaw, tomadoresRaw, patternsRaw, notasRaw] = await Promise.all([
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.DEMANDAS}!A:Z`),
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.TOMADORES}!A:S`),
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.PADROES}!A:X`),
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.NOTAS}!A:X`)
    ]);

    prepared = prepareDemand({
      requestId,
      demandas: demandRows(demandasRaw),
      tomadores: tomadorRows(tomadoresRaw),
      patterns: patternRows(patternsRaw),
      notas: notasRaw
    });
  }

  if (prepared.validationStatus !== 'READY_TO_ISSUE' || !prepared.candidates.length) {
    throw new Error(`PREPARE_NOT_READY: ${prepared.blockingReasons.join(', ')}`);
  }

  const candidate = prepared.candidates[itemIndex - 1];
  if (!candidate) {
    throw new Error(`CANDIDATE_INDEX_OUT_OF_BOUNDS: index ${itemIndex}`);
  }

  // O código municipal legado não é necessariamente o desdobramento nacional.
  // E0314 confirma que o valor enviado não é administrado na competência;
  // somente nessa DPS já rejeitada omitimos o campo opcional nacional.
  if (nationalEntry?.status === NATIONAL_DPS_STATUS.REJECTED_CORRECTABLE &&
      String(nationalEntry.provider_error_codes || '').split(',').includes('E0314')) {
    candidate.codigoTribMunicipal = '';
    console.log('[NATIONAL] E0314: omitindo desdobramento municipal opcional rejeitado pela SEFIN.');
  }
  if (nationalEntry?.status === NATIONAL_DPS_STATUS.REJECTED_CORRECTABLE &&
      String(nationalEntry.provider_error_codes || '').split(',').includes('E0120')) {
    candidate.omitNationalProviderIm = true;
    console.log('[NATIONAL] E0120: omitindo inscrição municipal rejeitada pela SEFIN.');
  }

  // O teste restrito usa 1.02. Produção continua na versão previamente configurada.
  const schemaVersion = dependencies.schemaVersion || '1.01';
  if (schemaVersion === '1.02' && String(candidate.indDest ?? dependencies.indDest ?? '') !== '0') {
    throw new Error('NATIONAL_DESTINATION_REQUIRES_REVIEW: destinatário deve ser confirmado antes de alocar DPS.');
  }

  // Valida os dados da declaração antes de reservar número no ledger. O número
  // provisório existe somente em memória; nunca é enviado nem persistido.
  buildNationalDpsXml(buildNationalDpsPayloadFromCandidate({
    candidate, dpsNumero: nationalEntry?.dps_numero || '1',
    dpsSerie: nationalEntry?.dps_serie || dependencies.serie || '1',
    ambiente: environment === 'production' ? 1 : 2, schemaVersion,
    indDest: candidate.indDest ?? dependencies.indDest, certData
  }));

  const nationalProvider = dependencies.provider || createNationalIssuerProvider({
    environment,
    baseUrl: dependencies.baseUrl,
    schemaVersion,
    certData,
    transport: dependencies.transport || dependencies.executeHttpRequest
  });

  // 3. Alocação Atômica de DPS (se ainda não existia)
  if (!nationalEntry) {
    if (!dryRun) {
      nationalEntry = await allocateDpsAtomically({
        environment,
        requestId,
        itemIndex,
        serie: dependencies.serie || (requestId.startsWith('fixture-restricted') ? '901' : '1'),
        checkProviderHead: dependencies.checkProviderHead !== false
      }, { ...dependencies, provider: nationalProvider, certData });
    } else {
      const dpsIdMock = buildOfficialDpsId({
        codMun: CONFIG.PRESTADOR.CODIGO_MUNICIPIO_IPATINGA || '3131307',
        tipoInscricao: '1',
        inscricaoFederal: CONFIG.PRESTADOR.CNPJ_DIGITS || '31302407000105',
        serie: '1',
        numero: '1'
      });
      nationalEntry = {
        environment,
        request_id: requestId,
        item_index: String(itemIndex),
        dps_id: dpsIdMock,
        dps_numero: '1',
        dps_serie: '1',
        status: NATIONAL_DPS_STATUS.ALLOCATED,
        allocated_at: new Date().toISOString(),
        attempt_count: 0
      };
    }
  }

  // 4. Monta e Valida XML da DPS Nacional v1.01 via Factory Canônica Unificada
  const dpsPayload = buildNationalDpsPayloadFromCandidate({
    candidate,
    dpsNumero: nationalEntry.dps_numero,
    dpsSerie: nationalEntry.dps_serie,
    ambiente: (environment === 'production') ? 1 : 2,
    schemaVersion,
    indDest: candidate.indDest ?? dependencies.indDest,
    certData
  });
  const dpsData = buildNationalDpsXml(dpsPayload);

  const xmlSha256 = crypto.createHash('sha256').update(dpsData.xml).digest('hex');

  // Validação prévia de XSD
  const xsdValidation = await validateNationalDpsAgainstOfficialXsd(dpsData.xml, schemaVersion);
  if (!xsdValidation.valid) {
    throw new Error(`NATIONAL_DPS_XSD_VALIDATION_FAILED: ${xsdValidation.errors.join('; ')}`);
  }

  // 5. Se DRY-RUN:
  if (dryRun) {
    let sheetWritebacks = 0;
    if (candidate && candidate.rowIndex) {
      try {
        const update = dependencies.batchUpdateSheetValues || batchUpdateSheetValues;
        const nowIso = new Date().toISOString();
        await update(spreadsheetId, [
          { range: `${CONFIG.SHEETS.TABS.DEMANDAS}!I${candidate.rowIndex}`, values: [['DRY_RUN_SUCCESS']] },
          { range: `${CONFIG.SHEETS.TABS.DEMANDAS}!M${candidate.rowIndex}:O${candidate.rowIndex}`, values: [['E2E_DRY_RUN_VALIDATED', nowIso, '']] }
        ]);
        sheetWritebacks = 1;
      } catch (errWriteBack) {
        throw new Error('DRY_RUN_WRITEBACK_FAILED: ' + sanitize(errWriteBack.message));
      }
    }

    return {
      status: 'DRY_RUN_SUCCESS',
      environment,
      requestId,
      itemIndex,
      provider: 'NATIONAL_ISSUER',
      dpsId: dpsData.dpsId,
      dpsNumero: nationalEntry.dps_numero,
      dpsSerie: nationalEntry.dps_serie,
      xmlSha256,
      newRps: 0,
      newDps: 0,
      newNfse: 0,
      gerarNfseCalls: 0,
      fiscalWrites: 0,
      sheetWritebacks
    };
  }

  // E0008 pode ocorrer por pequena diferença entre relógios. A DPS mantém a
  // hora verdadeira de geração e aguarda antes da transmissão, sem antedatá-la.
  if (nationalEntry.status === NATIONAL_DPS_STATUS.REJECTED_CORRECTABLE) {
    const delay = dependencies.waitForNationalClock || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    await delay(90000);
  }

  // 6. Submissão Real via National Provider
  if (environment === 'production' && !requestId.startsWith('fixture-controlada') && !requestId.startsWith('fixture-homologation') && !requestId.startsWith('fixture-restricted')) {
    assertDemandStillDispatchable(await read(spreadsheetId, `${CONFIG.SHEETS.TABS.DEMANDAS}!A:Z`), requestId);
  }
  nationalEntry = await markNationalSubmitting(nationalEntry, dependencies);

  let submitResult;
  try {
    submitResult = await nationalProvider.submit({
      dpsXml: dpsData.xml,
      dpsId: dpsData.dpsId,
      certData,
      dryRun: false
    });
  } catch (err) {
    // Após marcar SUBMITTING não é possível provar que o provedor não recebeu a DPS.
    // Preserva a incerteza para reconciliação e não registra corpo ou segredo do erro.
    await markNationalTimeout(nationalEntry, { error: 'NATIONAL_SUBMISSION_OUTCOME_UNKNOWN' }, dependencies);
    throw new Error('NATIONAL_SUBMISSION_OUTCOME_UNKNOWN');
  }

  if (submitResult.status === 'ISSUED' || submitResult.status === 'RECONCILED_AFTER_TIMEOUT') {
    if (!/^[A-Z0-9]{50}$/.test(String(submitResult.chaveAcesso || '')) || !/^\d+$/.test(String(submitResult.nfseNumero || ''))) {
      await markNationalTimeout(nationalEntry, { error: 'NATIONAL_RESPONSE_IDENTITY_INCOMPLETE' }, dependencies);
      return { status: 'UNKNOWN_AFTER_TIMEOUT', environment, requestId, itemIndex, provider: 'NATIONAL_ISSUER',
        dpsId: dpsData.dpsId, newRps: 0, newNfse: 0, newProviderWrites: 1 };
    }
    nationalEntry = await markNationalIssued(nationalEntry, {
      nfseNumero: submitResult.nfseNumero,
      nfseChave: submitResult.chaveAcesso,
      protocolo: submitResult.protocolo
    }, dependencies);

    return {
      status: 'ISSUED',
      environment,
      requestId,
      itemIndex,
      provider: 'NATIONAL_ISSUER',
      dpsId: dpsData.dpsId,
      dpsNumero: nationalEntry.dps_numero,
      dpsSerie: nationalEntry.dps_serie,
      nfseNumero: submitResult.nfseNumero,
      nfseChave: submitResult.chaveAcesso,
      protocolo: submitResult.protocolo,
      dataEmissao: submitResult.dhEmi,
      newRps: 0,
      newDps: 1,
      newNfse: 1,
      gerarNfseCalls: 0,
      newProviderWrites: 1
    };
  }

  if (submitResult.status === 'REJECTED_CORRECTABLE') {
    nationalEntry = await markNationalRejected(nationalEntry, {
      errorCodes: submitResult.errorCodes,
      message: submitResult.message
    }, dependencies);

    return {
      status: 'REJECTED_CORRECTABLE',
      environment,
      requestId,
      itemIndex,
      provider: 'NATIONAL_ISSUER',
      dpsId: dpsData.dpsId,
      errorCodes: submitResult.errorCodes,
      message: submitResult.message,
      newRps: 0,
      newDps: 1,
      newNfse: 0,
      gerarNfseCalls: 0,
      newProviderWrites: 1
    };
  }

  throw new Error(`NATIONAL_SUBMIT_UNEXPECTED_STATUS: ${submitResult.status}`);
}

async function issueNfse({ requestId, itemIndex = 1, certData, dryRun = false }, dependencies = {}) {
  const environment = process.env.INPUT_ENVIRONMENT || 'production';

  // Kill Switch operacional
  if (process.env.NFE_ISSUE_KILL_SWITCH === 'true' || process.env.NFE_ISSUE_KILL_SWITCH === true) {
    throw new Error('NFE_ISSUE_KILL_SWITCH_ACTIVE: Emissao bloqueada emergencialmente pelo kill switch.');
  }

  const read = dependencies.readSheetValues || readSheetValues;
  const spreadsheetId = dependencies.spreadsheetId || CONFIG.SHEETS.SPREADSHEET_ID;

  // Check the canonical Demandas row before creating/ensuring the legacy RPS
  // sheet. Reconciled SENT requests can belong to the national DPS model and
  // intentionally have no RPS ledger entry.
  if (!requestId.startsWith('fixture-homologation') && !requestId.startsWith('fixture-controlada')) {
    const existingDemandRows = demandRows(await read(spreadsheetId, `${CONFIG.SHEETS.TABS.DEMANDAS}!A:Z`));
    const existingDemand = existingDemandRows.find(d => d.requestId === requestId);
    if (existingDemand && existingDemand.status === 'COMPLETED_SENT' && existingDemand.nfseResultantes) {
      const completedNumbers = existingDemand.nfseResultantes.split(';').map(value => value.trim()).filter(Boolean);
      const nfseNumero = completedNumbers[itemIndex - 1] || '';
      if (!nfseNumero || completedNumbers.length < existingDemand.notasSolicitadas.length) {
        return {
          status: 'RECONCILIATION_REQUIRED', environment, requestId, itemIndex,
          gerarNfseCalls: 0, newDps: 0, newRps: 0, newNfse: 0,
          newEmails: 0, newDrafts: 0, newProviderWrites: 0
        };
      }
      return {
        status: 'ALREADY_COMPLETED', environment, requestId, itemIndex, nfseNumero,
        gerarNfseCalls: 0, newDps: 0, newRps: 0, newNfse: 0,
        newEmails: 0, newDrafts: 0, newProviderWrites: 0
      };
    }

    const recordedDocument = findRecordedOfficialDocument({
      documentsRaw: await read(spreadsheetId, `${CONFIG.SHEETS.TABS.DOCUMENTOS}!A:K`),
      notesRaw: await read(spreadsheetId, `${CONFIG.SHEETS.TABS.NOTAS}!A:X`),
      requestId,
      itemIndex
    });
    if (recordedDocument.status === 'MATCHED') {
      return {
        status: 'ALREADY_COMPLETED', environment, requestId, itemIndex,
        nfseNumero: recordedDocument.nfseNumero,
        reconciledFromOfficialDocument: true,
        gerarNfseCalls: 0, newDps: 0, newRps: 0, newNfse: 0,
        newEmails: 0, newDrafts: 0, newProviderWrites: 0
      };
    }
    if (recordedDocument.status === 'AMBIGUOUS' || recordedDocument.status === 'INCOMPLETE') {
      return {
        status: 'RECONCILIATION_REQUIRED', environment, requestId, itemIndex,
        gerarNfseCalls: 0, newDps: 0, newRps: 0, newNfse: 0,
        newEmails: 0, newDrafts: 0, newProviderWrites: 0
      };
    }
  }

  if (requestId.startsWith('fixture-homologation') || requestId.startsWith('fixture-controlada')) {
    if (environment === 'production' && process.env.NFE_ALLOW_CONTROLLED_PRODUCTION_TEST !== 'true') {
      throw new Error('CONTROLLED_PRODUCTION_TEST_DISABLED: Fixtures controladas em produção exigem NFE_ALLOW_CONTROLLED_PRODUCTION_TEST=true.');
    }
  }

  const route = routeProvider({
    taxRegime: 'SIMPLES_NACIONAL',
    emissionDate: dependencies.issueDate || new Date()
  });
  if (!route.writeAllowed) {
    if (route.provider === 'NATIONAL_ISSUER' && !dryRun) await createNationalIssuerProvider().submit();
    if (route.provider === 'NATIONAL_ISSUER' && dryRun) {
      return {
        status: 'DRY_RUN_BLOCKED_PROVIDER_ROUTING', environment, requestId, itemIndex,
        provider: route.provider, reason: route.reason,
        gerarNfseCalls: 0, newDps: 0, newRps: 0, newNfse: 0,
        newEmails: 0, newDrafts: 0, newProviderWrites: 0
      };
    }
    throw new Error(`PROVIDER_ROUTING_BLOCKED: ${route.reason || 'NO_SAFE_PROVIDER_ROUTE'}`);
  }

  // DESACOPLAMENTO TOTAL: Se a rota for NATIONAL_ISSUER, despacha para issueNationalDemandItem (NEW_RPS=0)
  if (route.provider === 'NATIONAL_ISSUER') {
    return await issueNationalDemandItem({
      environment,
      requestId,
      itemIndex,
      certData,
      dryRun,
      dependencies,
      route
    });
  }

  if (!certData || !certData.loaded || !certData.isValid) {
    throw new Error('CERT_INVALID: Emissão requer certificado A1 válido.');
  }

  if (!dryRun) {
    await ensureLedgerSheet(dependencies);
  }

  // 1. Consulta Ledger antes de qualquer processamento
  let ledgerEntries = await loadLedger(dependencies);
  let ledgerEntry = findLedgerEntry(ledgerEntries, {
    environment,
    requestId,
    itemIndex
  });

  // 2. Regra de Estados do Ledger
  if (ledgerEntry) {
    if (ledgerEntry.status === RPS_STATUS.ISSUED) {
      return {
        status: 'ALREADY_ISSUED',
        environment,
        requestId,
        itemIndex,
        rpsNumero: ledgerEntry.rps_numero,
        nfseNumero: ledgerEntry.nfse_numero,
        nfseChave: ledgerEntry.nfse_chave,
        gerarNfseCalls: 0,
        message: 'Nota já emitida anteriormente para este request_id e item_index (idempotente).'
      };
    }

    if (ledgerEntry.status === RPS_STATUS.FAILED_SAFE) {
      return {
        status: 'REVISAO_MANUAL',
        environment,
        requestId,
        itemIndex,
        rpsNumero: ledgerEntry.rps_numero,
        error: ledgerEntry.error,
        message: 'Registro em FAILED_SAFE requer intervenção/revisão manual; reemissão automática proibida.'
      };
    }

    if (ledgerEntry.status === RPS_STATUS.PROVIDER_INFRA_UNAVAILABLE) {
      // Reconciliação prévia obrigatória antes de retentar
      const reconcile = await reconcileRps({ environment, requestId, itemIndex, certData }, dependencies);
      if (reconcile.status === RECONCILIATION_STATUS.ISSUED) {
        return {
          status: 'ISSUED',
          environment,
          requestId,
          itemIndex,
          rpsNumero: reconcile.rpsNumero,
          nfseNumero: reconcile.nfseNumero,
          nfseChave: reconcile.nfseChave,
          dataEmissao: reconcile.dataEmissao,
          recoveredViaRpsQuery: true
        };
      }
      if (reconcile.status !== RECONCILIATION_STATUS.RPS_NOT_FOUND_CONFIRMED) {
        return {
          status: 'PROVIDER_INFRA_UNAVAILABLE',
          environment,
          requestId,
          itemIndex,
          rpsNumero: ledgerEntry.rps_numero,
          message: `Reconciliação retornou ${reconcile.status}. Provedor municipal continua instável ou com status inconclusivo.`
        };
      }
      // Se RPS_NOT_FOUND_CONFIRMED, prossegue com o mesmo RPS sem alocar novo
    }

    if (ledgerEntry.status === RPS_STATUS.SUBMITTED_ASYNC_PROCESSING) {
      const reconcile = await reconcileRps({ environment, requestId, itemIndex, certData }, dependencies);
      if (reconcile.status === RECONCILIATION_STATUS.ISSUED) {
        return {
          status: 'ISSUED',
          environment,
          requestId,
          itemIndex,
          rpsNumero: reconcile.rpsNumero,
          nfseNumero: reconcile.nfseNumero,
          nfseChave: reconcile.nfseChave,
          dataEmissao: reconcile.dataEmissao,
          recoveredViaRpsQuery: true
        };
      }
      return {
        status: 'SUBMITTED_ASYNC_PROCESSING',
        environment,
        requestId,
        itemIndex,
        rpsNumero: ledgerEntry.rps_numero,
        message: 'Nota continua em processamento assíncrono pelo Sefaz/ADN. Reemissão proibida.'
      };
    }

    if (ledgerEntry.status === RPS_STATUS.REJECTED_CORRECTABLE) {
      const reconcile = await reconcileRps({ environment, requestId, itemIndex, certData }, dependencies);
      if (reconcile.status === RECONCILIATION_STATUS.ISSUED) {
        return {
          status: 'ISSUED',
          environment,
          requestId,
          itemIndex,
          rpsNumero: reconcile.rpsNumero,
          nfseNumero: reconcile.nfseNumero,
          nfseChave: reconcile.nfseChave,
          recoveredViaRpsQuery: true
        };
      }

      if (reconcile.status !== RECONCILIATION_STATUS.RPS_NOT_FOUND_CONFIRMED) {
        return {
          status: 'RECONCILIATION_REQUIRED',
          environment,
          requestId,
          itemIndex,
          rpsNumero: ledgerEntry.rps_numero,
          message: `Reconciliação retornou ${reconcile.status}. Reemissão segura não autorizada até confirmação determinística de não emissão.`
        };
      }

      if (Number(ledgerEntry.attempt_count || 0) >= MAX_ATTEMPTS) {
        await markFailedSafe(ledgerEntry, { error: `MAX_ATTEMPTS_EXCEEDED (${ledgerEntry.attempt_count})` }, dependencies);
        return {
          status: 'REVISAO_MANUAL',
          environment,
          requestId,
          itemIndex,
          rpsNumero: ledgerEntry.rps_numero,
          message: `Limite de ${MAX_ATTEMPTS} tentativas atingido para este item. Bloqueado para revisão manual.`
        };
      }
    }

    if (ledgerEntry.status === RPS_STATUS.UNKNOWN_AFTER_TIMEOUT || ledgerEntry.status === RPS_STATUS.SUBMITTING) {
      const reconcile = await reconcileRps({ environment, requestId, itemIndex, certData }, dependencies);
      if (reconcile.status === RECONCILIATION_STATUS.ISSUED) {
        return {
          status: 'ISSUED',
          environment,
          requestId,
          itemIndex,
          rpsNumero: reconcile.rpsNumero,
          nfseNumero: reconcile.nfseNumero,
          nfseChave: reconcile.nfseChave,
          recoveredViaRpsQuery: true
        };
      }
      if (ledgerEntry.status === RPS_STATUS.SUBMITTING) {
        ledgerEntry = await markUnknownAfterTimeout(ledgerEntry, { error: 'CRASH_WINDOW_RECOVERY_INCONCLUSIVE' }, dependencies);
      }
      return {
        status: 'SAFE_RETRY_REQUIRED',
        environment,
        requestId,
        itemIndex,
        rpsNumero: ledgerEntry.rps_numero,
        message: 'Envio anterior em estado ambíguo (SUBMITTING/TIMEOUT). Consulta por RPS não localizou nota emitida. Nenhuma reemissão automática executada.'
      };
    }
  }

  // 3. Prepara a demanda (se não for caso já emitido/bloqueado no ledger)
  let prepared;
  if (requestId.startsWith('fixture-homologation') || requestId.startsWith('fixture-controlada') || requestId.startsWith('fixture-restricted')) {
    if (environment === 'production' && process.env.NFE_ALLOW_CONTROLLED_PRODUCTION_TEST !== 'true') {
      throw new Error('CONTROLLED_PRODUCTION_TEST_DISABLED: Fixtures controladas em produção exigem NFE_ALLOW_CONTROLLED_PRODUCTION_TEST=true.');
    }
    prepared = buildControlledCandidate({ requestId, environment, competencia: dependencies.competencia });
    if (prepared.candidates && prepared.candidates[0] && environment === 'homologation') {
      prepared.candidates[0].codigoTribMunicipal = null;
    }
  } else {
    const [demandasRaw, tomadoresRaw, patternsRaw, notasRaw] = await Promise.all([
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.DEMANDAS}!A:Z`),
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.TOMADORES}!A:S`),
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.PADROES}!A:X`),
      read(spreadsheetId, `${CONFIG.SHEETS.TABS.NOTAS}!A:X`)
    ]);

    prepared = prepareDemand({
      requestId,
      demandas: demandRows(demandasRaw),
      tomadores: tomadorRows(tomadoresRaw),
      patterns: patternRows(patternsRaw),
      notas: notasRaw
    });
  }

  if (prepared.validationStatus !== 'READY_TO_ISSUE' || !prepared.candidates.length) {
    throw new Error(`PREPARE_NOT_READY: ${prepared.blockingReasons.join(', ')}`);
  }

  const candidate = prepared.candidates[itemIndex - 1];
  if (!candidate) {
    throw new Error(`CANDIDATE_INDEX_OUT_OF_BOUNDS: index ${itemIndex}`);
  }

  if (!candidate.codigoMunicipioPrestacao) {
    throw new Error('PREPARE_NOT_READY: codigoMunicipioPrestacao indefinido para o tomador/padrão.');
  }

  if (!candidate.codigoMunicipioIncidenciaIss) {
    throw new Error('PREPARE_NOT_READY: codigoMunicipioIncidenciaIss indefinido para o tomador/padrão.');
  }

  if (!candidate.issRetido) {
    throw new Error('PREPARE_NOT_READY: issRetido indefinido para o padrão/demanda.');
  }

  if (!candidate.exigibilidadeIss) {
    throw new Error('PREPARE_NOT_READY: exigibilidadeIss indefinido para o padrão/demanda.');
  }

  // 4. Alocação Atômica do ALLOCATED (se ainda não existia)
  if (!ledgerEntry) {
    if (!dryRun) {
      ledgerEntry = await allocateRpsAtomically({
        environment,
        requestId,
        itemIndex,
        series: 'A',
        type: '1'
      }, dependencies);
    } else {
      ledgerEntry = {
        environment,
        request_id: requestId,
        item_index: String(itemIndex),
        rps_numero: '101',
        rps_serie: 'A',
        rps_tipo: '1',
        status: RPS_STATUS.ALLOCATED,
        allocated_at: new Date().toISOString(),
        attempt_count: 0
      };
    }
  }

  candidate.rpsNumero = ledgerEntry.rps_numero;
  candidate.rpsSerie = ledgerEntry.rps_serie;
  candidate.rpsTipo = ledgerEntry.rps_tipo;
  candidate.xmlId = `RPS${ledgerEntry.rps_numero}${ledgerEntry.rps_serie.replace(/[^A-Za-z0-9]/g, '')}`;

  // 5. Montagem do XML estrito com Tomador e Endereço Completo
  const itemLista = String(candidate.codigoTribNacional || '').split('.').slice(0, 2).join('.');
  const codMunPrestacao = candidate.codigoMunicipioPrestacao;
  const codMunIncidencia = candidate.codigoMunicipioIncidenciaIss;
  const issRetido = candidate.issRetido;
  const exigibilidadeIss = candidate.exigibilidadeIss;
  const nbsTag = candidate.nbs ? `<cNBS>${escapeXml(candidate.nbs.replace(/\D/g, ''))}</cNBS>` : '';
  const cnaeTag = candidate.codigoCnae ? `<CodigoCnae>${escapeXml(candidate.codigoCnae)}</CodigoCnae>` : '';

  let enderecoXml = '';
  if (candidate.enderecoTomador) {
    const end = candidate.enderecoTomador;
    const complTag = end.complemento ? `<Complemento>${escapeXml(end.complemento)}</Complemento>` : '';
    enderecoXml = `<Endereco>` +
      `<Endereco>${escapeXml(end.logradouro || end.endereco)}</Endereco>` +
      `<Numero>${escapeXml(end.numero)}</Numero>` +
      complTag +
      `<Bairro>${escapeXml(end.bairro)}</Bairro>` +
      `<CodigoMunicipio>${escapeXml(end.codigoMunicipio)}</CodigoMunicipio>` +
      `<Uf>${escapeXml(end.uf)}</Uf>` +
      `<Cep>${escapeXml(String(end.cep || '').replace(/\D/g, ''))}</Cep>` +
    `</Endereco>`;
  }

  let valoresXml = `<ValorServicos>${candidate.valor.toFixed(2)}</ValorServicos>`;
  if (candidate.valorDeducoes !== undefined && candidate.valorDeducoes !== null && candidate.valorDeducoes > 0) {
    valoresXml += `<ValorDeducoes>${Number(candidate.valorDeducoes).toFixed(2)}</ValorDeducoes>`;
  }
  if (candidate.valorPis !== undefined && candidate.valorPis !== null && candidate.valorPis > 0) {
    valoresXml += `<ValorPis>${Number(candidate.valorPis).toFixed(2)}</ValorPis>`;
  }
  if (candidate.valorCofins !== undefined && candidate.valorCofins !== null && candidate.valorCofins > 0) {
    valoresXml += `<ValorCofins>${Number(candidate.valorCofins).toFixed(2)}</ValorCofins>`;
  }
  if (candidate.valorInss !== undefined && candidate.valorInss !== null && candidate.valorInss > 0) {
    valoresXml += `<ValorInss>${Number(candidate.valorInss).toFixed(2)}</ValorInss>`;
  }
  if (candidate.valorIr !== undefined && candidate.valorIr !== null && candidate.valorIr > 0) {
    valoresXml += `<ValorIr>${Number(candidate.valorIr).toFixed(2)}</ValorIr>`;
  }
  if (candidate.valorCsll !== undefined && candidate.valorCsll !== null && candidate.valorCsll > 0) {
    valoresXml += `<ValorCsll>${Number(candidate.valorCsll).toFixed(2)}</ValorCsll>`;
  }
  if (candidate.outrasRetencoes !== undefined && candidate.outrasRetencoes !== null && candidate.outrasRetencoes > 0) {
    valoresXml += `<OutrasRetencoes>${Number(candidate.outrasRetencoes).toFixed(2)}</OutrasRetencoes>`;
  }
  if (candidate.valTotTributos !== undefined && candidate.valTotTributos !== null && candidate.valTotTributos > 0) {
    valoresXml += `<ValTotTributos>${Number(candidate.valTotTributos).toFixed(2)}</ValTotTributos>`;
  }
  if (candidate.valorIss !== undefined && candidate.valorIss !== null && candidate.valorIss > 0) {
    valoresXml += `<ValorIss>${Number(candidate.valorIss).toFixed(2)}</ValorIss>`;
  }
  if (candidate.aliquotaIss !== undefined && candidate.aliquotaIss !== null && candidate.aliquotaIss > 0) {
    valoresXml += `<Aliquota>${Number(candidate.aliquotaIss).toFixed(4)}</Aliquota>`;
  }

  const unsignedXml = `<GerarNfseEnvio xmlns="http://www.abrasf.org.br/nfse.xsd">` +
    `<Rps>` +
      `<InfDeclaracaoPrestacaoServico Id="${escapeXml(candidate.xmlId)}">` +
        `<Rps>` +
          `<IdentificacaoRps>` +
            `<Numero>${escapeXml(candidate.rpsNumero)}</Numero>` +
            `<Serie>${escapeXml(candidate.rpsSerie)}</Serie>` +
            `<Tipo>${escapeXml(candidate.rpsTipo)}</Tipo>` +
          `</IdentificacaoRps>` +
          `<DataEmissao>${escapeXml(candidate.dataEmissao)}</DataEmissao>` +
          `<Status>1</Status>` +
        `</Rps>` +
        `<Competencia>${escapeXml(candidate.competenciaData)}</Competencia>` +
        `<Servico>` +
          `<Valores>` +
            valoresXml +
          `</Valores>` +
          `<IssRetido>${escapeXml(issRetido)}</IssRetido>` +
          `<ItemListaServico>${escapeXml(itemLista)}</ItemListaServico>` +
          cnaeTag +
          `<CodigoTributacaoMunicipio>${escapeXml(candidate.codigoTribMunicipal)}</CodigoTributacaoMunicipio>` +
          `<Discriminacao>${escapeXml(candidate.descricao)}</Discriminacao>` +
          `<CodigoMunicipio>${escapeXml(codMunPrestacao)}</CodigoMunicipio>` +
          `<CodigoPais>1058</CodigoPais>` +
          `<ExigibilidadeISS>${escapeXml(exigibilidadeIss)}</ExigibilidadeISS>` +
          `<MunicipioIncidencia>${escapeXml(codMunIncidencia)}</MunicipioIncidencia>` +
          nbsTag +
        `</Servico>` +
        `<Prestador>` +
          `<CpfCnpj><Cnpj>${escapeXml(CONFIG.PRESTADOR.CNPJ_DIGITS)}</Cnpj></CpfCnpj>` +
          `<InscricaoMunicipal>${escapeXml(CONFIG.PRESTADOR.INSCRICAO_MUNICIPAL)}</InscricaoMunicipal>` +
        `</Prestador>` +
        `<TomadorServico>` +
          `<IdentificacaoTomador>` +
            `<CpfCnpj><Cnpj>${escapeXml(candidate.cnpjTomador)}</Cnpj></CpfCnpj>` +
          `</IdentificacaoTomador>` +
          `<RazaoSocial>${escapeXml(candidate.tomador)}</RazaoSocial>` +
          enderecoXml +
        `</TomadorServico>` +
        `<OptanteSimplesNacional>${escapeXml(CONFIG.PRESTADOR.OPTANTE_SIMPLES_NACIONAL)}</OptanteSimplesNacional>` +
        `<IncentivoFiscal>2</IncentivoFiscal>` +
      `</InfDeclaracaoPrestacaoServico>` +
    `</Rps>` +
  `</GerarNfseEnvio>`;

  // 6. Assina com XMLDSig W3C C14N
  const signedXml = signXmlNode({
    xml: unsignedXml,
    targetId: candidate.xmlId,
    pemKey: certData.pemKey,
    pemCert: certData.pemCert
  });

  const sigValid = verifyXmlSignature({ signedXml, pemCert: certData.pemCert });
  if (!sigValid) {
    throw new Error('XMLDSIG_VERIFICATION_FAILED: Assinatura XML gerada é criptograficamente inválida.');
  }

  const xsdValidation = await validateXmlAgainstOfficialXsd(signedXml, 'GerarNfseEnvio');
  if (!xsdValidation.valid) {
    throw new Error(`XSD_VALIDATION_FAILED: ${xsdValidation.errors.join('; ')}`);
  }

  const xmlSha256 = crypto.createHash('sha256').update(signedXml).digest('hex');

  if (dryRun) {
    let sheetWritebacks = 0;
    if (candidate && candidate.rowIndex) {
      try {
        const update = dependencies.batchUpdateSheetValues || batchUpdateSheetValues;
        const nowIso = new Date().toISOString();
        // Atualiza Col I (Status = DRY_RUN_SUCCESS), Col M (Estado pipeline = E2E_DRY_RUN_VALIDATED), Col N (Timestamp), Col O (Erro = '')
        await update(spreadsheetId, [
          { range: `${CONFIG.SHEETS.TABS.DEMANDAS}!I${candidate.rowIndex}`, values: [['DRY_RUN_SUCCESS']] },
          { range: `${CONFIG.SHEETS.TABS.DEMANDAS}!M${candidate.rowIndex}:O${candidate.rowIndex}`, values: [['E2E_DRY_RUN_VALIDATED', nowIso, '']] }
        ]);
        sheetWritebacks = 1;
      } catch (errWriteBack) {
        throw new Error('DRY_RUN_WRITEBACK_FAILED: ' + sanitize(errWriteBack.message));
      }
    }

    return {
      status: 'DRY_RUN_SUCCESS',
      environment,
      requestId,
      itemIndex,
      rpsNumero: candidate.rpsNumero,
      rpsSerie: candidate.rpsSerie,
      rpsTipo: candidate.rpsTipo,
      xmlSha256,
      xsdValidation: 'VALIDATED_OFFICIAL_XSD',
      xmlSignature: 'VALIDATED_XMLDSIG_C14N',
      gerarNfseCalls: 0,
      fiscalWrites: 0,
      sheetWritebacks
    };
  }

  // 7. Persiste SUBMITTING antes da chamada SOAP
  ledgerEntry = await markSubmitting(ledgerEntry, dependencies);

  // 8. Chamada SOAP GerarNfse
  const legacyProvider = new LegacyAbrasfProvider({
    issueDate: dependencies.issueDate || new Date(),
    callSoapOperation: dependencies.callSoapOperation || callSoapOperation
  });
  const soapCall = args => legacyProvider.submit(args);
  let responseXml = null;
  let timeoutOccurred = false;

  try {
    const soapRes = await soapCall({
      environment,
      operation: 'GerarNfse',
      cabecMsg: buildCabecalho(),
      dadosMsg: signedXml,
      certData
    });
    responseXml = soapRes.outputXml;
  } catch (err) {
    const errMsg = String(err.message || '').toUpperCase();
    if (errMsg.includes('TIMEOUT') || errMsg.includes('ECONNRESET') || errMsg.includes('TIMED OUT')) {
      timeoutOccurred = true;
    } else if (isProviderInfraError(err)) {
      ledgerEntry = await markProviderInfraUnavailable(ledgerEntry, { error: err.message }, dependencies);
      return {
        status: RPS_STATUS.PROVIDER_INFRA_UNAVAILABLE,
        environment,
        requestId,
        itemIndex,
        rpsNumero: candidate.rpsNumero,
        error: err.message,
        message: 'Servidor municipal de produção temporariamente indisponível (WSDL / HTTP 500). Estado preservado como PROVIDER_INFRA_UNAVAILABLE para recuperação automática sem alocação de novo RPS.'
      };
    } else {
      ledgerEntry = await markFailedSafe(ledgerEntry, { error: err.message }, dependencies);
      throw err;
    }
  }

  // 9. Tratamento de Timeout
  if (timeoutOccurred || !responseXml) {
    ledgerEntry = await markUnknownAfterTimeout(ledgerEntry, { error: 'TIMEOUT_ON_GERARNFSE' }, dependencies);
    const reconcile = await reconcileRps({ environment, requestId, itemIndex, certData }, dependencies);
    if (reconcile.status === RECONCILIATION_STATUS.ISSUED) {
      return {
        status: 'ISSUED',
        environment,
        requestId,
        itemIndex,
        rpsNumero: reconcile.rpsNumero,
        nfseNumero: reconcile.nfseNumero,
        nfseChave: reconcile.nfseChave,
        dataEmissao: reconcile.dataEmissao,
        recoveredViaRpsQuery: true
      };
    }
    throw new Error('TIMEOUT_UNCONFIRMED: Emissão ficou inconclusiva após timeout e consulta por RPS.');
  }

  // 10. Parse da Resposta Oficial
  const parsedGerar = parseGerarNfseResposta(responseXml);
  
  // Se veio retorno assíncrono (ADN) ou ainda sem dados síncronos da nota
  if (!parsedGerar.hasNfse) {
    if (parsedGerar.isAsyncAccepted) {
      ledgerEntry = await markSubmittedAsyncProcessing(ledgerEntry, { providerMessage: parsedGerar.mensagens[0]?.mensagem }, dependencies);
      
      // Polling curto inicial
      for (let attempt = 1; attempt <= 2; attempt++) {
        await new Promise(r => setTimeout(r, 2000));
        const reconcile = await reconcileRps({ environment, requestId, itemIndex, certData }, dependencies);
        if (reconcile.status === RECONCILIATION_STATUS.ISSUED) {
          return {
            status: 'ISSUED',
            environment,
            requestId,
            itemIndex,
            rpsNumero: reconcile.rpsNumero,
            nfseNumero: reconcile.nfseNumero,
            nfseChave: reconcile.nfseChave,
            dataEmissao: reconcile.dataEmissao,
            recoveredViaRpsQuery: true
          };
        }
      }

      return {
        status: 'SUBMITTED_ASYNC_PROCESSING',
        environment,
        requestId,
        itemIndex,
        rpsNumero: candidate.rpsNumero,
        rpsSerie: candidate.rpsSerie,
        rpsTipo: candidate.rpsTipo,
        message: 'Solicitação aceita e persistida como SUBMITTED_ASYNC_PROCESSING. Reconciliação posterior via RPS confirmará emissão definitiva.'
      };
    }

    const errorCodes = parsedGerar.mensagens.map(m => m.codigo).filter(Boolean).join(', ');
    const errorMsg = parsedGerar.mensagens.map(m => `[${m.codigo}] ${m.mensagem}`).join('; ') || 'RESPOSTA_SEM_NFSE';
    
    // Classificação de Erro determinístico
    ledgerEntry = await markRejectedCorrectable(ledgerEntry, {
      error: errorMsg,
      providerErrorCodes: errorCodes,
      providerMessage: errorMsg
    }, dependencies);
    
    throw new Error(`GERAR_NFSE_REJECTED: ${errorMsg}`);
  }

  ledgerEntry = await markIssued(ledgerEntry, {
    nfseNumero: parsedGerar.numero,
    nfseChave: parsedGerar.codigoVerificacao,
    dataEmissao: parsedGerar.dataEmissao
  }, dependencies);

  return {
    status: 'ISSUED',
    environment,
    requestId,
    itemIndex,
    rpsNumero: candidate.rpsNumero,
    rpsSerie: candidate.rpsSerie,
    rpsTipo: candidate.rpsTipo,
    nfseNumero: parsedGerar.numero,
    nfseChave: parsedGerar.codigoVerificacao,
    dataEmissao: parsedGerar.dataEmissao,
    mensagens: parsedGerar.mensagens
  };
}

/**
 * Executa auto-recuperação de todas as demandas pendentes em produção
 */
async function runAutoRecoveryBatch({ certData, dryRun = false } = {}, dependencies = {}) {
  await ensureLedgerSheet(dependencies);
  const ledgerEntries = await loadLedger(dependencies);
  
  const eligibleStatuses = [
    RPS_STATUS.PROVIDER_INFRA_UNAVAILABLE,
    RPS_STATUS.SUBMITTED_ASYNC_PROCESSING,
    RPS_STATUS.UNKNOWN_AFTER_TIMEOUT
  ];

  const pendingEntries = ledgerEntries.filter(e =>
    e.environment?.toLowerCase() === 'production' &&
    eligibleStatuses.includes(e.status)
  );

  const results = [];
  for (const entry of pendingEntries) {
    const itemIndex = parseInt(entry.item_index || '1', 10);
    const reconcile = await reconcileRps({
      environment: 'production',
      requestId: entry.request_id,
      itemIndex,
      rpsNumero: entry.rps_numero,
      certData
    }, dependencies);

    if (reconcile.status === RECONCILIATION_STATUS.ISSUED) {
      results.push({
        requestId: entry.request_id,
        itemIndex,
        rpsNumero: entry.rps_numero,
        action: 'RECONCILED_ISSUED',
        nfseNumero: reconcile.nfseNumero,
        nfseChave: reconcile.nfseChave
      });
      continue;
    }

    if (reconcile.status === RECONCILIATION_STATUS.RPS_NOT_FOUND_CONFIRMED) {
      const issueResult = await issueNfse({
        requestId: entry.request_id,
        itemIndex,
        certData,
        dryRun
      }, dependencies);

      results.push({
        requestId: entry.request_id,
        itemIndex,
        rpsNumero: entry.rps_numero,
        action: 'RETRY_ISSUE',
        status: issueResult.status,
        nfseNumero: issueResult.nfseNumero,
        nfseChave: issueResult.nfseChave
      });
      continue;
    }

    results.push({
      requestId: entry.request_id,
      itemIndex,
      rpsNumero: entry.rps_numero,
      action: 'RECONCILIATION_INCONCLUSIVE',
      reconcileStatus: reconcile.status
    });
  }

  return {
    operation: 'auto_recovery',
    status: 'SUCCESS',
    processedCount: results.length,
    results,
    timestamp: new Date().toISOString()
  };
}

module.exports = {
  assertDemandStillDispatchable,
  escapeXml,
  isProviderInfraError,
  findRecordedOfficialDocument,
  probeUrl,
  probeProviderHealth,
  buildConsultarNfsePorRpsEnvio,
  parseGerarNfseResposta,
  reconcileRps,
  reconcileNationalDps,
  issueNationalDemandItem,
  issueNfse,
  issueHomologation: issueNfse,
  runAutoRecoveryBatch
};
