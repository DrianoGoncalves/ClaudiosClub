// A regra do hook git-guard.mjs: git que descarta mudança não commitada, ou move o HEAD por cima dela, é barrado no checkout PRINCIPAL do projeto
// (o incidente de 21/11: um `git reset --hard` de uma conversa apagou o trabalho não commitado de outras tarefas). Leitura do texto do comando
// (Bash ou PowerShell), sem rodar nada do comando; só `git rev-parse|config` para saber em que repositório ele cai.
//
// O que é o checkout principal: o `--absolute-git-dir` da pasta onde o comando roda é o do projeto, ou a árvore de trabalho que ele escreve (`--work-tree`,
// ou a própria pasta quando `--git-dir`/GIT_DIR é dado) é a dele. `--git-dir` e `--work-tree` relativos contam a partir da pasta de depois dos `-C`. A worktree própria de um funcionário
// (`<projeto>/.claude/worktrees/...`, git-dir em `.git/worktrees/...`) e qualquer outro repositório (um temporário de teste) têm outro git-dir: liberados.
// Projeto que não é repositório git: libera tudo (não há o que proteger). Pasta que o texto não deixa resolver (`$x`, `%x%`, curinga): barra.
//
// Segunda regra (t-3677c0), em qualquer repositório e não só no principal: `git worktree add|move` só com destino dentro de
// `<raiz do repositório>/.claude/worktrees/` (a pasta que o Club conhece, limpa e mescla); worktree ao lado do projeto (`..\MyCo-x`) escapa do controle dele.
// O destino se resolve a partir da pasta do comando (com os `-C`), e a raiz é a do repositório principal (o pai do `.git` comum).
//
// Não é barreira completa: string montada (`$g='git'; & $g reset --hard`), interpretador (python, node) e script escapam. É residual documentado
// (ver o relatório da t-0ccbff): o hook pega a forma direta e as variantes óbvias (caminho até o git, `-C`, encadeamento, bash -c, cmd /c,
// powershell -Command e -enc, env, xargs, Start-Process, alias do git).
//
// Terceira regra (t-4061e1), em qualquer repositório e antes de onde o git cai: publicar no GitHub é do MCP myco-git (trava de .github/).
// Barra `git push` e `send-pack` em qualquer forma; `gh` que escreve ou mostra o token (lista de leitura, o resto barrado); e o que mexe nas refs
// remotas ou na configuração de remoto (update-ref, symbolic-ref, branch -r com escrita, fetch que grava refs/remotes de outro remoto que não o origin,
// remote set-head/add/set-url/rename/remove, config remote.*/url.* e `-c remote.*`), porque a trava do MCP lê essas refs.
//
// Quarta regra (f-a6adc1), em qualquer repositório: a credencial do dono não sai pelo terminal. Barra `git credential*` (fill, get, approve, o helper
// `credential-manager`), e o mesmo com hífen (`git-push`, `git-send-pack`, `git-subtree`… são `git <sub>`); e a variável que troca a credencial ou o SSH do git
// ou do gh (GIT_SSH_COMMAND, GIT_ASKPASS, GIT_CONFIG_*, GH_TOKEN…) quando o comando roda git ou gh. O ambiente do agente já vem sem elas (server/auth.ts,
// agentGitEnv): isto barra a tentativa de trazê-las de volta na linha.
//
// Chave "publicar pelo terminal" (t-f0c4af): a ficha que o dono marca (`canPublish`, só pela tela) roda o hook com `--publish` (`guard(ev, projeto, { publish: true })`).
// A terceira regra então libera `git push origin <branch>` e `gh pr create` (e o gh de leitura, que já passava), e só eles. Continua barrado: push com force
// (-f, --force*, +refspec), para main/master, apagar branch remoto (--delete, -d, :dst, --prune, --mirror), --all/--tags, remoto que não é o `origin`, push sem
// branch explícito, `gh pr merge`, o gh que mostra o token e o que escreve; as outras regras não mudam. Mudança em `.github/` (workflow roda com os secrets) em relação a
// refs/remotes/origin/main|master é do dono, como no MCP: sem base ou com falha do git, barra. `gh pr create` empurra o branch atual sozinho: mesmas checagens.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOOLS = new Set(['Bash', 'PowerShell']);
const MAX_DEPTH = 5;
const GIT_TIMEOUT_MS = 4000;
const WAY = 'Peça ao usuário para rodar ou use uma worktree própria (git worktree add .claude/worktrees/<nome>).';

const out = (permissionDecision, reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: `[MyCo] ${reason}` },
});

