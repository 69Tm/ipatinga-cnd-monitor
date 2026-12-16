'use strict';

// Diagnóstico somente de leitura da DPS de homologação já emitida no run 49820712622.
const { loadCertificate } = require('./certificate');
const { executeHttpRequest } = require('./national-emissor-provider');

async function main() {
  const certData = await loadCertificate({ allowExpired: false });
  const dpsId = 'DPS313130723130240700010500901000000000000004';
  const key = '3131307223130240700010500000000000042612009018';
  const bases = [
    'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
    'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional'
  ];
  for (const base of bases) {
    for (const [method, suffix] of [['HEAD', `/dps/${dpsId.slice(3)}`], ['GET', `/dps/${dpsId.slice(3)}`], ['GET', `/nfse/${key}`]]) {
      try {
        const res = await executeHttpRequest({ method, url: base + suffix, certData, timeout: 15000 });
        let codes = [], fields = [], descriptions = [], expectedLengths = [], returnedKeyLength = null;
        try {
          const parsed = JSON.parse(res.body || '{}');
          fields = Object.keys(parsed);
          const errors = parsed.erros || parsed.Erros || parsed.erro || parsed.Erro || [];
          codes = (Array.isArray(errors) ? errors : [errors]).map(e => e.codigo || e.Codigo).filter(Boolean);
          descriptions = (Array.isArray(errors) ? errors : [errors]).map(e => e.descricao || e.Descricao || e.Complemento || e.complemento).filter(Boolean).map(s => String(s).replace(/[0-9]/g, '#').slice(0, 250));
          expectedLengths = (Array.isArray(errors) ? errors : [errors]).map(e => String(e.descricao || e.Descricao || e.Complemento || e.complemento || '').match(/conter\s+(\d+)\s+números/i)?.[1]).filter(Boolean);
          returnedKeyLength = parsed.chaveAcesso ? String(parsed.chaveAcesso).length : null;
        } catch (_) {}
        console.log(JSON.stringify({ base, method, resource: suffix.split('/')[1], statusCode: res.statusCode, contentType: res.headers['content-type'], fields, errorCodes: codes, descriptions, expectedLengths, returnedKeyLength }));
      } catch (err) {
        console.log(JSON.stringify({ base, method, resource: suffix.split('/')[1], errorCode: err.code || 'REQUEST_FAILED' }));
      }
    }
  }
}
main().catch(err => { console.error('DIAGNOSTIC_FAILED', err.code || err.message); process.exitCode = 1; });
