# Recuperação de disparo fiscal

O monitor fiscal continua validando remetente, intenção, tomador e dados antes de gravar `Demandas`. Se o GitHub recusar o token do monitor com HTTP 401, o workflow nacional programado pode recolher essa demanda sem acessar o token do Apps Script. O gate leve lê a planilha e encerra quando não encontra trabalho.

A recuperação aceita somente linha de produção com status e erro exatos de falha 401, remetente autorizado, identidade única e itens completos. Preserva progresso por item e usa a engine nacional existente, o ledger e o grupo de concorrência fiscal. A guarda de cancelamento obrigatório continua exigida para testes de `saudesemg@gmail.com`. Falhas ambíguas são reconciliadas; não são tratadas como rejeições determinísticas.

A opção `NATIONAL_DISPATCH_FALLBACK_ENABLED` controla essa recuperação. O intervalo é o agendamento do GitHub Actions, sujeito a atrasos do provedor. O token rejeitado do Apps Script permanece inválido até ser atualizado; quando válido, o disparo imediato continua sendo usado.