/** A mensagem da recusa: o que foi barrado, por quê e a saída. */
function denial(hit) {
  const what = `"${hit.label}"`;
  if (hit.where === 'worktree') {
    const dir = hit.root ? `${hit.root.replace(/\\/g, '/')}/.claude/worktrees/` : '<raiz do repositório>/.claude/worktrees/';
    const why =
      hit.why === 'unresolved' ? 'o destino não deu para resolver (variável ou curinga; use o caminho literal)'
      : hit.why === 'error' ? 'não deu para conferir a raiz do repositório'
      : 'o destino fica fora de .claude/worktrees/ do repositório';
    return `Barrado: ${what}: ${why}. Worktree solta ao lado do projeto escapa do controle do Claudio’s Club. Crie dentro de ${dir} (ex.: git worktree add .claude/worktrees/<nome>, a partir da raiz).`;
  }
  if (hit.where === 'publish') {
    return `Barrado: ${what}: push e PR só pelo MCP myco-git (git_push / git_pr_criar). O terminal dos agentes não publica no GitHub nem mostra o token do gh.`;
  }
  if (hit.where === 'publishkey') {
    return `Barrado: ${what}: ${hit.why}. A ficha tem a chave de publicar pelo terminal, mas só para branch de trabalho (git push origin <branch>) e gh pr create; o resto é do dono ou do MCP myco-git.`;
  }
  if (hit.where === 'remoteref') {
    return `Barrado: ${what}: as refs remotas e a configuração de remoto são do Claudio’s Club (a trava do MCP lê delas). Quem atualiza as refs é o Claudio’s Club: o terminal do agente não tem a credencial de rede, então o fetch de repositório privado não funciona aqui.`;
  }
  if (hit.where === 'credential') {
    return `Barrado: ${what}: a credencial do Git e do gh é do dono e não sai pelo terminal dos agentes (o git credential devolve o token em texto). Commit, push e PR pelo MCP myco-git.`;
  }
  const risk = 'No checkout principal ele descarta o trabalho não commitado de outras conversas.';
  if (hit.where === 'unresolved') return `Barrado: ${what} numa pasta que não deu para resolver (variável ou curinga; use o caminho literal). ${risk} ${WAY}`;
  if (hit.where === 'error') return `Barrado: ${what}: não deu para conferir em que repositório ele roda (o git não respondeu ou o projeto não foi informado). ${risk} ${WAY}`;
  return `Barrado: ${what} no checkout principal do projeto: descarta o trabalho não commitado de outras conversas. ${WAY}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Texto do comando
// ---------------------------------------------------------------------------------------------------------------------------------

/** Separadores de comando, fora de aspas: quebra de linha, `;`, `&`, `|` (e os duplos), a crase e o que abre ou fecha um grupo. */
const SEPARATORS = new Set([';', '&', '|', '\n', '\r', '(', ')', '{', '}', '`']);

/** Tira o corpo de heredoc (`<<EOF`) e de here-string do PowerShell (`@' ... '@`): é texto, não comando (mensagem de commit). */
function stripLiteralBlocks(text) {
  const out = [];
  let end = null;
  for (const line of text.split(/\r?\n/)) {
    if (end !== null) {
      if (end.ps ? line.trimStart().startsWith(end.token) : line.trim() === end.token) end = null;
      continue;
    }
    out.push(line);
    const ps = /@(['"])\s*$/.exec(line);
    const heredoc = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(line);
    if (ps) end = { ps: true, token: `${ps[1]}@` };
    else if (heredoc) end = { ps: false, token: heredoc[2] };
  }
  return out.join('\n');
}

/**
 * O texto em itens, em ordem: palavras de um comando (array), `(` e `)` (para o `cd` de um subshell não vazar) e `{ sub }` (o `$(...)` ou crase
 * dentro de aspa dupla, que roda). Aspas simples e duplas agrupam (e saem); `\` não é escape (caminho do Windows).
 */
function commands(text) {
  const items = [];
  let words = [];
  let word = '';
  let has = false;
  let quote = '';
  let raw = '';
  const endWord = () => {
    if (has) words.push(word);
    word = '';
    has = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) items.push(words);
    words = [];
  };
  // A continuação de linha (crase no PowerShell, barra no bash) junta as linhas.
  for (const ch of stripLiteralBlocks(text).replace(/(?:`|\\)\r?\n/g, ' ')) {
    if (quote) {
      if (ch === quote) {
        if (quote === '"') for (const m of raw.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) items.push({ sub: m[1] ?? m[2] });
        quote = '';
        raw = '';
      } else {
        word += ch;
        raw += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (SEPARATORS.has(ch)) {
      // `2>&1`, `>&2`, `*>&1`: o `&` é de redirecionamento, não separa comando.
      if (ch === '&' && /(?:^|\D)\d*\*?>$/.test(word)) word += ch;
      else {
        endCommand();
        if (ch === '(' || ch === ')') items.push(ch);
      }
    } else if (/\s/.test(ch)) endWord();
    else {
      word += ch;
      has = true;
    }
  }
  endCommand();
  return items;
}

/** O nome do programa: depois da última barra, minúsculo, sem extensão de executável. */
const nameOf = (w) =>
  String(w)
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com|ps1)$/, '');

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Prefixos que só repassam o comando (e as palavras de controle do shell que vêm antes dele). */
const PASS_THROUGH = new Set(['time', 'call', 'command', 'exec', 'nohup', 'env', 'sudo', 'doas', 'builtin', 'xargs', 'nice', 'export', 'set', 'then', 'else', 'elif', 'do', 'if', 'while', 'until', '!']);
/** Flags desses prefixos que levam um valor na palavra seguinte (`env -u NOME`, `xargs -n 1`). */
const PASS_VALUE_FLAGS = new Set(['-u', '-g', '-n', '-I', '-P', '-L', '-E', '-a', '-d']);
const CD = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd', 'push-location']);
const PUSH = new Set(['pushd', 'push-location']);
const POP = new Set(['popd', 'pop-location']);
const SH = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);
const PS = new Set(['powershell', 'pwsh']);
const EVAL = new Set(['eval', 'iex', 'invoke-expression']);
const START = new Set(['start-process', 'saps', 'start']);
/** Parâmetros do PowerShell que levam um valor: não são do git. */
const PS_VALUE_FLAGS = new Set(['-executionpolicy', '-ep', '-workingdirectory', '-wd', '-windowstyle', '-w', '-verb', '-configurationname', '-inputformat', '-outputformat', '-version']);
const PS_COMMAND = /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i;
const PS_ENCODED = /^-e(n(c(o(d(e(d(c(o(m(m(a(n(d)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;
const B64 = /^[A-Za-z0-9+/=]{16,}$/;
/** Dá para o comando ser um PowerShell com texto codificado: sem isso e sem a palavra `git`, o hook nem lê o comando. */
export const MAY_BE_GIT = /git|\bgh\b|(?:^|\s)[-/]e[a-z]*\s+[A-Za-z0-9+/=]{16,}/i;

// ---------------------------------------------------------------------------------------------------------------------------------
// Pasta e repositório
// ---------------------------------------------------------------------------------------------------------------------------------

/** Pasta que o texto não deixa resolver (variável, curinga). */
const UNRESOLVED = null;

/** `p` a partir de `base`; null quando o texto tem variável (`$x`, `%x%`), curinga ou `~usuario`. */
function resolveDir(base, p) {
  if (base === UNRESOLVED || typeof p !== 'string') return UNRESOLVED;
  if (/[$%*?[]/.test(p) || /^~[^/\\]/.test(p)) return UNRESOLVED;
  let target = p;
  if (target === '~' || /^~[/\\]/.test(target)) target = path.join(os.homedir(), target.slice(1));
  // Git Bash no Windows: /c/Users/x é C:/Users/x.
  if (process.platform === 'win32') target = target.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
  return path.resolve(base, target);
}

/** O caminho comparável: real quando existe, barras normais e, no Windows, minúsculo. */
function norm(p) {
  let r = p;
  try {
    r = realpathSync.native(p);
  } catch {
    // não existe: compara como veio
  }
  r = path.resolve(r).replace(/\\/g, '/');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** O ambiente do git do hook: o que o git lê de variável não pode vir do nosso (o `-C`, `--git-dir` e `--work-tree` vão explícitos). */
function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  // O token da extensão do Chrome não vai ao git (que pode rodar comandos de configuração).
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'PLAYWRIGHT_MCP_EXTENSION_TOKEN']) delete env[k];
  return env;
}

function spawnGit(args) {
  return spawnSync('git', args, { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, env: gitEnv() });
}

/** Roda um git no lugar efetivo: a pasta (`-C` já aplicados) e o `--git-dir` e o `--work-tree` do comando, já absolutos (ver `effective`). */
function runGit(eff, args) {
  return spawnGit(['-C', eff.dir, ...(eff.gitDir ? ['--git-dir', eff.gitDir] : []), ...(eff.workTree ? ['--work-tree', eff.workTree] : []), ...args]);
}

/** O git-dir (comparável) que um `rev-parse --absolute-git-dir` dá, null se não é repositório, 'error' se o git não respondeu. */
function gitDirOf(args) {
  // O hook é um processo por chamada, então a memória vale uma chamada (nos testes, o processo todo: os repositórios não mudam de git-dir).
  const key = JSON.stringify(args);
  let got = GITDIR_MEMO.get(key);
  if (got === undefined) {
    const r = spawnGit([...args, 'rev-parse', '--absolute-git-dir']);
    got = r.error ? 'error' : r.status !== 0 ? null : norm(String(r.stdout).trim());
    if (got !== 'error') GITDIR_MEMO.set(key, got);
  }
  return got;
}

/**
 * Onde o git do comando cai: 'main' (o checkout principal do projeto), 'other' (worktree própria, outro repositório, pasta que não é repositório,
 * projeto sem git), 'unresolved' (a pasta não se resolve) ou 'error' (o git não respondeu a tempo ou o hook não sabe qual é o projeto).
 * São dois lugares, e basta um ser o principal: o repositório que o git usa (o `--git-dir`, ou o achado a partir da pasta) e a árvore de trabalho que
 * ele escreve (o `--work-tree`; sem ele, com `--git-dir`/GIT_DIR dado, a própria pasta). `git --work-tree=<principal> reset --hard` numa pasta de outro
 * repositório não toca no índice do principal, mas reescreve os arquivos dele.
 */
function whereIs(eff, project) {
  const pg = project.gitDir();
  if (pg === 'error') return 'error';
  if (pg === null) return 'other';
  if (eff.dir === UNRESOLVED) return 'unresolved';
  const tree = eff.workTree ?? (eff.gitDir ? eff.dir : undefined);
  const probes = [
    ['-C', eff.dir, ...(eff.gitDir ? ['--git-dir', eff.gitDir] : []), ...(eff.workTree ? ['--work-tree', eff.workTree] : [])],
    ...(tree === undefined ? [] : [['-C', tree]]),
  ];
  let error = false;
  for (const probe of probes) {
    const got = gitDirOf(probe);
    if (got === 'error') error = true;
    else if (got === pg) return 'main';
  }
  return error ? 'error' : 'other';
}
const GITDIR_MEMO = new Map();
const PROJECT_MEMO = new Map();

/** O projeto: `gitDir()` é o git-dir dele (comparável), null se não é repositório (ou o git não existe), 'error' sem caminho do projeto. */
function projectOf(projectPath) {
  return {
    gitDir() {
      if (typeof projectPath !== 'string' || projectPath === '') return 'error';
      if (!PROJECT_MEMO.has(projectPath)) {
        const r = spawnGit(['-C', projectPath, 'rev-parse', '--absolute-git-dir']);
        if (r.error) return 'error';
        PROJECT_MEMO.set(projectPath, r.status !== 0 ? null : norm(String(r.stdout).trim()));
      }
      return PROJECT_MEMO.get(projectPath);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// O que cada subcomando do git descarta
// ---------------------------------------------------------------------------------------------------------------------------------

const BLOCK = { block: true };

/** `a` é a forma (também abreviada, como o git aceita) da opção longa `name`. */
const longIs = (a, name) => a.startsWith('--') && a.length > 2 && name.startsWith(a.slice(2).split('=')[0]);
const head = (args) => {
  const i = args.indexOf('--');
  return i === -1 ? args : args.slice(0, i);
};
/** As letras de um grupo de flags curtas (`-fd`) até uma que leva valor (`-bnome`); `next`: o valor é a palavra seguinte. */
function cluster(a, valueLetters) {
  const letters = new Set();
  let next = false;
  for (let k = 1; k < a.length; k++) {
    if (valueLetters.includes(a[k])) {
      next = k === a.length - 1;
      break;
    }
    letters.add(a[k]);
  }
  return { letters, next };
}
const isCluster = (a) => /^-[A-Za-z]/.test(a);

function classifyCheckout(rest) {
  const dd = rest.indexOf('--');
  const opts = dd === -1 ? rest : rest.slice(0, dd);
  let creating = false;
  const pos = [];
  for (let i = 0; i < opts.length; i++) {
    const a = opts[i];
    if (a === '-') pos.push(a); // o branch anterior
    else if (a.startsWith('--')) {
      if (longIs(a, 'force') || longIs(a, 'patch') || longIs(a, 'ours') || longIs(a, 'theirs')) return BLOCK;
      const valued = ['orphan', 'conflict', 'pathspec-from-file'].find((n) => longIs(a, n));
      if (valued === 'orphan') creating = true;
      if (valued && !a.includes('=')) i++;
    } else if (isCluster(a)) {
      const { letters, next } = cluster(a, 'bB');
      if (letters.has('f') || letters.has('p')) return BLOCK;
      if (/[bB]/.test(a)) creating = true;
      if (next) i++;
    } else pos.push(a);
  }
  if (dd !== -1) return BLOCK; // `checkout [<ref>] -- <caminho>` (o `--` sozinho também: `xargs -I{} git checkout -- {}` perde o caminho no corte do `{}`)
  if (creating || pos.length === 0) return null; // `checkout -b nome [<início>]`
  if (pos.length > 1) return BLOCK; // `checkout <ref> <caminho>`
  const a = pos[0];
  if (a === '-') return null;
  if (/^[.:]|[*?[]/.test(a)) return BLOCK; // `.`, `./x`, `:/`, glob: caminho
  return { ref: a }; // um argumento só: branch/tag/commit (troca de branch) ou caminho; o git diz qual
}

function classifySwitch(rest) {
  for (const a of head(rest)) {
    if (a.startsWith('--')) {
      if (longIs(a, 'force') || longIs(a, 'discard-changes')) return BLOCK;
    } else if (isCluster(a) && cluster(a, 'cC').letters.has('f')) return BLOCK;
  }
  return null;
}

function classifyRestore(rest) {
  let staged = false;
  let worktree = false;
  const opts = head(rest);
  for (let i = 0; i < opts.length; i++) {
    const a = opts[i];
    if (a.startsWith('--')) {
      if (longIs(a, 'staged')) staged = true;
      else if (longIs(a, 'worktree')) worktree = true;
      else if (longIs(a, 'source') && !a.includes('=')) i++;
    } else if (isCluster(a)) {
      const { letters, next } = cluster(a, 's');
      if (letters.has('S')) staged = true;
      if (letters.has('W')) worktree = true;
      if (next) i++;
    }
  }
  return staged && !worktree ? null : BLOCK; // sem `--staged`, restaura a árvore de trabalho
}

function classifyClean(rest) {
  for (const a of head(rest)) {
    if (a.startsWith('--') ? longIs(a, 'dry-run') : isCluster(a) && cluster(a, 'e').letters.has('n')) return null;
  }
  return BLOCK;
}

function classifyStash(rest) {
  let action;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') break;
    if (a.startsWith('-')) {
      if (a === '-m' || (longIs(a, 'message') && !a.includes('='))) i++;
      continue;
    }
    action = a;
    break;
  }
  if (action === undefined) return BLOCK; // `git stash` sozinho é `push`
  return ['list', 'show', 'store'].includes(action) ? null : BLOCK;
}

function classifyRm(rest) {
  for (const a of head(rest)) {
    if (a.startsWith('--') ? longIs(a, 'cached') || longIs(a, 'dry-run') : isCluster(a) && cluster(a, '').letters.has('n')) return null;
  }
  return BLOCK;
}

/**
 * O destino (texto) de `git worktree add|move`, ou undefined (outro subcomando, ou sem destino: o git recusa sozinho). `add`: o 1º argumento sem
 * opção (`-b`/`-B`/`--reason` levam valor; depois de `--` tudo é caminho). `move`: o 2º (o 1º é a worktree).
 */
function worktreeTarget(rest) {
  const action = rest[0];
  if (action !== 'add' && action !== 'move') return undefined;
  const pos = [];
  let literal = false;
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i];
    if (literal || !a.startsWith('-') || a === '-') pos.push(a);
    else if (a === '--') literal = true;
    else if (a.startsWith('--')) {
      if (action === 'add' && longIs(a, 'reason') && !a.includes('=')) i++;
    } else {
      const { next } = cluster(a, action === 'add' ? 'bB' : '');
      if (next) i++;
    }
  }
  return pos[action === 'add' ? 0 : 1];
}

/** Como `norm`, mas para um caminho que ainda não existe: resolve o ancestral mais próximo que existe (junção, nome curto) e junta o resto. */
function normNew(p) {
  let base = path.resolve(p);
  const rest = [];
  while (!existsSync(base)) {
    const up = path.dirname(base);
    if (up === base) break;
    rest.unshift(path.basename(base));
    base = up;
  }
  return norm(path.join(base, ...rest));
}

/**
 * `git worktree add|move` só vale dentro de `<raiz do repositório>/.claude/worktrees/` (a pasta que o Club conhece e limpa). Devolve a recusa
 * (`{ label, where: 'worktree', ... }`) ou null. A raiz é a do repositório principal (o pai do `.git` comum), mesmo quando o comando roda numa worktree.
 */
function checkWorktree(g, st, rest) {
  const target = worktreeTarget(rest);
  if (target === undefined) return null;
  const hit = (why, root) => ({ label: label('worktree', rest), where: 'worktree', why, root });
  const eff = effective(g, st);
  if (eff.dir === UNRESOLVED) return hit('unresolved');
  const dest = resolveDir(eff.dir, target);
  if (dest === UNRESOLVED) return hit('unresolved');
  const r = runGit(eff, ['rev-parse', '--git-common-dir']);
  if (r.error) return hit('error');
  if (r.status !== 0) return null; // não é repositório: o git recusa o comando
  const common = path.resolve(eff.dir, String(r.stdout).trim());
  if (path.basename(common) !== '.git') return hit('error');
  const root = path.dirname(common);
  const allowed = normNew(path.join(root, '.claude', 'worktrees'));
  const to = normNew(dest);
  return to.startsWith(`${allowed}/`) ? null : hit('outside', root);
}

function classifyReset(rest) {
  return head(rest).some((a) => ['hard', 'merge', 'keep'].some((n) => longIs(a, n))) ? BLOCK : null;
}

/** `checkout-index -f` sobrescreve o arquivo que existe (sem `-f` o git recusa). */
function classifyCheckoutIndex(rest) {
  return head(rest).some((a) => (a.startsWith('--') ? longIs(a, 'force') : isCluster(a) && cluster(a, '').letters.has('f'))) ? BLOCK : null;
}

/** `read-tree -u` atualiza a árvore de trabalho para a árvore lida (sem `-u`, só o índice). */
function classifyReadTree(rest) {
  return head(rest).some((a) => !a.startsWith('--') && isCluster(a) && cluster(a, '').letters.has('u')) ? BLOCK : null;
}

const CLASSIFY = {
  reset: classifyReset, checkout: classifyCheckout, restore: classifyRestore, clean: classifyClean, stash: classifyStash, switch: classifySwitch, rm: classifyRm,
  'checkout-index': classifyCheckoutIndex, 'read-tree': classifyReadTree,
};

/** Subcomandos que o git não deixa um alias esconder: nem vale perguntar se há alias com esse nome. */
const BUILTIN = new Set([
  ...Object.keys(CLASSIFY),
  'add', 'am', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'cat-file', 'check-ignore', 'cherry', 'cherry-pick', 'clone', 'commit', 'config', 'count-objects', 'describe',
  'diff', 'diff-index', 'diff-tree', 'difftool', 'fetch', 'for-each-ref', 'format-patch', 'fsck', 'gc', 'grep', 'hash-object', 'help', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree',
  'maintenance', 'merge', 'merge-base', 'mergetool', 'mv', 'notes', 'pull', 'push', 'range-diff', 'rebase', 'reflog', 'remote', 'repack', 'replace', 'rev-list', 'rev-parse', 'revert',
  'shortlog', 'show', 'show-ref', 'sparse-checkout', 'status', 'submodule', 'symbolic-ref', 'tag', 'update-index', 'update-ref', 'version', 'whatchanged', 'worktree',
]);

// ---------------------------------------------------------------------------------------------------------------------------------
// O comando, segmento a segmento
// ---------------------------------------------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------------------------------------------
// Publicar e mexer nas refs remotas (terceira regra): não depende de onde o git cai
// ---------------------------------------------------------------------------------------------------------------------------------

const REMOTE_CONFIG = /^(remote|url)\./i;
const CRED_KEY = /^credential(\.|=|$)/i;
// include.path e includeIf.<condição>.path trazem outro arquivo de config: o [credential] dele religa o helper (f-775f74).
const INCLUDE_KEY = /^(include|includeIf\..+)\.path(=|$)/i;
const ALIAS_KEY = /^alias\./i;
// Alias que grava credencial ou include: o git roda o valor depois (o resolvido passa pelo mesmo teste, no gitCommand).
const ALIAS_VALUE = /credential\.|include/i;

/**
 * `-c`, `--config-env` ou `git config` que põe `credential.*` ou `include.path` (o helper), grava alias com eles, ou edita a config
 * (`--edit`/`-e`): o reset do ambiente do agente não vale depois dessa linha (R1). Leitura (`--get`, `--list`) passa.
 */
function setsCredential(sub, rest, pre) {
  const bad = (k) => CRED_KEY.test(k) || INCLUDE_KEY.test(k);
  for (let i = 0; i < pre.length; i++) {
    const a = pre[i];
    if ((a === '-c' || a === '--config-env') && bad(pre[i + 1] ?? '')) return true;
    if (a.startsWith('--config-env=') && bad(a.slice('--config-env='.length))) return true;
  }
  if (sub !== 'config') return false;
  if (rest.some((a) => !a.startsWith('-') && CRED_KEY.test(a))) return true;
  if (rest.some((a) => a === '-e' || longIs(a, 'edit') || (isCluster(a) && cluster(a, '').letters.has('e')))) return true;
  const pos = rest.filter((a) => !a.startsWith('-'));
  // `git config edit [<arquivo>]` (subcomando do git 2.46+) abre a config no editor: o mesmo que `--edit` (R1 de f-775f74).
  if (pos.includes('edit')) return true;
  const writes = pos.length >= 2 || head(rest).some((a) => /^--(add|unset|unset-all|replace-all|rename-section|remove-section)/.test(a));
  if (writes && pos.some((a) => INCLUDE_KEY.test(a))) return true;
  const at = rest.findIndex((a) => ALIAS_KEY.test(a));
  return at !== -1 && rest.slice(at + 1).some((a) => ALIAS_VALUE.test(a));
}

/** Escrita em refs/remotes, no HEAD remoto ou na configuração de remoto (`git remote`, `git config remote.*`, `-c remote.*`). */
function writesRemote(sub, rest, pre) {
  for (let i = 0; i < pre.length - 1; i++) if (pre[i] === '-c' && REMOTE_CONFIG.test(pre[i + 1])) return true;
  if (sub === 'update-ref') return rest.includes('--stdin') || rest.some((a) => a.includes('refs/remotes'));
  if (sub === 'symbolic-ref') return rest.some((a) => a.includes('refs/remotes'));
  if (sub === 'remote') return ['set-head', 'add', 'set-url', 'rename', 'remove', 'rm'].includes(rest[0]);
  if (sub === 'config') {
    const keys = rest.filter((a) => !a.startsWith('-'));
    const writeFlag = head(rest).some((a) => /^--(add|unset|unset-all|replace-all|rename-section|remove-section)/.test(a));
    return keys.some((k) => REMOTE_CONFIG.test(k)) && (keys.length >= 2 || writeFlag);
  }
  if (sub === 'branch') {
    const opts = head(rest);
    const remotes = opts.some((a) => longIs(a, 'remotes') || (isCluster(a) && cluster(a, '').letters.has('r')));
    const writes = opts.some((a) => (a.startsWith('--') ? ['delete', 'move', 'copy', 'force'].some((n) => longIs(a, n)) : isCluster(a) && /[dDmMcCf]/.test(a)));
    return remotes && writes;
  }
  if (sub === 'fetch') {
    // `git fetch . HEAD:refs/remotes/origin/x` grava uma ref remota a partir de um commit local: só o origin (o dado dele) pode gravar.
    const pos = rest.filter((a) => !a.startsWith('-'));
    return pos.slice(1).some((a) => a.includes(':refs/remotes/')) && pos[0] !== 'origin';
  }
  return false;
}

/** O rótulo curto de um `gh` (só os dois primeiros argumentos de posição: sem valor de flag, que pode ter segredo). */
const ghLabel = (pos) => ['gh', ...pos.slice(0, 2)].join(' ').slice(0, 60);
/** `gh` que escreve no GitHub ou mostra o token: lista de leitura (o que não está nela é barrado). */
const GH_READ = { run: ['list', 'view', 'watch'], pr: ['list', 'view', 'status', 'diff', 'checks'], issue: ['list', 'view', 'status'], release: ['list', 'view'], repo: ['view'], workflow: ['list', 'view'] };
const GH_VALUE = new Set(['-R', '--repo', '--hostname', '-X', '--method']);

/** `gh api`: GET passa; sem método, com campo (`-f`, `-F`, `--field`, `--raw-field`, `--input`) o gh manda POST. */
function apiWrites(args) {
  let method;
  let body = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-X' || a === '--method') method = String(args[++i] ?? '').toUpperCase();
    else if (/^-X./.test(a)) method = a.slice(2).toUpperCase();
    else if (/^--method=/i.test(a)) method = a.slice('--method='.length).toUpperCase();
    else if (/^-[fF]/.test(a)) body = true;
    else if (/^--(field|raw-field|input)(=|$)/.test(a)) body = true;
  }
  return method === undefined ? body : method !== 'GET';
}

/** As palavras de posição de um `gh` (sem as opções e o valor das que o têm). */
function ghPositional(args) {
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (GH_VALUE.has(a)) i++;
    else if (!a.startsWith('-')) pos.push(a);
  }
  return pos;
}

/** O rótulo do `gh` que publica ou mostra o token, ou null. */
function ghHit(args) {
  const pos = ghPositional(args);
  const [cmd, sub] = pos;
  if (cmd === undefined || cmd === 'help' || cmd === 'version') return null;
  if (cmd === 'api') return apiWrites(args) ? ghLabel(pos) : null;
  if (cmd === 'auth') return sub === 'status' && !args.some((a) => a === '-t' || a === '--show-token') ? null : ghLabel(pos);
  return GH_READ[cmd]?.includes(sub) ? null : ghLabel(pos);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Chave de publicar pelo terminal (`st.publish`): o que passa e o que segue barrado
// ---------------------------------------------------------------------------------------------------------------------------------

const PROTECTED_BRANCH = /^(main|master)$/i;
/** Opções do `git push` que a chave não libera: force, apagar, empurrar tudo ou tags, outro repositório e programa no remoto. */
const PUSH_DENIED_LONG = ['force', 'force-with-lease', 'force-if-includes', 'delete', 'prune', 'mirror', 'all', 'tags', 'follow-tags', 'repo', 'receive-pack', 'exec'];
const NO_FORCE = 'push com force não é liberado';
const NO_DELETE = 'apagar branch remoto não é liberado';
/** Texto que o hook não consegue resolver (variável, curinga, espaço) ou que é opção: não vale como nome de branch. */
const UNSAFE_REF = /[$%`*?[\s]/;

/** O branch atual (`HEAD`) da pasta do comando, ou null (HEAD solto, fora de repositório, git sem resposta). */
function currentBranch(eff) {
  const r = runGit(eff, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.error || r.status !== 0 ? null : String(r.stdout).trim() || null;
}

/** O motivo de a chave não liberar o push do `src` por mudar `.github/` em relação à base remota (origin/main ou origin/master), ou null. Falha do git ou sem base: barra. */
function githubDirProblem(eff, src) {
  let base;
  for (const b of ['main', 'master']) {
    const r = runGit(eff, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}^{commit}`]);
    if (!r.error && r.status === 0) {
      base = `refs/remotes/origin/${b}`;
      break;
    }
  }
  if (!base) return 'não achei origin/main nem origin/master para conferir se .github/ muda (o Claudio’s Club atualiza essas refs)';
  const r = runGit(eff, ['diff', '--name-only', '--no-renames', `${base}...${src}`, '--', '.github']);
  if (r.error || r.status !== 0) return 'não deu para conferir se .github/ muda';
  return String(r.stdout).trim() ? 'o push muda .github/ (workflow roda com os secrets do repositório): mudança em .github/ é só do dono' : null;
}

/** O motivo de a chave não liberar este `git push`, ou null (é `git push origin <branch>` de um branch de trabalho, sem force nem apagar, sem mudar `.github/`). */
function pushProblem(g, st) {
  const eff = effective(g, st);
  if (eff.dir === UNRESOLVED) return 'a pasta do comando não deu para resolver (variável ou curinga; use o caminho literal)';
  const pos = [];
  let literal = false;
  for (let i = 0; i < g.rest.length; i++) {
    const a = g.rest[i];
    if (literal || !a.startsWith('-') || a === '-') pos.push(a);
    else if (a === '--') literal = true;
    else if (a.startsWith('--')) {
      const denied = PUSH_DENIED_LONG.find((n) => longIs(a, n));
      if (denied) return /force/.test(denied) ? NO_FORCE : /^(delete|prune|mirror)$/.test(denied) ? NO_DELETE : `a opção ${a.split('=')[0]} não é liberada`;
      if (longIs(a, 'push-option') && !a.includes('=')) i++;
    } else {
      const { letters, next } = cluster(a, 'o');
      if (letters.has('f')) return NO_FORCE;
      if (letters.has('d')) return NO_DELETE;
      if (next) i++;
    }
  }
  const [remote, ...specs] = pos;
  if (remote !== 'origin') return 'só o remoto "origin" é liberado (git push origin <branch>)';
  if (!specs.length) return 'informe o branch: git push origin <branch>';
  for (const spec of specs) {
    if (spec.startsWith('+')) return NO_FORCE;
    if (UNSAFE_REF.test(spec) || spec.startsWith('-')) return `o refspec "${spec.slice(0, 40)}" não deu para conferir (variável, curinga ou opção)`;
    const at = spec.indexOf(':');
    let src = at === -1 ? spec : spec.slice(0, at);
    let dst = at === -1 ? spec : spec.slice(at + 1);
    if (src === '') return NO_DELETE;
    if (dst === '') return `o refspec "${spec.slice(0, 40)}" não tem destino`;
    if (at === -1 && (spec === 'HEAD' || spec === '@')) {
      src = 'HEAD';
      dst = currentBranch(eff) ?? '';
      if (!dst) return 'o branch atual não foi identificado (HEAD solto?): informe git push origin <branch>';
    } else if (dst === 'HEAD' || dst === '@') return 'o destino HEAD não é liberado: informe o nome do branch';
    else if (at === -1) src = `refs/heads/${src}`; // só branch local (tag e SHA não passam na conferência de `.github/`)
    const name = dst.replace(/^refs\/heads\//, '').replace(/^heads\//, '');
    if (name.startsWith('refs/')) return 'só branch (refs/heads/...) é liberado: tag e outras refs não';
    if (PROTECTED_BRANCH.test(name)) return `push para ${name} é só do dono (abra uma PR)`;
    const gh = githubDirProblem(eff, src);
    if (gh) return gh;
  }
  return null;
}

/** O motivo de a chave não liberar este `gh pr create` (ele empurra o branch atual sozinho), ou null. */
function prCreateProblem(args, st) {
  if (st.dir === UNRESOLVED) return 'a pasta do comando não deu para resolver (variável ou curinga; use o caminho literal)';
  let head;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--head' || a === '-H') head = args[++i] ?? '';
    else if (a.startsWith('--head=')) head = a.slice('--head='.length);
    else if (/^-H./.test(a)) head = a.slice(2);
    else if (a === '-R' || a === '--repo' || a.startsWith('--repo=') || /^-R./.test(a)) return 'gh pr create em outro repositório (-R) não é liberado';
  }
  const eff = { dir: st.dir };
  const branch = head === undefined ? currentBranch(eff) : head.replace(/^[^:]*:/, '');
  if (!branch) return 'o branch atual não foi identificado (HEAD solto?): use --head <branch>';
  if (UNSAFE_REF.test(branch) || branch.startsWith('-')) return `o branch "${branch.slice(0, 40)}" não deu para conferir (variável, curinga ou opção)`;
  if (PROTECTED_BRANCH.test(branch)) return `PR a partir de ${branch} é só do dono (o gh empurraria o ${branch})`;
  return githubDirProblem(eff, `refs/heads/${branch}`);
}

/** O `gh` do comando: `{ label, where }` se a chave não o libera (sem a chave, todo gh que escreve ou mostra o token), ou null. */
function ghCheck(args, st) {
  const label = ghHit(args);
  if (!label) return null;
  if (!st.publish) return { label, where: 'publish' };
  const [cmd, sub] = ghPositional(args);
  const why = cmd === 'pr' && sub === 'create' ? prCreateProblem(args, st) : 'com a chave só o gh de leitura e o gh pr create passam; merge, token e escrita são do dono';
  return why ? { label, where: 'publishkey', why } : null;
}

function noteEnv(st, name, value) {
  const n = name.toUpperCase();
  if (n === 'GIT_DIR' || n === 'GIT_WORK_TREE') st.env[n] = value;
  if (CRED_ENV.test(n)) st.credEnv = true;
}

/** As opções do git antes do subcomando: o `-C`, `--git-dir` e `--work-tree` que mudam onde ele cai; `pre` as devolve (alias reexpande com elas). */
function parseGit(args) {
  const g = { pre: [], cdirs: [], gitDir: undefined, workTree: undefined, sub: undefined, rest: [] };
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    const value = args[i + 1] ?? '';
    if (a === '-C') {
      g.cdirs.push(value);
      g.pre.push(a, value);
      i += 2;
    } else if (a === '-c' || ['--namespace', '--super-prefix', '--config-env'].includes(a)) {
      g.pre.push(a, value);
      i += 2;
    } else if (a === '--git-dir' || a === '--work-tree') {
      g[a === '--git-dir' ? 'gitDir' : 'workTree'] = value;
      g.pre.push(a, value);
      i += 2;
    } else {
      if (a.startsWith('--git-dir=')) g.gitDir = a.slice('--git-dir='.length);
      else if (a.startsWith('--work-tree=')) g.workTree = a.slice('--work-tree='.length);
      g.pre.push(a);
      i++;
    }
  }
  g.sub = args[i];
  g.rest = args.slice(i + 1);
  return g;
}

/**
 * O lugar onde o git do comando roda: a pasta atual com os `-C` em sequência e o `--git-dir` e o `--work-tree` (opção ou variável GIT_DIR/GIT_WORK_TREE).
 * Os dois relativos contam a partir dessa pasta (a de depois dos `-C`), como no git: `--git-dir=../.git --work-tree=..` numa subpasta é o checkout acima.
 * Saem absolutos. Texto que não se resolve (variável, curinga) em qualquer um deles deixa a pasta sem resolver.
 */
function effective(g, st) {
  let dir = st.dir;
  for (const c of g.cdirs) dir = resolveDir(dir, c);
  const given = [g.gitDir ?? st.env.GIT_DIR, g.workTree ?? st.env.GIT_WORK_TREE];
  const [gitDir, workTree] = given.map((v) => (v === undefined ? undefined : resolveDir(dir, v)));
  if (given.some((v, i) => v !== undefined && [gitDir, workTree][i] === UNRESOLVED)) dir = UNRESOLVED;
  return { dir, gitDir, workTree };
}

/** O alias `sub` dado por `-c alias.<sub>=<valor>` antes do subcomando (o último vale), ou undefined. */
function inlineAlias(pre, sub) {
  let value;
  for (let i = 0; i < pre.length - 1; i++) if (pre[i] === '-c' && pre[i + 1].startsWith(`alias.${sub}=`)) value = pre[i + 1].slice(`alias.${sub}=`.length).trim();
  return value;
}

const label = (sub, rest) => ['git', sub, ...rest.slice(0, 3)].join(' ').replace(/[\r\n]+/g, ' ').slice(0, 60);
/** Variáveis que levam a credencial, trocam o SSH/config do git e do gh (quarta regra) ou imprimem o cabeçalho com o token (GIT_TRACE*, GIT_CURL_VERBOSE: R1). */
const CRED_ENV = /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_CONFIG_DIR|GIT_ASKPASS|SSH_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_CONFIG.*|GIT_CREDENTIAL.*|GIT_TRACE.*|GIT_CURL_VERBOSE|GCM_.*)$/i;
/** `credential`, `credential fill`, `credential-manager`… (o git chama o helper dele pelo nome). */
const isCredential = (sub) => sub === 'credential' || sub.startsWith('credential-');

function gitCommand(args, st, depth) {
  const g = parseGit(args);
  if (g.sub === undefined) return null;
  // Publicar e refs remotas (terceira regra): vale em qualquer repositório, antes de onde o git cai (sem `where`, sem git extra).
  // `git subtree push` roda o `git push` como processo filho (o hook não o vê): barra pelo subcomando `push` na linha.
  if (g.sub === 'push' && st.publish) {
    // O que a quarta regra e a de refs remotas barram (`-c remote.origin.url=…`, `-c credential.helper=…`) vale antes de a chave liberar o push.
    if (setsCredential(g.sub, g.rest, g.pre)) return { label: label(g.sub, g.rest), where: 'credential' };
    if (writesRemote(g.sub, g.rest, g.pre)) return { label: label(g.sub, g.rest), where: 'remoteref' };
    const why = pushProblem(g, st);
    return why ? { label: label(g.sub, g.rest), where: 'publishkey', why } : null;
  }
  if (g.sub === 'push' || g.sub === 'send-pack' || g.sub === 'receive-pack' || (g.sub === 'subtree' && g.rest.includes('push'))) return { label: label(g.sub, g.rest), where: 'publish' };
  if (isCredential(g.sub) || setsCredential(g.sub, g.rest, g.pre)) return { label: label(g.sub, g.rest), where: 'credential' };
  if (writesRemote(g.sub, g.rest, g.pre)) return { label: label(g.sub, g.rest), where: 'remoteref' };
  if (g.sub === 'worktree') return checkWorktree(g, st, g.rest);
  const classify = CLASSIFY[g.sub];
  const verdict = classify ? classify(g.rest) : null;
  if (!verdict) {
    if (BUILTIN.has(g.sub) || depth >= MAX_DEPTH) return null;
    // Nome que não é do git: pode ser um alias (`alias.nuke = reset --hard`, ou `!shell`), da config ou dado na linha (`git -c alias.nuke=… nuke`, que vale mais).
    const eff = effective(g, st);
    let value = inlineAlias(g.pre, g.sub);
    if (value === undefined) {
      if (eff.dir === UNRESOLVED) return null;
      const r = runGit(eff, ['config', '--get', `alias.${g.sub}`]);
      value = r.error || r.status !== 0 ? '' : String(r.stdout).trim();
    }
    if (!value) return null;
    if (value.startsWith('!')) return scan(value.slice(1), { ...st, dir: eff.dir, dirs: [...st.dirs], scopes: [...st.scopes] }, depth + 1);
    const words = commands(value).find(Array.isArray) ?? [];
    return gitCommand([...g.pre, ...words, ...g.rest], st, depth + 1);
  }
  const eff = effective(g, st);
  const where = whereIs(eff, st.project);
  if (where === 'other') return null;
  // `checkout <x>`: troca de branch se `x` é uma ref (branch, tag, commit; ou remota de mesmo nome); senão é caminho.
  if (verdict.ref !== undefined && where === 'main') {
    const r = runGit(eff, ['rev-parse', '--verify', '--quiet', `${verdict.ref}^{commit}`]);
    const remote = r.status === 0 ? r : runGit(eff, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${verdict.ref}^{commit}`]);
    if (!r.error && !remote.error && remote.status === 0) return null;
  }
  return { label: label(g.sub, g.rest), where };
}

/** O primeiro argumento de `cd`/`Set-Location` que é a pasta (`-Path`, `-LiteralPath`; `/d` do cmd e as flags de `cd` ficam de fora). */
function cdTarget(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-(path|literalpath|lp)$/i.test(a)) return args[i + 1];
    if (a === '--') return args[i + 1];
    if (/^(-[LPe@]|\/d|-passthru)$/i.test(a)) continue;
    if (/^-stackname$/i.test(a)) {
      i++;
      continue;
    }
    return a;
  }
  return undefined;
}

/** O texto que um interpretador roda (`bash -c`, `cmd /c`, `powershell -Command`/`-enc`), ou null se o comando não é um. */
function payloadOf(name, args) {
  if (SH.has(name)) {
    // O texto do `-c` é a palavra seguinte; as outras são parâmetros do script. Junta tudo: `\"` dentro do texto (que a leitura de aspas não trata como escape) parte o texto em palavras.
    const i = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    return i === -1 ? null : args.slice(i + 1).join(' ');
  }
  if (name === 'cmd') {
    const i = args.findIndex((a) => /^\/[ck]$/i.test(a));
    return i === -1 ? null : args.slice(i + 1).join(' ');
  }
  if (PS.has(name)) {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if (PS_COMMAND.test(args[i])) return args.slice(i + 1).join(' ');
      if (PS_ENCODED.test(args[i])) return B64.test(args[i + 1] ?? '') ? Buffer.from(args[i + 1], 'base64').toString('utf16le') : null;
      i += PS_VALUE_FLAGS.has(args[i].toLowerCase()) ? 2 : 1;
    }
    return args.slice(i).join(' ');
  }
  if (EVAL.has(name)) return args.join(' ');
  return null;
}

/** Um comando (as palavras dele): segue os prefixos, entende `cd`, o git, os interpretadores e o `Start-Process git`. */
function segment(words, prev, st, depth) {
  let i = 0;
  let passed = false;
  let credEnv = false;
  while (i < words.length) {
    const w = words[i];
    const n = nameOf(w);
    if (ENV_ASSIGNMENT.test(w)) {
      noteEnv(st, w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1));
      if (CRED_ENV.test(w.slice(0, w.indexOf('=')))) credEnv = true;
      i++;
    } else if (PASS_THROUGH.has(n) || w === '.') {
      i++;
      passed = true;
      if (n === 'env' && words[i] === '-C') {
        st.dir = resolveDir(st.dir, words[i + 1]);
        i += 2;
      }
    } else if (passed && w.startsWith('-')) i += PASS_VALUE_FLAGS.has(w) ? 2 : 1;
    else if (n === 'timeout' && /^\d+[smhd]?$/.test(words[i + 1] ?? '')) i += 2;
    else break;
  }
  const first = words[i];
  if (first === undefined) return null;
  const args = words.slice(i + 1);
  // PowerShell: `$env:GIT_DIR = 'x'` e `$env:GIT_DIR='x'`.
  const ps = /^\$env:([A-Za-z_]\w*)(?:=(.*))?$/i.exec(first);
  if (ps) {
    noteEnv(st, ps[1], ps[2] ?? (args[0] === '=' ? (args[1] ?? '') : ''));
    return null;
  }
  const name = nameOf(first);
  // Binário com hífen (`git-push`, `git-send-pack`, `git-subtree`…) é `git <sub>`: passa pelas mesmas regras (quarta regra).
  if (name.startsWith('git-') && name.length > 4) {
    if (credEnv || st.credEnv) return { label: `git ${name.slice(4)} (com variável de credencial)`.slice(0, 60), where: 'credential' };
    return gitCommand([name.slice(4), ...args], st, depth + 1);
  }
  // Variável de credencial na mesma linha (`GIT_SSH_COMMAND=… git fetch`, `env GH_TOKEN=… gh run list`, `$env:GH_TOKEN=…`): git e gh não rodam com ela.
  if ((credEnv || st.credEnv) && (name === 'git' || name === 'gh')) return { label: `${name} (com variável de credencial)`, where: 'credential' };
  if (CD.has(name)) {
    const target = cdTarget(args);
    if (PUSH.has(name)) st.dirs.push(st.dir);
    if (target !== undefined) {
      const next = resolveDir(st.dir, target);
      // Pasta que não existe: o `cd` falha e, com `;`, o comando seguinte roda na pasta de antes. Fica nela (o lado seguro).
      if (next === UNRESOLVED || existsSync(next)) st.dir = next;
    }
    return null;
  }
  if (POP.has(name)) {
    if (st.dirs.length) st.dir = st.dirs.pop();
    return null;
  }
  if (name === 'git') return gitCommand(args, st, depth);
  if (name === 'gh') return ghCheck(args, st);
  if (START.has(name)) {
    const at = args.findIndex((a) => ['git', 'gh'].includes(nameOf(a)));
    if (at === -1) return null;
    const gitArgs = [];
    for (let k = at + 1; k < args.length; k++) {
      const a = args[k];
      if (/^-workingdirectory$/i.test(a)) st.dir = resolveDir(st.dir, args[++k]);
      else if (/^-(windowstyle|verb)$/i.test(a)) k++;
      else if (/^-(argumentlist|args|wait|nonewwindow|passthru|usenewenvironment|loadenvironment)$/i.test(a)) continue;
      else gitArgs.push(...a.split(','));
    }
    if (nameOf(args[at]) === 'gh') return ghCheck(gitArgs, st);
    return gitCommand(gitArgs, st, depth + 1);
  }
  let payload = payloadOf(name, args);
  if (payload === '' && EVAL.has(name) && name !== 'eval') payload = prev.join(' '); // `'git reset --hard' | iex`
  if (payload === null || payload === '') return null;
  return scan(payload, st, depth + 1);
}

/** Lê o texto do comando e devolve o primeiro git destrutivo do checkout principal (`{ label, unresolved }`), ou null. */
function scan(text, st, depth) {
  if (depth > MAX_DEPTH) return /git/i.test(text) ? { label: 'git (comando aninhado demais para conferir)', where: 'error' } : null;
  let prev = [];
  for (const item of commands(text)) {
    let hit = null;
    if (item === '(') st.scopes.push(st.dir);
    else if (item === ')') {
      if (st.scopes.length) st.dir = st.scopes.pop();
    } else if (!Array.isArray(item)) hit = scan(item.sub, st, depth + 1);
    else {
      hit = segment(item, prev, st, depth);
      prev = item;
    }
    if (hit) return hit;
  }
  return null;
}

/**
 * Decide o evento de uma chamada de ferramenta (o JSON que o Claude Code e o Codex mandam no stdin). Devolve a resposta do hook (`deny`) ou null (não responde).
 * `projectPath`: a pasta do projeto, o checkout principal. `publish`: a ficha tem a chave de publicar pelo terminal (ver o topo). Lança só em erro inesperado (quem chama responde deny).
 */
export function guard(ev, projectPath, { publish = false } = {}) {
  const tool = ev && typeof ev === 'object' ? ev.tool_name : undefined;
  // Sem nome de ferramenta, não dá para provar que não é Bash/PowerShell: bloqueia.
  if (typeof tool !== 'string') return out('deny', 'entrada da ferramenta sem nome: bloqueado por segurança.');
  if (!TOOLS.has(tool)) return null;
  const command = ev.tool_input?.command;
  if (typeof command !== 'string') return out('deny', 'comando sem texto: bloqueado por segurança.');
  if (!MAY_BE_GIT.test(command)) return null;
  const dir = typeof ev.cwd === 'string' && ev.cwd !== '' ? ev.cwd : process.cwd();
  const hit = scan(command, { dir, dirs: [], scopes: [], env: {}, project: projectOf(projectPath), publish }, 0);
  return hit ? out('deny', denial(hit)) : null;
}

/** Erro inesperado: se a entrada for de outra ferramenta, não responde; se não der para ler, bloqueia. */
export function failClosed(raw) {
  try {
    const t = JSON.parse(raw)?.tool_name;
    if (typeof t === 'string' && !TOOLS.has(t)) return null;
  } catch {
    // entrada ilegível: segue para o bloqueio
  }
  return out('deny', 'não deu para conferir o comando do terminal: bloqueado por segurança.');
}

export const unavailable = () => out('deny', 'entrada do hook indisponível: bloqueado por segurança.');
