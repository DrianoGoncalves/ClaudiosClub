// Execução local por projeto: o projeto roda no staging remoto e o terminal do funcionário não sobe containers no PC (docker, podman…
// travam a máquina). A política fica em ~/.myco/local-exec-policies.json (server/localExecPolicy.ts); esta lib é a regra, usada pelo hook
// (scripts/hooks/local-exec-guard.mjs) e pelo servidor. Sem import externo: o hook é copiado para a pasta da conversa junto com ela.
//
// Casamento por POSIÇÃO DE COMANDO: o nome só conta no início de cada segmento (depois de ; && || | & e de $( ( { ), ou depois de um prefixo
// (sudo, npx, cmd /c, wsl, Start-Process). `git commit -m "docker"`, `grep docker` e a leitura de arquivo que cita docker passam.
// Lacuna (documentada em SECURITY.md): o que um script do projeto sobe (npm run, Makefile), o que um interpretador roda (node -e,
// python -c, powershell -Command, bash -c) e o -EncodedCommand escapam. Não é barreira de segurança: é a proteção operacional da máquina.

export const DEFAULT_COMMANDS = ['docker', 'docker-compose', 'podman', 'nerdctl'];
export const COMMANDS_MAX = 20;
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/i;

/** O texto que o hook devolve ao Claude (o comando negado) e que a tela classifica (ver server/chat/denial.ts). */
export const NOTICE =
  'O Claudio’s Club bloqueou o comando: o projeto roda no staging remoto e a máquina não sobe containers (docker, podman e afins travam o PC). ' +
  'Se a sua ficha tiver acesso ao servidor, use as ferramentas mcp__myco-ssh__ssh_*; para procurar texto, use a ferramenta Grep.';

/** A instrução que a ficha leva (Claude e Codex). */
export function PROMPT_LINE(commands) {
  return (
    `Este projeto roda no staging remoto: não rode localmente ${commands.map((c) => `\`${c}\``).join(', ')}, e não suba containers no seu PC (travam a máquina). ` +
    'Se a sua ficha tiver acesso ao servidor, rode pelas ferramentas mcp__myco-ssh__ssh_*.'
  );
}

/** O aviso (não erro) da tela para o Codex: a regra vale só como instrução. */
export const CODEX_WARNING = 'No Codex a política é só instrução, não bloqueio.';

/** Lista válida de nomes de programa, ou o motivo (em português). Vazia não vale: para liberar, desligue a política. */
export function commandsError(list) {
  if (!Array.isArray(list)) return 'commands: use uma lista de nomes de programa';
  if (list.length < 1) return 'a lista de comandos não pode ser vazia: para liberar, desligue a política';
  if (list.length > COMMANDS_MAX) return `no máximo ${COMMANDS_MAX} comandos na lista`;
  for (const c of list) {
    if (typeof c !== 'string' || !NAME.test(c)) {
      return `comando "${String(c).slice(0, 40)}" inválido: use só o nome do programa (ex.: docker, podman), sem espaço nem caminho`;
    }
  }
  if (new Set(list.map((c) => c.toLowerCase())).size !== list.length) return 'comando repetido na lista';
  return null;
}

/**
 * A política do projeto a partir do texto do arquivo (null = arquivo ausente). `on`: se vale; `commands`: a lista (a gravada, ou a padrão).
 * Ausente ou sem entrada: desligada. Estragado: ligada com a padrão (a restritiva; o que não se lê não afrouxa). Entrada inválida: ligada com a padrão.
 */
export function policyOf(text, projectId) {
  if (text === null) return { on: false, commands: DEFAULT_COMMANDS };
  let projects;
  try {
    projects = JSON.parse(text.replace(/^\uFEFF/, ''))?.projects;
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) throw new Error('sem o mapa "projects"');
  } catch {
    return { on: true, commands: DEFAULT_COMMANDS };
  }
  if (!Object.hasOwn(projects, projectId)) return { on: false, commands: DEFAULT_COMMANDS };
  const e = projects[projectId];
  const commands = Array.isArray(e?.commands) && !commandsError(e.commands) ? e.commands.map((c) => c.toLowerCase()) : DEFAULT_COMMANDS;
  if (!e || typeof e !== 'object' || typeof e.enabled !== 'boolean') return { on: true, commands };
  return { on: e.enabled, commands };
}

/** O nome do programa: o basename depois de / ou \, minúsculo e sem .exe/.com/.cmd/.bat. */
const nameOf = (t) =>
  t
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|com|cmd|bat)$/, '');

/** Separadores de comando: quebra de linha, ; | & (inclui && e ||, e o `&` de chamada do PowerShell), $( e os agrupadores. */
const SEGMENT = /\r?\n|;|\||&|\$\(|[(){}]/;
/** Flag de prefixo: `-x`, `--x` ou `/c` (uma letra; `/usr/bin/docker` é caminho). */
const FLAG = /^(-|\/[a-z]$)/i;

/** O nome da lista que o comando põe em posição de comando, ou null. */
export function blockedBy(cmd, commands) {
  const set = new Set(commands.map((c) => c.toLowerCase()));
  for (const seg of cmd.split(SEGMENT)) {
    const hit = segmentHit(seg, set);
    if (hit) return hit;
  }
  return null;
}

function segmentHit(seg, set) {
  const t = seg.split(/[\s'"`]+/).filter(Boolean);
  let i = 0;
  while (i < t.length && /^[A-Za-z_]\w*=/.test(t[i])) i++;
  const text = t.slice(i).join(' ');
  while (i < t.length) {
    const w = nameOf(t[i]);
    // Prefixos: pula as flags e vê o comando que vem depois.
    if (w === 'sudo' || w === 'npx' || w === 'cmd') {
      i++;
      while (i < t.length && FLAG.test(t[i])) i++;
      continue;
    }
    // wsl roda o que vier depois (e `wsl -d Ubuntu docker`): qualquer token da lista no resto do segmento.
    if (w === 'wsl') return t.slice(i + 1).map(nameOf).find((n) => set.has(n)) ?? null;
    // Start-Process e start: o programa é o próximo token, ou o Docker Desktop (o nome tem espaço, então confere o texto).
    if (w === 'start-process' || w === 'start') {
      const next = t.slice(i + 1).map(nameOf).find((n) => set.has(n));
      if (next) return next;
      return set.has('docker') && /docker\s+desktop/i.test(text) ? 'docker' : null;
    }
    // Caminho direto para o Docker Desktop (`"C:\...\Docker Desktop.exe"`): o caminho com espaço some no split, então confere o texto.
    if (/[\\/]/.test(t[i]) && set.has('docker') && /docker\s+desktop/i.test(text)) return 'docker';
    return set.has(w) ? w : null;
  }
  return null;
}
