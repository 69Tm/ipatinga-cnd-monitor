'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const source = fs.readFileSync(path.join(__dirname, '../../../apps-script/Codigo_v3.4.3_patched.gs'), 'utf8');
const context = vm.createContext({ console, PropertiesService: { getScriptProperties: () => ({ getProperty: () => '' }) } });
vm.runInContext(source, context);
context.obterEmailEfetivo_ = () => 'owner@example.com';

function msg(auth, body = 'favor emitir nota fiscal') {
  const raw = `From: services@hic.org.br\r\nAuthentication-Results: mx.google.com; ${auth}\r\n\r\n${body}`;
  return { getFrom: () => 'services@hic.org.br', getSubject: () => '', getPlainBody: () => body,
    getRawContent: () => raw, getHeader: name => name === 'Authentication-Results' ? `mx.google.com; ${auth}` : '' };
}

assert.strictEqual(context.validarRemetenteFiscal_(msg('dmarc=pass header.from=other.example')).valid, false);
assert.strictEqual(context.validarRemetenteFiscal_(msg('dmarc=pass')).valid, false);
assert.strictEqual(context.validarRemetenteFiscal_(msg('dmarc=pass header.from=hic.org.br')).valid, true);
assert.strictEqual(context.validarRemetenteFiscal_(msg('dkim=pass header.d=hic.org.br')).valid, true);
assert.strictEqual(context.validarRemetenteFiscal_(msg('spf=pass smtp.mailfrom=hic.org.br')).valid, true);
assert.strictEqual(context.classificarAcaoMensagemNf_(msg('', 'Favor emitir nota fiscal, mas não emitir até nova autorização.')), 'SUSPENDER');
assert.strictEqual(context.classificarAcaoMensagemNf_(msg('', 'Solicitamos suspender a emissão de nota fiscal.')), 'SUSPENDER');
assert.strictEqual(context.classificarAcaoMensagemNf_(msg('', 'Favor emitir nota fiscal.')), 'EMITIR');
console.log('✓ fiscal sender alignment and suspension checks passed');
