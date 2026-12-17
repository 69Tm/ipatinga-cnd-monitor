'use strict';
const { loadCertificate, cleanupCertificate } = require('./certificate');
const { createNationalIssuerProvider } = require('./national-emissor-provider');
const { buildOfficialDpsId } = require('./national-ledger');
const { CONFIG } = require('./config');
async function main() {
  try {
    const certData = await loadCertificate();
    if (!certData.loaded || !certData.isValid) throw new Error('CERT_NOT_VALID');
    const dpsId = buildOfficialDpsId({ codMun: CONFIG.PRESTADOR.CODIGO_MUNICIPIO_IPATINGA,
      inscricaoFederal: CONFIG.PRESTADOR.CNPJ_DIGITS, serie: '99999', numero: '999999999999999' });
    const response = await createNationalIssuerProvider({ environment: 'production' }).headDps({ dpsId, certData });
    console.log(`PRODUCTION_HEAD_STATUS=${Number(response.statusCode)}`);
    if (![200, 404].includes(response.statusCode)) process.exitCode = 1;
  } finally { cleanupCertificate(); }
}
main().catch(() => { console.error('PRODUCTION_HEAD_PROBE_FAILED'); process.exitCode = 1; });
