import { lstatSync, readdirSync, statSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FTP_MCP_NAME, GIT_MCP_NAME, GPT_MCP_NAME, MEMORIA_MCP_NAME, TAREFA_MCP_NAME, type Autonomy } from '../../shared/model';
import { SANDBOX_HOST } from '../callers';

// Linha de comando do Codex (CLI da OpenAI) para um funcionário com `engine: 'codex'`. Cada mensagem é uma execução
// de `codex exec --json` (a primeira) ou `codex exec resume <thread_id> --json` (as seguintes), com o prompt pelo stdin.
// Montagem pura dos argumentos (só olha o disco para saber quais pastas secretas existem), para testar sem abrir processo. Testado com o Codex CLI 0.156.1 e 0.167.0.

/** Sandbox do Codex: só leitura, ou escrita na pasta de trabalho (`:workspace`). `danger-full-access` e `--dangerously-*` nunca saem daqui. */
export type CodexSandbox = 'read-only' | 'workspace';

/**
 * Modo de permissão do Claudio’s Club (o `--permission-mode` do Claude Code) → sandbox do Codex. O `exec` não pergunta nada:
 * quem decide o que pode é a sandbox. plan e manual só leem; acceptEdits e auto escrevem na pasta de trabalho. A rede só alcança o Claudio’s Club, em 127.0.0.2.
 * "Sem travas" (bypassPermissions) também fica na escrita da pasta de trabalho (`workspace`): no Codex ninguém roda sem sandbox por aqui. Modo desconhecido: só leitura.
 */
export function sandboxFor(mode: string | null | undefined): CodexSandbox {
  return mode === 'acceptEdits' || mode === 'auto' || mode === 'bypassPermissions' ? 'workspace' : 'read-only';
}

/** Autonomia da ficha → sandbox (o mesmo que `sandboxFor`, a partir do nome da ficha). */
export function sandboxOfAutonomy(autonomy: Autonomy): CodexSandbox {
  return sandboxFor(autonomy === 'manual' ? 'default' : autonomy);
}

/** Nomes de modelo do Claude (alias ou id): numa ficha que trocou de motor, não valem para o Codex. */
const CLAUDE_MODEL = /^(claude-|opus|sonnet|haiku|fable|mythos|inherit|default)/i;

/** É alias ou id do Claude (`opus`, `claude-…`)? Vazio, não. Numa ficha que trocou de motor, o modelo de um motor não vale no outro. */
export function isClaudeModel(model: string | null | undefined): boolean {
  return !!model && CLAUDE_MODEL.test(model);
}

/** O modelo vale para o Codex? Alias/id do Claude não vale; o resto (slug `gpt-…` e os que vierem) segue. */
export function codexModelOrNull(model: string | null | undefined): string | null {
  return model && !isClaudeModel(model) ? model : null;
}

/** Texto como string básica do TOML (o valor de `-c chave=valor` é lido como TOML): aspas, barras e controles escapados. */
export function tomlString(text: string): string {
  // Metade de um par substituto (emoji cortado) não existe em TOML: vira U+FFFD. JSON.stringify não escapa o DEL (U+007F), o TOML exige.
  const whole = text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
  return JSON.stringify(whole).replace(/\u007f/g, '\\u007f');
}

/** Nome do perfil de permissões que a conversa usa (`default_permissions`). */
export const CODEX_PROFILE = 'mycodeny';

/**
 * Hosts que a sandbox deixa alcançar: só o endereço do Claudio’s Club para o Codex (127.0.0.2, tarefas e despertador por curl). Nunca 127.0.0.1 nem
 * `localhost`: o servidor escuta nos dois endereços e trata quem chega por 127.0.0.2 como "da sandbox do Codex" (ver server/callers.ts), com o
 * token da conversa e só as rotas da lista (apiPolicy.ts). Pelo 127.0.0.1 a sandbox nem chega: o proxy recusa.
 */
export const CODEX_APP_HOSTS = [SANDBOX_HOST];

export interface CodexSecretContext {
  /** Pasta onde a conversa roda (o projeto ou a worktree). */
  cwd: string;
  /** Pasta do projeto (onde fica `.vps`; numa worktree é outra pasta que `cwd`). */
  projectPath: string;
  /** Pasta pessoal do usuário (onde fica `.ssh`). */
  home: string;
  /** Pasta de dados do Claudio’s Club (`~/.myco`): o cofre de senhas, que guarda também a chave do pareamento, fica em `secrets`. */
  mycoHome: string;
  /** Conversa de consulta de outro projeto: nega também o resto (ver `CodexConsultPolicy`). Ausente = conversa comum. */
  consult?: CodexConsultPolicy;
}

/**
 * O que a conversa de consulta (server/consult/) acrescenta ao bloqueio: a leitura é só da pasta do projeto, então saem também os dados do Claudio’s Club (`mycoHome` inteiro), `~/.codex`,
 * `~/.claude`, as pastas dos OUTROS projetos (`otherProjects`), as pastas `.myco`, `.git`, `.claude`, `.codex` e `.vps` do projeto e os `.env*`, `.mcp.json` e chaves.
 *
 * Provado no Codex 0.169.0 no Windows (sandbox elevada, `codex sandbox` com o perfil montado aqui): `:root` precisa continuar legível (sem ele a elevada nem abre: "requires effective `:root` read
 * access"), então não há allowlist: é `read-only` + negações. `:project_roots` com glob (`**\/.env*`, `**\/.mcp.json`) e pasta (`.myco`, `.git`) nega a leitura e a escrita, inclusive de junction
 * para fora; pasta absoluta fora do projeto também. NÃO provado no Linux/macOS (bwrap): lá o glob de arquivo pode quebrar com mais de um arquivo, então a lista usa só caminhos absolutos que existem
 * e o limite de UM arquivo regular negado por execução vale (acima disso, `CodexBlockedError`: falha fechada).
 */
export interface CodexConsultPolicy {
  /** As pastas dos outros projetos cadastrados (as que existem são negadas). */
  otherProjects: string[];
  /** Sistema (os testes trocam): o Windows usa os globs de `:project_roots`; os outros, só caminhos absolutos. */
  platform?: NodeJS.Platform;
}

/** Pastas do projeto que a consulta nunca lê (as mesmas do Claude, ver `CONSULT_PROJECT_DIRS` em ficha.ts). */
const CONSULT_DIRS = ['.myco', '.git', '.claude', '.codex', '.vps'];
/** Arquivos que a consulta nunca lê, em qualquer pasta do projeto (glob no Windows; no resto, só os da raiz do projeto). */
const CONSULT_GLOBS = ['**/.env*', '**/.mcp.json', '**/*.pem', '**/*.key', '**/*.p12', '**/id_rsa*', '**/id_ed25519*'];
const CONSULT_ROOT_FILE = /^(\.env.*|\.mcp\.json|id_rsa.*|id_ed25519.*|.*\.(pem|key|p12))$/;

/** Pastas de credencial de outras ferramentas, relativas à home (com `/`), que a consulta nunca lê nos dois motores (o Claude usa as mesmas em `consultDenyRules`, ficha.ts). */
export const CONSULT_CREDENTIAL_DIRS = ['.aws', '.docker', '.kube', '.azure', '.gnupg', '.config/gh', '.config/gcloud', 'AppData/Roaming/GitHub CLI', 'AppData/Roaming/gcloud'];
/** Arquivos de credencial da home (token de registro, login de servidor, senha do git). */
export const CONSULT_CREDENTIAL_FILES = ['.npmrc', '.netrc', '_netrc', '.git-credentials', '.pypirc'];

