// Hook do Claude Code que o Claudio’s Club põe em todo funcionário (launch.ts, staffSettings), no Bash e no PowerShell
// (matcher `Bash|PowerShell`). Acesso remoto no terminal (ssh, scp, sftp, rsync e afins) é bloqueado para todos, com ou sem
// servidor na ficha: com servidor, o acesso é só pelo MCP myco-ssh (mcp__myco-ssh__ssh_*). A regra de --disallowedTools
// (ficha.ts, REMOTE_TOOLS) barra o nome do programa; este hook pega as variantes óbvias: caminho até o programa, programa
// dentro de outro comando (bash -c, cmd /c, env, xargs), git com ssh por config ou variável, e comando codificado (-enc).
// Não é barreira completa: interpretadores (python, node) e strings montadas (s""sh) escapam. É residual documentado.
// Lê o evento em JSON no stdin e responde em JSON no stdout. Só nega; nunca libera.
// Fail-closed: entrada ilegível, sem nome de ferramenta, comando que não é texto ou erro inesperado: "deny".
// Outra ferramenta (nome conhecido): não responde.
// Também barra o terminal que mexe no arquivo dos comandos de rotina (`routine-commands.json` em ~/.myco): o Edit e o Write já são negados
// na ficha (ficha.ts); este pega o Bash e o PowerShell. Substring: não é barreira completa (um interpretador monta o nome e escapa).
// E o terminal que grava nos arquivos de política e estado do dono em ~/.myco (POLICY_FILES e POLICY_DIRS, os mesmos negados no Edit e no
// Write da ficha): leitura passa; gravação é um verbo de escrita (ou `>`) antes do nome, no mesmo trecho do comando. Residual: escrita montada
// por string ou por interpretador escapa.

import path from 'node:path';

const TOOLS = new Set(['Bash', 'PowerShell']);
const REMOTE = new Set(['ssh', 'scp', 'sftp', 'rsync', 'plink', 'pscp', 'psftp', 'sshpass', 'autossh', 'mosh']);
const SHELLS = new Set(['powershell', 'pwsh']);
// Separadores de token: espaço e o que abre outro comando, agrupa ou cita (e o `$(`).
const SPLIT = /[\s;&|()<>`'"{},=]+|\$\(/;
const B64 = /^[A-Za-z0-9+/=]+$/;
const ROUTINE_FILE = /routine-commands/i;
const MSG =
  'O Claudio’s Club bloqueia ssh, scp, sftp e rsync no terminal; com conexão na ficha, use as ferramentas mcp__myco-ssh__ssh_*; ' +
  'para procurar texto, use a ferramenta Grep.';
const ROUTINE_MSG = 'O arquivo dos comandos de rotina (~/.myco/routine-commands.json) é do Claudio’s Club: só a tela mexe nele.';
const POLICY_FILES = [
  'flow-policies.json', 'github-ci.json', 'config.json', 'local-exec-policies.json', 'staging.json', 'project-guides.json', 'mcp-tools.json',
  'mcps.json', 'routines.json', 'paused-projects.json', 'roles.json',
];
const POLICY_DIRS = ['people', 'secrets', 'run', 'backups', 'task-budgets', 'consult', 'releases', 'deploys', 'ci-push'];
const POLICY_MSG = 'O arquivo de política ou de estado do Claudio’s Club (~/.myco) é do Claudio’s Club: quem grava é a tela e a API dele, não o terminal.';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `.myco`, ou a pasta do MYCO_HOME quando ele vem do ambiente: o arquivo tem de estar dentro dela.
const HOMES = ['.myco', process.env.MYCO_HOME ? path.basename(process.env.MYCO_HOME) : ''].filter(Boolean).map(esc).join('|');
const POLICY = new RegExp(`(?:${HOMES})[\\\\/]+(?:${POLICY_FILES.map(esc).join('|')}|(?:${POLICY_DIRS.map(esc).join('|')})(?![\\w-]))`, 'gi');
// Verbos de escrita (ou `>`): comando de cópia, mover, apagar, criar, redirecionar, interpretador que grava, e os aliases do PowerShell.
const WRITE = new RegExp(
  '>|(?<![\\w-])(?:tee|set-content|sc|add-content|ac|out-file|copy-item|copy|cp|cpi|move-item|move|mv|mi|remove-item|rm|del|erase|ri|' +
    'rename-item|ren|new-item|ni|mkdir|md|truncate|dd|robocopy|xcopy|curl|wget|-outfile|sed\\s+-i|perl\\s+-i)(?![\\w-])' +
    '|writefile|appendfile|copyfile|unlink|rmsync|renamesync|writeall|appendall|write_text|write_bytes|shutil\\.|rename\\(',
  'i',
);
/** Gravação num trecho do comando (separado por `;`, `&`, `|` ou quebra de linha): um verbo de escrita antes do nome de um arquivo da lista. */
const writesPolicy = (cmd) =>
  cmd.split(/[;&|\r\n]+/).some((seg) => {
    const w = seg.search(WRITE);
    return w !== -1 && [...seg.matchAll(POLICY)].some((m) => m.index > w);
  });

// As refs remotas do git (`.git/packed-refs`, `.git/refs/remotes`) são o que a trava do MCP myco-git lê: gravar nelas pelo terminal é barrado.
// Os comandos do git que as escrevem são barrados no git-guard-lib; aqui, a gravação de arquivo (verbo de escrita antes do caminho, no mesmo trecho).
const REFS = /\.git[\\/]+(?:packed-refs|refs[\\/]+remotes)(?![\w-])/gi;
const REFS_MSG = 'As refs remotas do git (.git/packed-refs, .git/refs/remotes) são do Claudio’s Club: a trava do MCP myco-git lê delas. Para atualizar, use git fetch origin.';
const writesRefs = (cmd) =>
  cmd.split(/[;&|\r\n]+/).some((seg) => {
    const w = seg.search(WRITE);
    return w !== -1 && [...seg.matchAll(REFS)].some((m) => m.index > w);
  });

const out = (permissionDecision, reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: `[MyCo] ${reason}` },
});

/** O token sem aspas, `@` e `&` nas pontas. */
const edges = (t) => t.replace(/^[\s"'`@&]+|[\s"'`]+$/g, '');

/** O nome do programa: o basename depois do último / ou \, minúsculo e sem .exe/.com/.cmd/.bat. */
const nameOf = (t) =>
  edges(t)
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|com|cmd|bat)$/, '');

