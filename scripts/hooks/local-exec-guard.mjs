// Hook do Claude Code que o Claudio’s Club põe no funcionário de um projeto com execução local proibida (launch.ts, staffSettings), no Bash e no
// PowerShell (matcher `Bash|PowerShell`). Argumentos: o arquivo da política (~/.myco/local-exec-policies.json) e o id do projeto. A política
// é lida a CADA chamada: desligar no meio da conversa vale na hora. Só nega; nunca libera.
// Fail-closed: entrada ilegível, sem nome de ferramenta ou comando que não é texto: "deny". Arquivo estragado: a política vira ligada com a lista padrão.
// A regra (posição de comando, lista, prefixos) está em local-exec-lib.mjs. Residual documentado: o que um script do projeto sobe e os interpretadores.
// No Codex este hook não é registrado (a regra vai no prompt; ver SECURITY.md).

import { readFileSync } from 'node:fs';
import { DEFAULT_COMMANDS, NOTICE, blockedBy, policyOf } from './local-exec-lib.mjs';

const TOOLS = new Set(['Bash', 'PowerShell']);
const [file, projectId] = process.argv.slice(2);

const out = (permissionDecision, reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: `[MyCo] ${reason}` },
});

/** A política agora: arquivo ausente = desligada; ilegível (permissão, disco) ou estragado = ligada com a lista padrão. */
function policy() {
  let text = null;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') return { on: true, commands: DEFAULT_COMMANDS };
  }
  return policyOf(text, projectId);
}

/** Decide a entrada inteira. Lança só em erro inesperado (quem chama responde deny). */
function verdict(raw) {
  const ev = JSON.parse(raw);
  const tool = ev && typeof ev === 'object' ? ev.tool_name : undefined;
  if (typeof tool !== 'string') return out('deny', 'entrada da ferramenta sem nome: bloqueado por segurança.');
  if (!TOOLS.has(tool)) return null;
  const p = policy();
  if (!p.on) return null;
  const cmd = ev.tool_input?.command;
  if (typeof cmd !== 'string') return out('deny', 'comando sem texto: bloqueado por segurança.');
  return blockedBy(cmd, p.commands) ? out('deny', NOTICE) : null;
}

/** Erro inesperado: se a entrada for de outra ferramenta, não responde; se não der para ler, bloqueia. */
function failClosed(raw) {
  try {
    const t = JSON.parse(raw)?.tool_name;
    if (typeof t === 'string' && !TOOLS.has(t)) return null;
  } catch {
    // entrada ilegível: segue para o bloqueio
  }
  return out('deny', 'não deu para conferir o comando do terminal: bloqueado por segurança.');
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('error', () => process.stdout.write(JSON.stringify(out('deny', 'entrada do hook indisponível: bloqueado por segurança.'))));
process.stdin.on('end', () => {
  let res;
  try {
    res = verdict(raw);
  } catch {
    res = failClosed(raw);
  }
  if (res) process.stdout.write(JSON.stringify(res));
});