/** Recusa de rodar o Codex (falha fechada): a mensagem é para o usuário, em português, e acaba como erro da conversa. */
export class CodexBlockedError extends Error {}

/** Existe? `null` se não existe. Qualquer outro erro (permissão, link em laço…) recusa rodar: não dá para provar que o segredo está protegido. */
function statOf(p: string): Stats | null {
  try {
    return statSync(p, { throwIfNoEntry: false }) ?? null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new CodexBlockedError(
      `Não consegui conferir ${p} (${code ?? 'erro desconhecido'}): não rodo o Codex assim, para não deixar um segredo legível. Corrija a permissão ou o link desse caminho e tente de novo.`,
    );
  }
}

/** Os arquivos sensíveis na raiz da pasta (`.env*`, `.mcp.json`, chaves): só os nomes; pasta que não se lê não tem nenhum. */
function rootFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => CONSULT_ROOT_FILE.test(n));
  } catch {
    return [];
  }
}

/**
 * O que o funcionário não pode ler: `~/.ssh`, o cofre `<mycoHome>/secrets` e `.vps` (conexões e ssh_config; o da pasta da conversa e o
 * do projeto, que numa worktree são pastas diferentes). Só entra o que existe: negar um caminho que não existe faz o Codex criar no lugar
 * um arquivo vazio e somente leitura (um `.vps` vazio impediria o Claudio’s Club de criar a pasta `.vps` depois). A lista é refeita a
 * cada execução, então um `.vps` criado no meio da conversa passa a valer na mensagem seguinte.
 *
 * Limite provado no Codex 0.156.1 e 0.167.0 com o bwrap do sistema (0.13.1): só UM arquivo regular pode ser negado por execução (o segundo
 * quebra com "Bad file descriptor"); pastas não têm limite. Por isso as chaves SSH das conexões não entram aqui: o cadastro só aceita chave
 * em ~/.ssh, no `.vps` ou no cofre (ver servers.ts), e as três pastas já são negadas. Se sobrar mais de um arquivo regular (um `.vps` que é arquivo na
 * pasta da conversa e outro no projeto), os de sobra ficariam legíveis em silêncio: falha fechada, `CodexBlockedError` e nada roda.
 *
 * Também as pastas de lançamento (`<mycoHome>/run`, com o mcp.json das sessões) e os backups do ~/.claude.json (`<mycoHome>/backups`
 * e `~/.claude/backups`). O `~/.claude.json` só entra se, depois de tudo, não sobrou arquivo: é o único arquivo da home que cabe.
 * Limite da sandbox: os `.claude.json.backup*` e `.tmp.*` da home ficam legíveis no Codex.
 *
 * Na consulta, as pastas de credencial da home (`CONSULT_CREDENTIAL_DIRS`: ~/.aws, ~/.docker, ~/.config/gh, AppData/Roaming/GitHub CLI…) e os arquivos (`CONSULT_CREDENTIAL_FILES`: ~/.npmrc…) que existem.
 */
export function codexDenyPaths(ctx: CodexSecretContext): string[] {
  const dirs: string[] = [];
  const files: string[] = [];
  const add = (shown: string, real = shown) => {
    const st = statOf(real);
    if (!st || dirs.includes(shown) || files.includes(shown)) return;
    (st.isDirectory() ? dirs : files).push(shown);
  };
  // `~/.ssh` vai com o til (o Codex expande); os outros, com o caminho completo.
  add('~/.ssh', path.join(ctx.home, '.ssh'));
  add(path.join(ctx.mycoHome, 'secrets'));
  add(path.join(ctx.mycoHome, 'run'));
  add(path.join(ctx.mycoHome, 'backups'));
  add(path.join(ctx.home, '.claude', 'backups'));
  for (const root of new Set([ctx.cwd, ctx.projectPath])) add(path.join(root, '.vps'));
  if (ctx.consult) {
    // Consulta: os dados do Club inteiros, as pastas de ferramentas da home e as dos outros projetos (as que existem; ver `CodexConsultPolicy`).
    add(ctx.mycoHome);
    add(path.join(ctx.home, '.codex'));
    add(path.join(ctx.home, '.claude'));
    for (const other of ctx.consult.otherProjects) add(other);
    for (const d of CONSULT_CREDENTIAL_DIRS) add(path.join(ctx.home, ...d.split('/')));
    // Fora do Windows não há glob provado: as pastas do projeto e os arquivos sensíveis da raiz entram pelo caminho (o limite de um arquivo vale).
    if ((ctx.consult.platform ?? process.platform) !== 'win32') {
      for (const d of CONSULT_DIRS) add(path.join(ctx.projectPath, d));
      for (const f of rootFiles(ctx.projectPath)) add(path.join(ctx.projectPath, f));
    }
  }
  if (files.length > 1) {
    throw new CodexBlockedError(
      `Há mais de um arquivo para proteger (${files.join(', ')}) e a sandbox do Codex só consegue negar um arquivo regular por execução: os outros ficariam legíveis. Não rodo o Codex assim. Troque esses arquivos por pastas (ou apague os que não usa) e tente de novo.`,
    );
  }
  // Depois dos `.vps` (que têm prioridade): só entra se sobrou o lugar do arquivo.
  if (files.length === 0) add(path.join(ctx.home, '.claude.json'));
  if (ctx.consult) {
    // Arquivos de credencial da home: no Windows a sandbox nega quantos forem (provado no Codex 0.169.0 com dois arquivos e pastas juntos). No bwrap só cabe um arquivo regular por execução, então
    // entram só enquanto sobra o lugar e o resto fica legível; não é falha fechada, porque quase toda home tem um `.npmrc` e a consulta não rodaria nunca.
    const win = (ctx.consult.platform ?? process.platform) === 'win32';
    for (const f of CONSULT_CREDENTIAL_FILES) if (win || files.length === 0) add(path.join(ctx.home, f));
  }
  return [...dirs, ...files];
}

export interface CodexSafetyOptions extends CodexSecretContext {
  /** `read-only`: só lê. `workspace`: escreve na pasta de trabalho. */
  mode: 'read-only' | 'workspace';
  /** `off`: sem rede. `loopback`: só o endereço do Claudio’s Club para o Codex (127.0.0.2, ver `CODEX_APP_HOSTS`), para a API dele. */
  network: 'off' | 'loopback';
  /** Busca na web ("Permitir acesso à internet"): `true` = `live`; ausente ou `false` = `disabled` (falha fechada). Não mexe no terminal, que segue sem rede (`network`). */
  webSearch?: boolean;
  /** Pastas extras com escrita no modo `workspace` (a pasta das fichas, quando a conversa roda numa worktree). */
  writableRoots?: string[];
  /** Arquivos e pastas que existem e ficam só para leitura no modo `workspace`, mesmo dentro da pasta de trabalho (a própria ficha do funcionário). */
  readOnlyPaths?: string[];
}

