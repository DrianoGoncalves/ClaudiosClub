// Hook de PreToolUse que o Claudio’s Club põe em toda conversa de funcionário que trabalha numa cópia git (worktree do card ou da ficha), em Write, Edit, MultiEdit e NotebookEdit
// (launch.ts, staffSettings, matcher `Write|Edit|MultiEdit|NotebookEdit`): edição em arquivo da pasta principal do projeto é barrada, com o caminho equivalente na cópia dele.
// A regra (o que barra, o que fica livre) está em main-guard-lib.mjs; aqui só a entrada e a saída.
//   uso: node main-guard.mjs <pasta principal do projeto> <pasta da cópia onde a conversa trabalha>
// Lê o evento em JSON no stdin e responde em JSON no stdout. Só nega; nunca libera.
// Higiene de fluxo, não segurança (como o memory-guard.mjs): erro inesperado NÃO bloqueia (não responde), para um defeito aqui não travar a edição de todo arquivo; o aviso da entrega pega o que passar.

import { guard } from './main-guard-lib.mjs';

const [projectPath, cwd] = process.argv.slice(2);

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('error', () => {});
process.stdin.on('end', () => {
  let res = null;
  try {
    res = guard(JSON.parse(raw), projectPath, cwd);
  } catch {
    // erro inesperado: não bloqueia (ver o topo)
  }
  if (res) process.stdout.write(JSON.stringify(res));
});