/** Algum token do comando é um programa de acesso remoto. */
const hasRemote = (cmd) => cmd.split(SPLIT).some((t) => REMOTE.has(nameOf(t)));

/** Flag de comando codificado do PowerShell: `-` ou `/` seguido de um prefixo de "encodedcommand" (ao menos `-e`). */
const isEncodedFlag = (w) => w.length >= 2 && /^[-/]/.test(w) && 'encodedcommand'.startsWith(w.slice(1).toLowerCase());

/** powershell/pwsh com -enc (ou prefixo de -encodedcommand) seguido de base64 de 16+ caracteres: não dá para conferir. */
function encodedPs(cmd) {
  const words = cmd.split(/\s+/).map(edges);
  if (!words.some((w) => SHELLS.has(nameOf(w)))) return false;
  return words.some((w, i) => isEncodedFlag(w) && i + 1 < words.length && words[i + 1].length >= 16 && B64.test(words[i + 1]));
}

/** Decide a entrada inteira. Lança só em erro inesperado (quem chama responde deny). */
function verdict(raw) {
  const ev = JSON.parse(raw);
  const tool = ev && typeof ev === 'object' ? ev.tool_name : undefined;
  // Sem nome de ferramenta, não dá para provar que não é Bash/PowerShell: bloqueia.
  if (typeof tool !== 'string') return out('deny', 'entrada da ferramenta sem nome: bloqueado por segurança.');
  if (!TOOLS.has(tool)) return null;
  const cmd = ev.tool_input?.command;
  if (typeof cmd !== 'string') return out('deny', 'comando sem texto: bloqueado por segurança.');
  if (ROUTINE_FILE.test(cmd)) return out('deny', ROUTINE_MSG);
  if (writesPolicy(cmd)) return out('deny', POLICY_MSG);
  if (writesRefs(cmd)) return out('deny', REFS_MSG);
  if (hasRemote(cmd) || /git_ssh|sshcommand|rsync_rsh/.test(cmd.toLowerCase()) || encodedPs(cmd)) return out('deny', MSG);
  return null;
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