/**
 * Argumentos de segurança de TODA execução do Codex dentro do Claudio’s Club: os do motor dos funcionários e os de qualquer ferramenta que
 * abra o `codex exec` (ex.: "perguntar ao GPT", só leitura). Não dependem de ficha. Devolve, para pôr depois de `exec`:
 *
 * - `--ignore-user-config`: não lê o ~/.codex/config.toml (MCPs, plugins e modelo padrão do usuário ficam de fora; o login continua). Não vale
 *   para o `hooks.json` da conta (`accountHooksFile`): ele é lido assim mesmo e, com a flag de confiança, rodaria sem confirmação.
 * - `-c features.apps=false`: sem os conectores da conta do ChatGPT (GitHub, e-mail, Notion, deploy…), que rodam FORA da sandbox.
 * - `-c approval_policy="never"`: o exec não tem quem responda; a sandbox decide.
 * - `-c web_search="live"` ou `"disabled"` (opção `webSearch`, a "Permitir acesso à internet" das Configurações): a busca na web é uma
 *   ferramenta hospedada (roda nos servidores da OpenAI, fora da sandbox), então pode levar dado da consulta para fora. Por isso é escolha
 *   do usuário: ligada, o modelo pesquisa; desligada, não tem a ferramenta. O terminal do funcionário continua sem rede (`network`), com
 *   ou sem ela. Provado no 0.167.0: com `disabled` o `codex exec --json` não emite o item `web_search` e o modelo diz que não tem a
 *   ferramenta. Os valores aceitos são `disabled`, `cached`, `indexed` e `live`.
 * - o perfil de permissões (`codexProfileArgs`): sandbox, negações de segredos e rede. O perfil substitui o `-s`: nunca passe `-s` junto.
 *
 * Nunca `danger-full-access` nem `--dangerously-*`. A única exceção, `--dangerously-bypass-hook-trust` do hook da fila de validação pesada, é só
 * do motor dos funcionários (`codexHeavyArgs`, no `buildCodexArgs`, e só se a conta não tem `hooks.json`) e não passa por aqui. Quem chama monta o
 * resto (`-C`, `-m`, `--json`, o prompt).
 */
export function codexSafetyArgs(o: CodexSafetyOptions): string[] {
  const webSearch = o.webSearch === true ? 'web_search="live"' : 'web_search="disabled"';
  return ['--ignore-user-config', '-c', 'features.apps=false', '-c', 'approval_policy="never"', '-c', webSearch, ...codexProfileArgs(o)];
}

/**
 * Perfil de permissões da conversa. Provado com `codex sandbox` e `codex exec` (0.156.1, sem editar o config.toml):
 *
 *   -c default_permissions="mycodeny"
 *   -c permissions.mycodeny.extends=":workspace"            (":read-only" no modo de só leitura)
 *   -c permissions.mycodeny.filesystem={"~/.ssh"="deny","/proj/.vps"="deny","/pasta/extra"="write"}
 *   -c permissions.mycodeny.network={enabled=true,domains={"127.0.0.2"="allow"}}   (`loopback`)
 *   --enable network_proxy                                                                              (`loopback`)
 *   -c permissions.mycodeny.network={enabled=false}                                                     (`off`)
 *
 * - filesystem: `deny` barra leitura e escrita (caminho exato; glob como `**\/.vps` NÃO protege o conteúdo); `write` libera escrita extra
 *   (só pasta: num arquivo o bwrap do 0.167.0 quebra com "Not a directory"); `read` deixa só para leitura, e funciona em arquivo e em pasta
 *   mesmo dentro da pasta de trabalho (várias entradas juntas, com um `deny` de arquivo, também funcionam). Por isso a ficha do próprio
 *   funcionário (`readOnlyPaths`) fica só leitura, mas a pasta das fichas inteira NÃO pode ser `read` com a memória em `write`.
 * - network `loopback`: só com o `network_proxy` ligado (recurso experimental do Codex) a lista de domínios vale. A rede passa a sair só
 *   pelo proxy dele: 127.0.0.2 responde; qualquer outro domínio, inclusive 127.0.0.1 e localhost, é recusado (403 "not on the allowlist" do proxy)
 *   e conexão direta (ssh, /dev/tcp, curl --noproxy) dá "Network is unreachable". Sem o recurso, `enabled=true` liberaria a rede inteira.
 * - A lista de domínios não tem porta: serviço local que escute em todas as interfaces (0.0.0.0) fica ao alcance por 127.0.0.2, não só o do
 *   Claudio’s Club. Os que escutam só em 127.0.0.1 (como o próprio Claudio’s Club, na tela) ficam fora.
 */
export function codexProfileArgs(o: CodexSafetyOptions): string[] {
  /** Só o que existe: `read` num caminho que não existe faz o Codex criar um arquivo vazio no lugar (o mesmo cuidado do `deny`). */
  const existing = (paths: string[]) => paths.filter((p) => statOf(p));
  // Consulta no Windows: pastas e globs do projeto pela raiz do projeto (`:project_roots`, provado; ver `CodexConsultPolicy`). Nos outros sistemas já foram pelo caminho, em `codexDenyPaths`.
  const projectRoots =
    o.consult && (o.consult.platform ?? process.platform) === 'win32'
      ? [`":project_roots"={${[...CONSULT_DIRS, ...CONSULT_GLOBS].map((g) => `${tomlString(g)}="deny"`).join(',')}}`]
      : [];
  const entries = [
    ...codexDenyPaths(o).map((p) => `${tomlString(p)}="deny"`),
    ...projectRoots,
    // A escrita extra e o "só leitura" dentro da pasta de trabalho só fazem sentido no modo de escrita (o de leitura nunca escreve).
    ...(o.mode === 'workspace' ? (o.writableRoots ?? []).map((p) => `${tomlString(p)}="write"`) : []),
    ...(o.mode === 'workspace' ? existing(o.readOnlyPaths ?? []).map((p) => `${tomlString(p)}="read"`) : []),
  ];
  const key = `permissions.${CODEX_PROFILE}`;
  const network =
    o.network === 'loopback'
      ? [
          '-c', `${key}.network={enabled=true,domains={${CODEX_APP_HOSTS.map((h) => `${tomlString(h)}="allow"`).join(',')}}}`,
          '--enable', 'network_proxy',
        ]
      : ['-c', `${key}.network={enabled=false}`];
  return [
    '-c', `default_permissions=${tomlString(CODEX_PROFILE)}`,
    '-c', `${key}.extends=${tomlString(o.mode === 'workspace' ? ':workspace' : ':read-only')}`,
    '-c', `${key}.filesystem={${entries.join(',')}}`,
    ...network,
  ];
}

/**
 * Por que esta ficha não pode rodar no Codex (null = pode). Conexão FTP não combina com o Codex (o MCP de FTP roda como o do Claude, sem
 * o bloqueio do Codex; quem a confere é o projeto, via `ftpServers`). Conexão SSH combina: o MCP myco-ssh roda fora da sandbox (ver
 * `codexSshMcpArgs`). O esforço `ultra` é só do Codex.
 */
export function codexProfileError(p: { engine?: string; servers: readonly string[]; effort?: string | null; ftpServers?: readonly string[] }): string | null {
  if (p.engine === 'codex' && p.ftpServers?.some((n) => p.servers.includes(n))) return 'Conexão FTP não funciona no Codex: tire as conexões FTP ou use o Claude';
  if (p.effort === 'ultra' && p.engine !== 'codex') return 'O esforço ultra só existe no Codex';
  return null;
}

/** Servidor MCP que a conversa do Codex sobe (`command` + `args`), montado fora daqui (ver server/staff/sshMcp.ts). */
export interface CodexMcpServer {
  command: string;
  args: string[];
  /** Pasta do processo do MCP (o ROOT do Claudio’s Club, fora do projeto da conversa). Sem ela, o Codex usa a pasta de trabalho. */
  cwd?: string;
  /** Ferramentas que a conversa vê (acesso da ficha, ver server/staff/mcpAccess.ts): `enabled_tools`. Ausente = todas as do MCP. */
  enabledTools?: string[];
  /** Nomes de variáveis do ambiente do Codex que o MCP herda (`env_vars`: só o nome, o valor não vai para a config). */
  envVars?: string[];
}

