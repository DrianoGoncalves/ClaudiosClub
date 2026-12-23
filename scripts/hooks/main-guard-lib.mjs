// A regra do hook main-guard.mjs: quem trabalha numa cópia git do projeto (a worktree do card ou a do funcionário, `cwd` diferente da pasta do projeto) não edita arquivo da pasta
// PRINCIPAL. A cópia do código que o Club entrega, revisa e mescla é a da worktree: edição na principal deixa o trabalho em duas versões (caso t-54d8d1). Leitura da principal segue livre.
//
// Só olha as ferramentas de edição do Claude (Write, Edit, MultiEdit e NotebookEdit). No Codex a barreira é a sandbox (escrita só na pasta de trabalho, ver sandboxFor em codexArgs.ts) e o
// aviso na entrega; edição só por shell não é vista por nenhum dos dois (limite aceito, ver server/chat/codeEdits.ts).
//
// Fica livre: o que está dentro da cópia (`cwd`), o que está fora da pasta do projeto, `.myco/` (a memória e a ficha dele, em `.myco/staff`) e as outras worktrees do projeto
// (`.claude/worktrees/`; o que for escrito nelas o Club avisa na entrega, ver `editCopy`).

import path from 'node:path';

const TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const WIN = process.platform === 'win32';

/** Caminho para comparar: resolvido e, no Windows, sem diferença de caixa. */
const key = (p) => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));

/** `child` é `parent` ou está dentro dele. */
function inside(child, parent) {
  const rel = path.relative(key(parent), key(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const parts = (rel) => rel.split(/[\\/]+/).filter(Boolean);

/**
 * Onde uma edição de `file` (como o motor a deu: absoluta ou relativa a `cwd`) cai, para quem trabalha na cópia `cwd` do projeto `projectDir`.
 * `null`: tudo certo (dentro da cópia, fora do projeto, em `.myco/`, ou a conversa não está numa cópia: `cwd` é a pasta do projeto).
 * `main`: arquivo da pasta principal (`rel`, com "/"). `other`: dentro de outra worktree do projeto (`worktree`, a pasta dela; `rel` relativo a ela).
 */
export function editCopy(file, cwd, projectDir) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return null;
  if (key(cwd) === key(projectDir)) return null;
  const abs = path.resolve(cwd, file);
  if (inside(abs, cwd) || !inside(abs, projectDir)) return null;
  const rel = parts(path.relative(path.resolve(projectDir), abs));
  if (!rel.length || rel[0].toLowerCase() === '.myco') return null;
  if (rel[0].toLowerCase() === '.claude' && rel[1]?.toLowerCase() === 'worktrees') {
    if (rel.length < 4) return null;
    return { kind: 'other', worktree: path.join(path.resolve(projectDir), '.claude', 'worktrees', rel[2]), rel: rel.slice(3).join('/') };
  }
  return { kind: 'main', rel: rel.join('/') };
}

/** A mensagem da recusa: o caminho equivalente na cópia dele e a saída (nada de worktree própria). */
export function mainDenial(rel, cwd) {
  const there = path.join(cwd, ...rel.split('/'));
  return `[MyCo] Barrado: \`${rel}\` é da pasta principal do projeto. Esta conversa trabalha na cópia git \`${cwd}\`: edite o equivalente em \`${there}\`. Não crie worktree própria nem edite a principal: o executor e o revisor precisam olhar a mesma cópia. Se a base da cópia está velha ou falta algo nela, conte ao gestor como dúvida.`;
}

/**
 * Decide o evento de uma chamada de ferramenta (o JSON que o Claude Code manda no stdin). Devolve a resposta do hook (`deny`) ou null (não responde).
 * `projectPath`: a pasta principal do projeto; `cwd`: a cópia onde a conversa trabalha. Sem uma das duas, não responde.
 */
export function guard(ev, projectPath, cwd) {
  const tool = ev && typeof ev === 'object' ? ev.tool_name : undefined;
  if (typeof tool !== 'string' || !TOOLS.has(tool) || !projectPath || !cwd) return null;
  const input = ev.tool_input && typeof ev.tool_input === 'object' ? ev.tool_input : {};
  const file = tool === 'NotebookEdit' ? input.notebook_path : input.file_path;
  const place = editCopy(file, cwd, projectPath);
  if (place?.kind !== 'main') return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: mainDenial(place.rel, path.resolve(cwd)) } };
}