/** Nome do MCP de SSH na configuração do Codex (`mcp_servers.<nome>`). É o mesmo do Claude (`SSH_MCP_NAME`, em server/staff/sshMcp.ts). */
export const CODEX_SSH_MCP_NAME = 'myco-ssh';

/**
 * Os `-c mcp_servers.myco-memoria.*` da conversa em `plan`: o único jeito de gravar a própria memória com a sandbox de só leitura (o perfil de
 * permissões não aceita escrita por arquivo na sandbox de leitura, e liberar a pasta das fichas daria acesso às fichas dos outros). O MCP roda
 * fora da sandbox e só grava `.myco/staff/<id>.memory.md` e `<id>.memory/*.md` da própria ficha (ver server/staff/memoriaMcp.ts). Mesma regra de
 * aprovação do SSH (`approve`, ver `codexSshMcpArgs`).
 */
export function codexMemoriaMcpArgs(s: CodexMcpServer | null | undefined): string[] {
  return codexMcpArgs(MEMORIA_MCP_NAME, s, s?.enabledTools);
}

/**
 * Os `-c mcp_servers.myco-git.*` da conversa: o MCP de git (server/staff/gitMcp.ts), a única porta de commit, push e PR do Codex (na sandbox o `.git` é
 * só leitura e não há rede nem as credenciais do dono). Roda fora da sandbox, como o de SSH, com a mesma regra de aprovação (`approve`). `enabledTools`:
 * só as de leitura quando a ficha limita o acesso (`readonly`/`ask`) ou na revisão; o que a conversa pode escrever agora o MCP confere sozinho a cada
 * chamada (git-policy.json).
 */
export function codexGitMcpArgs(s: CodexMcpServer | null | undefined): string[] {
  return codexMcpArgs(GIT_MCP_NAME, s, s?.enabledTools);
}

/**
 * A fila de validação pesada no terminal do Codex: o mesmo hook do Claude (scripts/hooks/heavy-guard.mjs; a lógica está em heavy-lock.mjs).
 * O Codex só roda hook inline (`-c hooks.*`) com confiança gravada ou com `--dangerously-bypass-hook-trust` (provado no 0.169.0: sem a flag o hook
 * não dispara). O Claudio’s Club usa a flag aqui, só neste `codex exec` e só com o hook dele (decisão do Denzel na t-aafb19). A flag vale para
 * TODO hook que o Codex carrega, não só para o nosso. Auditoria t-3bea79 (Codex 0.169.0):
 * - hooks do projeto (`<projeto>/.codex/`): não rodam com `--ignore-user-config` (a confiança do projeto mora no config do usuário);
 * - `$CODEX_HOME/hooks.json` (padrão ~/.codex/hooks.json): RODA, apesar do `--ignore-user-config` (que só tira o config.toml). Com a flag, sai
 *   fora da sandbox, sem confirmação e com o ambiente da conversa (inclusive o MYCO_TOKEN), em toda conversa Codex do Club;
 * - hook de sistema (gerenciado) já valia sem a flag.
 * Por isso a flag só sai quando a conta NÃO tem `hooks.json` (`accountHooksFile`, conferido a cada execução): com ele, a conversa roda sem a
 * flag e sem o hook, ou seja, sem a fila, e quem chama avisa (`onHeavyGuardOff`). Resíduos: a corrida entre a checagem e o `exec` (um
 * `hooks.json` criado nesse intervalo roda nesta execução; a próxima já o vê) e a lista de lugares de hook do Codex, que muda de versão para
 * versão (plugins, outro nome de arquivo): revisar a cada Codex novo (tests/codexHooksE2e.test.ts, com MYCO_CODEX_E2E=1, refaz a matriz).
 * Quem NÃO usa a flag: o `perguntar_gpt` (codexSafetyArgs), que só lê.
 * O hook do git destrutivo (scripts/hooks/git-guard.mjs, `git`) vai pelo mesmo caminho e pelas mesmas regras da flag: com `hooks.json` na conta, nenhum dos dois
 * roda, e o aviso (`onHeavyGuardOff`) diz isso. O Codex avisa que PreToolUse é "guardrail, não fronteira completa" (hooks.md): ver o limite no git-guard-lib.mjs.
 */
export interface CodexHeavyGuard {
  /** O heavy-guard.mjs, a cópia na pasta da conversa: o hook roda FORA da sandbox, então o agente não pode editá-lo. */
  hook: string;
  /** A pasta da trava, uma por máquina (ver heavyQueue.ts). */
  lockDir: string;
  /** Quem segura a trava enquanto a conversa vive: o servidor do Claudio’s Club. O shell que abre o hook morre a cada chamada (provado: o ppid muda). */
  ownerPid: number;
  /** O bloqueio do git que descarta trabalho não commitado no checkout principal: o git-guard.mjs (cópia, ao lado do git-guard-lib.mjs) e a pasta do projeto. Ausente = sem ele. `publish`: a ficha tem a chave de publicar pelo terminal (o hook roda com `--publish`; ver `publishOf` em launch.ts). */
  git?: { hook: string; projectPath: string; publish?: boolean };
  /** O remote-guard.mjs (a cópia): barra ssh e a gravação nos arquivos de política do ~/.myco. Ausente = sem ele. Sai junto com a fila (ver `codexHeavyArgs`). */
  remote?: { hook: string };
}

/** A trava do Codex vale tanto quanto o limite dos testes do servidor (10 min) mais uma folga: a chamada do Codex não traz timeout. */
export const CODEX_HEAVY_LEASE_S = 12 * 60;
/** A espera máxima do hook (13 min, no heavy-guard.mjs) cabe aqui. */
const CODEX_HEAVY_PRE_TIMEOUT_S = 15 * 60;
const CODEX_HEAVY_POST_TIMEOUT_S = 30;
/** O git-guard abre o shell do Codex, o node e até três `git`; na partida fria o hook chega a dezenas de segundos (ver tests/codexHooksE2e.test.ts), e estourar o prazo deixa o comando passar. */
const CODEX_GIT_PRE_TIMEOUT_S = 60;
/** O remote-guard só lê o comando e responde: 30 s cobrem a partida fria do node. */
const CODEX_REMOTE_PRE_TIMEOUT_S = 30;

/** A pasta de dados do Codex como ele a acha: `CODEX_HOME` (vazia vale como ausente; relativa, a partir da pasta onde o `codex` roda) ou `~/.codex`. */
function codexHomeDir(cwd: string, env: NodeJS.ProcessEnv, home: string): string {
  return env.CODEX_HOME ? path.resolve(cwd, env.CODEX_HOME) : path.join(home, '.codex');
}

/**
 * O `hooks.json` da conta do Codex (`$CODEX_HOME/hooks.json`, ou ~/.codex/hooks.json), ou null se não existe. Conta como existente qualquer
 * coisa no caminho (arquivo, pasta, link, mesmo que quebrado) e qualquer erro que não seja "não existe": sem provar que não há, é que há (falha
 * fechada, a flag de confiança não sai). `env` é o ambiente que o `codex` recebe (CODEX_HOME vem dele); `cwd`, a pasta onde ele roda. Ver `codexHeavyArgs`.
 */
export function accountHooksFile(cwd: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string | null {
  const file = path.join(codexHomeDir(cwd, env, home), 'hooks.json');
  try {
    lstatSync(file);
    return file;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : file;
  }
}

/**
 * Os `-c hooks.PreToolUse/PostToolUse` e a flag de confiança da fila de validação pesada. `command` é uma linha de shell que o Codex roda pelo
 * shell dele: no Windows o PowerShell (provado no 0.169.0: `powershell -NoProfile -Command`), no resto o sh. O `node` é o que roda o Claudio’s Club
 * (`process.execPath`, caminho absoluto), não o que o PATH achar: o hook roda FORA da sandbox, então não depende de qual `node` vem primeiro no
 * PATH da conversa. O PowerShell não executa uma string entre aspas sozinha (`"C:/Program Files/nodejs/node.exe" ...` dá erro de sintaxe,
 * provado no 0.169.0): precisa do `&` na frente; o sh não tem `&` assim.
 * Os caminhos vão entre aspas. Caminho com aspas, `$`, `%`, crase ou quebra de linha não cabe: sem fila (e sem a flag).
 * `accountHooks` (o que `accountHooksFile` achou): com ele, nada, nem a flag nem o hook (ver `CodexHeavyGuard`).
 * O Codex entrega o PostToolUse de um comando longo quando ele acaba (também o que sai com erro), então a trava solta no fim da suíte.
 */
export function codexHeavyArgs(g: CodexHeavyGuard | null | undefined, o: { accountHooks?: string | null; platform?: NodeJS.Platform } = {}): string[] {
  if (!g || o.accountHooks) return [];
  const slashes = (...ps: string[]) => ps.map((p) => p.replace(/\\/g, '/'));
  // Cada hook entra se os caminhos dele cabem entre aspas no shell; um que não cabe sai sozinho (o outro segue) e, sem nenhum, a flag não fica sozinha.
  const fits = (ps: string[]) => !ps.some((p) => /["`$%\r\n]/.test(p));
  const [node] = slashes(process.execPath);
  const exe = `${(o.platform ?? process.platform) === 'win32' ? '& ' : ''}"${node}"`;
  const group = (command: string, timeout: number) => `{matcher=${tomlString('Bash')},hooks=[{type=${tomlString('command')},command=${tomlString(command)},timeout=${timeout}}]}`;
  const heavy = slashes(g.hook, g.lockDir);
  const git = g.git ? slashes(g.git.hook, g.git.projectPath) : null;
  const heavyOk = fits([node!, ...heavy]);
  const gitOk = !!git && fits([node!, ...git]);
  const remote = g.remote ? slashes(g.remote.hook) : null;
  const remoteOk = !!remote && fits([node!, ...remote]);
  const run = (stage: 'pre' | 'post') => `${exe} "${heavy[0]}" "${heavy[1]}" ${stage} ${g.ownerPid} ${CODEX_HEAVY_LEASE_S}`;
  const pre = [
    ...(remoteOk ? [group(`${exe} "${remote![0]}"`, CODEX_REMOTE_PRE_TIMEOUT_S)] : []),
    ...(heavyOk ? [group(run('pre'), CODEX_HEAVY_PRE_TIMEOUT_S)] : []),
    ...(gitOk ? [group(`${exe} "${git![0]}" "${git![1]}"${g.git?.publish ? ' --publish' : ''}`, CODEX_GIT_PRE_TIMEOUT_S)] : []),
  ];
  if (!pre.length) return [];
  return [
    '--dangerously-bypass-hook-trust',
    '-c', `hooks.PreToolUse=[${pre.join(',')}]`,
    ...(heavyOk ? ['-c', `hooks.PostToolUse=[${group(run('post'), CODEX_HEAVY_POST_TIMEOUT_S)}]`] : []),
  ];
}

/** Nome do MCP do Chrome do usuário (Playwright MCP em modo extensão) na configuração do Codex. Ver `codexChromeMcpArgs`. */
export const CODEX_CHROME_MCP_NAME = 'myco-chrome';

/**
 * Os `-c mcp_servers.<nome>.*` de um MCP da conversa (command, args, cwd e aprovação). Igual para o SSH e para o Chrome. `enabled`: as
 * ferramentas que a conversa vê (allowlist, `enabled_tools`); ausente = o Codex não põe filtro.
 */
function codexMcpArgs(name: string, s: CodexMcpServer | null | undefined, enabled?: string[]): string[] {
  if (!s) return [];
  const key = `mcp_servers.${name}`;
  return [
    '-c', `${key}.command=${tomlString(s.command)}`,
    '-c', `${key}.args=[${s.args.map((a) => tomlString(a)).join(',')}]`,
    ...(s.cwd ? ['-c', `${key}.cwd=${tomlString(s.cwd.replace(/\\/g, '/'))}`] : []),
    '-c', `${key}.default_tools_approval_mode=${tomlString('approve')}`,
    ...(enabled ? ['-c', `${key}.enabled_tools=[${enabled.map((t) => tomlString(t)).join(',')}]`] : []),
    ...(s.envVars?.length ? ['-c', `${key}.env_vars=[${s.envVars.map((v) => tomlString(v)).join(',')}]`] : []),
  ];
}

/**
 * Os `-c mcp_servers.myco-ssh.*` da conversa. Só este MCP entra por aqui. `default_tools_approval_mode="approve"` é obrigatório no
 * `codex exec` (provado no 0.167): sem ele, com `approval_policy="never"`, o Codex recusa a chamada. Por isso a barreira é o próprio
 * MCP (conexões da ficha e `sshWrite`) e o texto da ficha, não a aprovação do Codex.
 */
export function codexSshMcpArgs(s: CodexMcpServer | null | undefined): string[] {
  return codexMcpArgs(CODEX_SSH_MCP_NAME, s, s?.enabledTools);
}

/**
 * Ferramentas do Playwright MCP que a conversa do Codex vê (`enabled_tools`, allowlist): navegar, ler (snapshot e screenshot), clicar,
 * digitar, abas e espera. Fica DE FORA, de propósito: código no processo do MCP (`browser_run_code_unsafe`), script na página
 * (`browser_evaluate`), cookies e armazenamento do navegador (`browser_cookie_*`, `browser_storage_state`, `*storage_*`), rede e rotas
 * (`browser_network_*`, `browser_route*`), upload e PDF de arquivo local (`browser_file_upload`, `browser_drop`, `browser_pdf_save`),
 * ferramentas que a página registra (`browser_webmcp_*`) e o resto (`browser_fill_form`, `browser_hover`, `browser_select_option`...).
 */
export const CHROME_MCP_TOOLS = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_tabs',
  'browser_wait_for',
];

/**
 * Os `-c mcp_servers.myco-chrome.*` da conversa: o Chrome do usuário (abas e logins) pelo Playwright MCP em modo extensão. Mesma regra de
 * aprovação do SSH (`approve`, ver `codexSshMcpArgs`): sem ela o Codex recusa a chamada. Por isso a barreira é a allowlist
 * (`CHROME_MCP_TOOLS`, o Codex não expõe as outras), a ficha (pedir o ok antes de enviar, publicar, comprar, apagar ou enviar formulário)
 * e a extensão, que pede a aprovação do usuário ao conectar. Com o token da extensão salvo (cofre, ver staff/chromeToken.ts), o MCP recebe a
 * variável pelo nome (`env_vars`, o valor vem do ambiente do Codex): o token não entra nos args. Sem o token, é o "Permitir" de sempre.
 * Só entra com "Permitir que o GPT use meu Chrome" ligada, ficha com Navegador e sem o MCP de SSH (ver launch.ts).
 */
export function codexChromeMcpArgs(s: CodexMcpServer | null | undefined): string[] {
  if (!s) return [];
  // Com lista da ficha, só as que estão na allowlist do Chrome (interseção: a ficha tira, não põe).
  const only = s.enabledTools;
  const enabled = only ? CHROME_MCP_TOOLS.filter((t) => only.includes(t)) : CHROME_MCP_TOOLS;
  return codexMcpArgs(CODEX_CHROME_MCP_NAME, s, enabled);
}

/** Variável de ambiente do token da extensão do Chrome (a que o Playwright MCP lê para pular o "Permitir"). */
export const CHROME_TOKEN_ENV = 'PLAYWRIGHT_MCP_EXTENSION_TOKEN';

/**
 * Quando o MCP do Chrome recebe o token (`env_vars`), o shell da conversa não pode recebê-lo: `shell_environment_policy.exclude` o tira do
 * ambiente do shell. Vale só nesta execução: substitui um `exclude` que o `config.toml` do usuário tenha (aceito, t-91bfc7). Os hooks do Codex
 * herdam o ambiente do processo e não passam por esta política: nenhum hook do Club registra o ambiente; o único que repassa é o git-guard, e
 * ele tira a variável do ambiente do git (ver `gitEnv` em scripts/hooks/git-guard-lib.mjs).
 */
export function codexShellEnvArgs(s: CodexMcpServer | null | undefined): string[] {
  if (!s?.envVars?.includes(CHROME_TOKEN_ENV)) return [];
  return ['-c', `shell_environment_policy.exclude=[${tomlString(CHROME_TOKEN_ENV)}]`];
}

/** Nome do navegador limpo (Playwright MCP com perfil em memória, sem logins) na configuração do Codex e no mcp.json do Claude. */
export const CLEAN_BROWSER_MCP_NAME = 'myco-navegador';

/**
 * Ferramentas do navegador limpo: as do Chrome do usuário, mais as que testam sem login (redimensionar, para ver o celular; console; passar o
 * mouse; selecionar). Perfil isolado, então nada do dono aparece nele. Continua de fora: código no processo do MCP, script na página, upload e
 * arrastar arquivo, PDF, cookies e armazenamento, rede e rotas, e as ferramentas que a página registra (webmcp).
 */
export const CLEAN_BROWSER_TOOLS = [...CHROME_MCP_TOOLS, 'browser_resize', 'browser_console_messages', 'browser_hover', 'browser_select_option'];

/**
 * Ferramentas do navegador limpo que o Claude não usa (`--disallowedTools`). No Claude não há allowlist de ferramenta de MCP, então se nega o que
 * roda código no processo do MCP ou mexe em arquivo local (um upload de `.env` passaria por cima das regras de segredo). É denylist: vale para a
 * versão do Playwright MCP fixada no package.json; uma ferramenta nova dele precisa ser revista aqui.
 */
export const CLEAN_BROWSER_DENIED = [
  'browser_run_code_unsafe',
  'browser_evaluate',
  'browser_file_upload',
  'browser_drop',
  'browser_pdf_save',
  'browser_storage_state',
  'browser_set_storage_state',
  'browser_route',
  'browser_network_state_set',
];

/** Os `-c mcp_servers.myco-navegador.*` da conversa do Codex (ver `codexMcpArgs`). Sem o MCP, nada. */
export function codexCleanBrowserMcpArgs(s: CodexMcpServer | null | undefined): string[] {
  return codexMcpArgs(CLEAN_BROWSER_MCP_NAME, s, CLEAN_BROWSER_TOOLS);
}

/**
 * MCP extra da conversa do Codex: os da biblioteca do Club e os da ficha (projeto, usuário ou local), montados em `codexMcpServers`
 * (server/staff/mcp.ts). Stdio: o comando e os argumentos (o lançador). http: a `url` e, com cabeçalho, `headersHelper` (o comando que imprime
 * o JSON dos cabeçalhos; é o mesmo formato do `headersHelper` do Claude Code, ver `quotedCommand`). Nunca valor de env ou cabeçalho aqui:
 * eles ficam no cofre ou no arquivo de lançamento da conversa, que a sandbox nega.
 */
export type CodexExtraMcp = { name: string; enabledTools?: string[] } & ({ command: string; args: string[] } | { url: string; headersHelper?: string });

/** Nome de MCP que o Codex aceita em `mcp_servers.<nome>`. Sem ponto: o ponto vira tabela aninhada no TOML. */
export const CODEX_EXTRA_MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Nomes que um MCP da biblioteca ou da ficha não pode usar no Codex: os internos (SSH, Chrome do usuário, navegador limpo, FTP e GPT) e o
 * "claude-in-chrome" (a chave do Chrome do Claude, ver mcpAccess.ts). Se um MCP do projeto tivesse um desses nomes, sobrescreveria o interno.
 */
export const CODEX_RESERVED_MCP_NAMES: ReadonlySet<string> = new Set([
  CODEX_SSH_MCP_NAME,
  CODEX_CHROME_MCP_NAME,
  CLEAN_BROWSER_MCP_NAME,
  FTP_MCP_NAME,
  GPT_MCP_NAME,
  MEMORIA_MCP_NAME,
  GIT_MCP_NAME,
  TAREFA_MCP_NAME,
  'claude-in-chrome',
]);

/**
 * Os `-c mcp_servers.<nome>.*` dos MCPs extras da conversa. Mesma regra de aprovação dos internos (`approve`, sem ela o `codex exec` recusa a
 * chamada), e `enabled_tools` só quando a ficha limita as ferramentas (`readonly`/`ask` com teste). Nome fora do padrão ou reservado é pulado
 * aqui também, por segurança: quem monta a lista já recusou, mas a linha de comando não depende disso.
 */
export function codexExtraMcpArgs(list: readonly CodexExtraMcp[] | undefined): string[] {
  return (list ?? [])
    .filter((m) => CODEX_EXTRA_MCP_NAME.test(m.name) && !CODEX_RESERVED_MCP_NAMES.has(m.name))
    .flatMap((m) => {
      const key = `mcp_servers.${m.name}`;
      const transport =
        'url' in m
          ? ['-c', `${key}.url=${tomlString(m.url)}`, ...(m.headersHelper ? ['-c', `${key}.http_headers_helper=${tomlString(m.headersHelper)}`] : [])]
          : ['-c', `${key}.command=${tomlString(m.command)}`, '-c', `${key}.args=[${m.args.map((a) => tomlString(a)).join(',')}]`];
      return [
        ...transport,
        '-c', `${key}.default_tools_approval_mode=${tomlString('approve')}`,
        ...(m.enabledTools ? ['-c', `${key}.enabled_tools=[${m.enabledTools.map((t) => tomlString(t)).join(',')}]`] : []),
      ];
    });
}

/** Um agent da ficha exposto ao Codex: o `spawn_agent` ganha `agent_type` com esse nome. */
export interface CodexAgentRole {
  name: string;
  description: string;
  /** Caminho do TOML com o `developer_instructions` do agent. */
  configFile: string;
}

/** Nome de agent aceito na linha de comando (vira parte da chave `agents.<nome>`). */
export const CODEX_AGENT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Os `-c agents.<nome>.*` dos agents da ficha. Fatos provados no Codex 0.167 (Windows):
 * - `--ignore-user-config` (sempre usado aqui) faz o Codex ignorar `<projeto>/.codex/agents`; já `-c agents.<nome>.description/config_file`
 *   funciona junto com ele e o filho roda com o `developer_instructions` do TOML.
 * - O TOML pode ficar numa pasta negada pela sandbox (`run/`): o Codex lê fora dela; o agente não lê nem grava.
 * - `sandbox_mode` no TOML NÃO restringe (vale o perfil de permissões do pai): "só leitura" é só por instrução.
 * - TOML inválido ou arquivo inexistente: o Codex só emite um item `error` ("Ignoring malformed agent role definition") e segue.
 * `agents.max_depth=1`: quem é chamado não chama outros agents (como no Claude).
 */
export function codexAgentArgs(roles: CodexAgentRole[] | undefined): string[] {
  const valid = (roles ?? []).filter((r) => CODEX_AGENT_NAME.test(r.name));
  if (!valid.length) return [];
  return [
    ...valid.flatMap((r) => [
      '-c', `agents.${r.name}.description=${tomlString(r.description)}`,
      '-c', `agents.${r.name}.config_file=${tomlString(r.configFile.replace(/\\/g, '/'))}`,
    ]),
    '-c', 'agents.max_depth=1',
  ];
}

/** O que o `chatSpawn` entrega para abrir uma conversa no Codex (no lugar dos argumentos do `claude`). */
export interface CodexSpawn {
  /** Autonomia da ficha: vira a sandbox (ver `sandboxFor`). */
  autonomy: Autonomy;
  model: string | null;
  effort: string | null;
  /** Identidade e ficha, para o `developer_instructions` (ou para o começo do prompt, se for grande: ver `instructionsInArgv`). */
  instructions: string;
  writableRoots: string[];
  /** A ficha do próprio funcionário (JSON, Markdown, histórico): fica só leitura na sandbox (ver `codexProfileArgs`). */
  readOnlyPaths: string[];
  /** O que o bloqueio de segredos precisa saber (a pasta da conversa vem do `cwd` do spawn). */
  secrets: Omit<CodexSecretContext, 'cwd'>;
  /** thread_id gravado da conversa; null = a primeira mensagem abre uma thread nova. */
  threadId: string | null;
  /** Endereço do Claudio’s Club para esta conversa (http://127.0.0.2:<porta>): vai em `MYCO_URL` no ambiente da execução. */
  mycoUrl: string;
  /** Onde o thread_id é gravado (e lido ao reabrir). */
  threadFile: string;
  /** Chamado quando o Codex dá o thread_id desta conversa (o registro de conversas do Club anota; ver sessionsRegistry.ts). */
  onThread?: (threadId: string) => void;
  /** "Permitir acesso à internet", lida a cada execução (ver `CodexProcess`). Ausente = desligada. */
  internetAccess?: () => Promise<boolean>;
  /** Token da extensão do Chrome (do cofre), ou null: vai ao ambiente do Codex, só quando o MCP do Chrome leva a variável. Nunca aos args. */
  chromeToken?: string | null;
  /** MCP de SSH da ficha (conexões SSH), ou null: sem ele. Ver `codexSshMcpArgs`. */
  sshMcp?: CodexMcpServer | null;
  /** MCP da memória da própria ficha (em `plan` e na revisão), ou null: sem ele. Ver `codexMemoriaMcpArgs`. */
  memoriaMcp?: CodexMcpServer | null;
  /** MCP de git (commit, push e PR fora da sandbox), ou null: sem ele. Ver `codexGitMcpArgs`. */
  gitMcp?: CodexMcpServer | null;
  /** Conversa de revisão de tarefa: a sandbox é sempre de só leitura, qualquer que seja a autonomia (e a que a tela mudar depois). */
  readOnly?: boolean;
  /**
   * Conversa de consulta de outro projeto (server/consult/): `read-only` fixa, SEM rede (nem a API do Club), sem MCP, sem agents, sem fila pesada, sem busca na web e com as negações de
   * `CodexConsultPolicy`. Vale a cada execução, e `buildCodexArgs` ignora o que os outros campos disserem (não depende de quem monta o spawn).
   */
  consult?: CodexConsultPolicy;
  /** MCP do Chrome do usuário (só sem SSH na conversa), ou null: sem ele. Ver `codexChromeMcpArgs`. */
  chromeMcp?: CodexMcpServer | null;
  /** MCP do navegador limpo (sem logins; ver `codexCleanBrowserMcpArgs`), ou null: sem ele. */
  cleanMcp?: CodexMcpServer | null;
  /** MCPs da biblioteca e da ficha (projeto, usuário, local), já montados em `codexMcpServers`. Ver `codexExtraMcpArgs`. */
  extraMcps?: CodexExtraMcp[];
  /** Arquivo de lançamento desses MCPs (`codex-mcp.json`), ou null: o CodexProcess o apaga quando a conversa fecha. */
  mcpSnapshotFile?: string | null;
  /** Agents da ficha (executor, pesquisador, revisor…) como subagents do Codex, com o TOML já gravado. Vazio = sem subagents. Ver `codexAgentArgs`. */
  agents: CodexAgentRole[];
  /** A fila de validação pesada no terminal (hook heavy-guard), ou null: sem ela. Ver `codexHeavyArgs`. */
  heavyGuard?: CodexHeavyGuard | null;
}

/**
 * O bloqueio de segredos: a pasta do projeto e a pasta pessoal valem as da pasta de trabalho e desta máquina quando faltam, mas a pasta de
 * dados do Claudio’s Club (`mycoHome`, que respeita o MYCO_HOME) é obrigatória: um padrão `~/.myco` ignoraria o MYCO_HOME em silêncio.
 */
export type CodexSecrets = Partial<Omit<CodexSecretContext, 'cwd' | 'mycoHome'>> & Pick<CodexSecretContext, 'mycoHome'>;

export interface CodexRunOptions {
  /** Pasta de trabalho (o `cwd` do processo; na primeira execução vai também em `-C`). */
  cwd: string;
  model?: string | null;
  effort?: string | null;
  sandbox: CodexSandbox;
  /**
   * Texto da ficha, vai em `developer_instructions` (a cada execução: a retomada usa a ficha atual) enquanto couber na linha de comando
   * (ver `instructionsInArgv`); passando do limite, não vai aqui: quem chama manda no começo do prompt da primeira mensagem.
   */
  instructions?: string | null;
  /** Pastas extras com escrita no modo de escrita (a pasta das fichas, quando a conversa roda numa worktree). */
  writableRoots?: string[];
  /** Arquivos e pastas da ficha do funcionário que ficam só leitura no modo de escrita (os que existem). */
  readOnlyPaths?: string[];
  /** Para o bloqueio de segredos (ver `codexSafetyArgs`). */
  secrets: CodexSecrets;
  /** `loopback`: a API do Claudio’s Club por curl, só em 127.0.0.2 (só com o `network_proxy` conferido, ver codexEnv.ts). `off`: sem rede nenhuma. */
  network: 'off' | 'loopback';
  /** "Permitir acesso à internet" (busca na web do Codex). Sem ele, desligada: falha fechada. O terminal segue sem rede (`network`). */
  internetAccess?: boolean;
  /** thread_id da conversa: com ele, `exec resume`; sem, uma conversa nova. */
  threadId?: string | null;
  /** Sistema (os testes trocam): no Windows as instruções nunca vão na linha de comando. */
  platform?: NodeJS.Platform;
  /** MCP de SSH da ficha (só conexões SSH; null = sem ele). Ver `codexSshMcpArgs`. */
  sshMcp?: CodexMcpServer | null;
  /** MCP da memória da própria ficha (só em `plan`; null = sem ele). Ver `codexMemoriaMcpArgs`. */
  memoriaMcp?: CodexMcpServer | null;
  /** MCP de git (null = sem ele). Ver `codexGitMcpArgs`. */
  gitMcp?: CodexMcpServer | null;
  /** MCP do Chrome do usuário (null = sem ele). Ver `codexChromeMcpArgs`. */
  chromeMcp?: CodexMcpServer | null;
  /** MCP do navegador limpo (null = sem ele). Ver `codexCleanBrowserMcpArgs`. */
  cleanMcp?: CodexMcpServer | null;
  /** MCPs da biblioteca e da ficha (projeto, usuário, local); ausente = nenhum. Ver `codexExtraMcpArgs`. */
  extraMcps?: CodexExtraMcp[];
  /** Agents da ficha como subagents do Codex (ver `codexAgentArgs`); vale na primeira execução e no resume. */
  agents?: CodexAgentRole[];
  /** A fila de validação pesada no terminal (ver `codexHeavyArgs`); ausente = sem ela. */
  heavyGuard?: CodexHeavyGuard | null;
  /** Conversa de consulta: ver `CodexSpawn.consult`. Com ela, `sandbox` e `network` são ignorados (sempre `read-only` e `off`) e nada de MCP, agents nem fila pesada entra. */
  consult?: CodexConsultPolicy;
  /** O ambiente que o `codex` vai receber (de onde sai o CODEX_HOME para achar o hooks.json da conta); ausente = o do servidor. */
  env?: NodeJS.ProcessEnv;
  /** A conta tem `hooks.json` e a fila ficou de fora desta execução (sem a flag de confiança e sem o hook): quem chama avisa. Ver `accountHooksFile`. */
  onHeavyGuardOff?: (hooksFile: string) => void;
  /** Imagens anexadas à mensagem (arquivos já gravados): cada uma em `--image=`. Caminho com vírgula não vai (o Codex parte o valor na vírgula). */
  images?: string[];
}

/**
 * Limite do `developer_instructions` na linha de comando. O Linux recusa um argumento acima de 128 KB (`MAX_ARG_STRLEN`) e o Windows, a
 * linha inteira acima de ~32 KB: o texto passa de 24 KB, vai no começo do prompt. Não há arquivo para isso no Codex (0.167.0): só
 * `model_instructions_file`, que TROCA as instruções base do Codex em vez de somar, e `AGENTS.md`, que mora na pasta do projeto.
 */
export const CODEX_ARGV_INSTRUCTIONS_MAX = 24 * 1024;

/** As instruções cabem na linha de comando? Nunca no Windows (a linha toda tem ~32 KB e leva também o perfil e o resto). */
export function instructionsInArgv(text: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32' && Buffer.byteLength(tomlString(text), 'utf8') <= CODEX_ARGV_INSTRUCTIONS_MAX;
}

/** A ficha no começo do prompt da primeira mensagem (o histórico da conversa a guarda; as seguintes não a repetem). */
export function promptWithInstructions(instructions: string, prompt: string): string {
  return [
    '[Instruções desta conversa: a identidade e a ficha do funcionário. Valem para todas as mensagens, não só para esta.]',
    instructions.trim(),
    '[Fim das instruções. A mensagem começa abaixo.]',
    prompt,
  ].join('\n\n');
}

/**
 * No Windows a sandbox padrão do Codex (restrita, sem admin) recusa rodar com negações de segredo. A elevada impõe o bloqueio pelo Windows;
 * ela precisa de uma preparação única com administrador (o app do Codex para Windows já faz). Sem ela o Codex falha com a mensagem dele,
 * e a conversa mostra o erro: falha fechada, nunca roda sem sandbox. Vale para o motor e para o myco-gpt (gptMcp.ts).
 */
export function codexWindowsSandboxArgs(platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'win32' ? ['-c', `windows.sandbox=${tomlString('elevated')}`] : [];
}

/**
 * Argumentos depois de `codex`. O prompt vai pelo stdin (`-`). Segurança (config do usuário, conectores, busca na web, aprovação, sandbox,
 * segredos e rede) vem toda de `codexSafetyArgs`, igual na primeira execução e no `resume` (que não aceita `-s` nem `-C`: a pasta é a do
 * processo). A rede é a que quem chama manda (`network`): `loopback` só depois de conferir o `network_proxy` (ver codexEnv.ts).
 * Com o MCP de SSH anexado, a busca na web fica DESLIGADA mesmo com "Permitir acesso à internet": por ela o conteúdo dos servidores
 * podia sair para fora (canal de vazamento). A ficha diz isso (ver ficha.ts).
 */
export function buildCodexArgs(o: CodexRunOptions): string[] {
  const resume = !!o.threadId;
  const args = ['exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check'];
  if (!resume) args.push('-C', o.cwd);
  if (o.model) args.push('-m', o.model);
  if (o.effort) args.push('-c', `model_reasoning_effort=${tomlString(o.effort)}`);
  // Consulta: a sandbox, a rede e as ferramentas são as da consulta, e não as que o chamador montou (sempre só leitura, sem rede, sem MCP, sem agents, sem fila pesada, sem busca na web).
  const bare = !!o.consult;
  args.push(
    ...codexSafetyArgs({
      mode: bare ? 'read-only' : o.sandbox,
      cwd: o.cwd,
      projectPath: o.secrets.projectPath ?? o.cwd,
      home: o.secrets.home ?? os.homedir(),
      mycoHome: o.secrets.mycoHome,
      network: bare ? 'off' : o.network,
      webSearch: !bare && o.internetAccess === true && !o.sshMcp,
      writableRoots: bare ? [] : o.writableRoots,
      readOnlyPaths: bare ? [] : o.readOnlyPaths,
      consult: o.consult,
    }),
  );
  args.push(...codexWindowsSandboxArgs(o.platform));
  if (!bare) {
    args.push(...codexSshMcpArgs(o.sshMcp));
    args.push(...codexMemoriaMcpArgs(o.memoriaMcp));
    args.push(...codexGitMcpArgs(o.gitMcp));
    args.push(...codexChromeMcpArgs(o.chromeMcp), ...codexShellEnvArgs(o.chromeMcp));
    args.push(...codexCleanBrowserMcpArgs(o.cleanMcp));
    args.push(...codexExtraMcpArgs(o.extraMcps));
    args.push(...codexAgentArgs(o.agents));
    // A cada execução (o hooks.json pode surgir no meio da conversa): com ele na conta, nem a flag de confiança nem o hook.
    const accountHooks = o.heavyGuard ? accountHooksFile(o.cwd, o.env) : null;
    if (accountHooks) o.onHeavyGuardOff?.(accountHooks);
    args.push(...codexHeavyArgs(o.heavyGuard, { accountHooks, platform: o.platform }));
  }
  if (o.instructions && instructionsInArgv(o.instructions, o.platform)) args.push('-c', `developer_instructions=${tomlString(o.instructions)}`);
  // Com `=`, o valor acaba ali: o `-` (e o thread_id) não viram imagem.
  for (const img of o.images ?? []) if (!img.includes(',')) args.push(`--image=${img}`);
  if (resume) args.push(o.threadId!);
  args.push('-');
  return args;
}
