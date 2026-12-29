import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GitOpts, GitRun } from '../autoCommit';

// O git e o gh do MCP de git (gitMcp.ts), que rodam FORA da sandbox do Codex, com as credenciais do dono. Tudo que o repositório poderia
// transformar em execução de código (hooks, fsmonitor, filtros, helpers de credencial, ssh, alias, pager, editor, diff externo) fica de fora:
//   - ambiente por lista de permitidos (nada de GIT_*, MYCO_TOKEN, CLAUDE*, ANTHROPIC*, GH_HOST de fora);
//   - `-c` na linha de comando (vale mais que qualquer arquivo de config): hooks numa pasta vazia, sem fsmonitor, sem gc em segundo plano;
//   - a config LOCAL do repositório (e a da worktree) só pode ter as chaves de `LOCAL_OK`: qualquer outra recusa a chamada, citando a chave.
// A config global e a do sistema são do dono (é delas que vêm a identidade e o helper de credencial) e valem como estão.

export class GitMcpError extends Error {}

/** Branches em que nunca se dá push (comparação sem diferenciar maiúsculas), além do branch padrão do `origin`. */
export const PROTECTED_BRANCHES = ['main', 'master'];

/** Variáveis do ambiente do MCP que seguem para o git e o gh (nome em minúsculas). O resto sai. */
const ENV_KEEP = new Set(
  [
    'PATH', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'USERNAME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL',
    'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ALLUSERSPROFILE', 'COMPUTERNAME', 'USERDOMAIN',
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN',
  ].map((k) => k.toLowerCase()),
);

export interface SafeEnvOptions {
  /** O ambiente de onde sai a lista de permitidos (os testes trocam; padrão process.env). */
  parentEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  /** Protocolos que o git aceita (`GIT_ALLOW_PROTOCOL`). Padrão `https:ssh`; os testes de push num remoto local acrescentam `file`. */
  allowProtocols?: string;
}

/** O ambiente do git e do gh: só a lista de permitidos, a pasta pessoal refeita pelo sistema e as travas. */
export function safeEnv(o: SafeEnvOptions = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(o.parentEnv ?? process.env)) if (v !== undefined && ENV_KEEP.has(k.toLowerCase())) out[k] = v;
  // O MCP pode nascer com um ambiente enxuto (o Codex filtra o dos MCPs): o Git Credential Manager e o gh precisam da pasta pessoal.
  const home = o.home ?? os.homedir();
  out.HOME ??= home;
  if ((o.platform ?? process.platform) === 'win32') {
    out.USERPROFILE ??= home;
    out.APPDATA ??= path.join(home, 'AppData', 'Roaming');
    out.LOCALAPPDATA ??= path.join(home, 'AppData', 'Local');
  }
  return {
    ...out,
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    GIT_PAGER: 'cat',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ALLOW_PROTOCOL: o.allowProtocols ?? 'https:ssh',
    GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_HOST: 'github.com',
    NO_COLOR: '1',
  };
}

/** As chaves que a config local de um repositório pode ter (como `git config --list` as escreve: seção e variável em minúsculas). */
const LOCAL_OK: RegExp[] = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|symlinks|autocrlf|eol|safecrlf|precomposeunicode|longpaths)$/,
  /^extensions\.worktreeconfig$/,
  /^remote\..+\.(url|fetch|pushurl)$/,
  /^remote\..+\.gh-resolved$/,
  /^branch\..+\.(remote|merge|rebase|pushremote|description|vscode-merge-base|github-pr-owner-number|gh-merge-base)$/,
  /^user\.(name|email|signingkey)$/,
  /^submodule\..+\.(url|active|branch)$/,
];

/**
 * Recusa o repositório cuja config local (ou da worktree) tem chave fora de `LOCAL_OK`: `filter.*`, `credential.*`, `core.fsmonitor`,
 * `core.sshCommand`, `url.*.insteadOf`, `include*`, `alias.*`, `diff.*.command`, `remote.*.vcs`… viram código rodando com as credenciais do dono.
 */
export async function assertSafeConfig(run: GitRun, cwd: string): Promise<void> {
  const raw = await run(cwd, ['config', '--list', '--show-scope', '-z']);
  // Com `-z`, cada entrada é `escopo NUL chave NL valor NUL` (chave sem valor: sem o NL).
  const parts = raw.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i]!;
    if (scope !== 'local' && scope !== 'worktree') continue;
    const entry = parts[i + 1]!;
    const nl = entry.indexOf('\n');
    const key = (nl < 0 ? entry : entry.slice(0, nl)).toLowerCase();
    if (!LOCAL_OK.some((re) => re.test(key))) {
      throw new GitMcpError(`a config do repositório tem "${key.slice(0, 80)}" (escopo ${scope}), que pode rodar código com as suas credenciais: recuso. O dono precisa tirá-la do .git/config.`);
    }
  }
}

const realPath = (p: string): Promise<string> => fs.realpath(p).catch(() => path.resolve(p));
const sameDir = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** O `--git-common-dir` de uma pasta, absoluto e real (o git resolve o gitdir de uma worktree até o `.git` do repositório principal). */
async function commonDirOf(run: GitRun, cwd: string): Promise<string | null> {
  const out = (await run(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => '')).trim();
  return out ? realPath(path.resolve(cwd, out)) : null;
}

/**
 * Recusa a pasta de trabalho cujo repositório não é o do projeto. Numa worktree o `.git` é um ARQUIVO (`gitdir: …`) dentro do checkout, que o agente pode
 * reescrever para um repositório falso (config com `remote.origin.url` de outro repo do dono, só com chaves de `LOCAL_OK`): sem esta conferência, o push
 * sairia com as credenciais do dono para lá. O `.git` do projeto é a referência (a pasta `.git` do projeto, ou, se o projeto não a tem como pasta, o que o git
 * resolve a partir dele). Vem ANTES de `assertSafeConfig`: a config conferida tem de ser a do repositório certo.
 */
export async function assertProjectRepo(run: GitRun, root: string, projectPath: string, strict = false): Promise<void> {
  const own = path.join(projectPath, '.git');
  const hasOwn = await fs.stat(own).then((s) => s.isDirectory(), () => false);
  // `strict` (repo extra declarado pelo dono): o clone tem de ter o `.git` como PASTA; sem ela não há referência que um arquivo `.git` forjado não consiga redirecionar.
  if (strict && !hasOwn) throw new GitMcpError('o repositório declarado não tem o .git como pasta (clone próprio): recuso. O dono precisa corrigir o clone.');
  const expected = hasOwn ? await realPath(own) : await commonDirOf(run, projectPath);
  const actual = await commonDirOf(run, root);
  if (!actual) throw new GitMcpError('a pasta de trabalho não é um repositório git: recuso.');
  if (!expected || !sameDir(actual, expected)) {
    throw new GitMcpError('o repositório desta pasta de trabalho não é o do projeto (o arquivo .git aponta para outro lugar): recuso. O dono precisa corrigir o .git da pasta.');
  }
}

/**
 * O caminho de um repo extra declarado (relativo à pasta do projeto) na forma canônica, com "/": sem barra no começo, letra de unidade, "..", ".git", NUL ou controle, e fora de `.claude` e
 * `.myco`. Null se não vale. Serve à declaração (server/projectRepos.ts) e ao MCP, que o relê da política da conversa.
 */
export function safeRepoRel(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 200 || /[\x00-\x1f\x7f:]/.test(raw)) return null;
  const norm = raw.replace(/\\/g, '/');
  if (norm.startsWith('/')) return null;
  const parts = norm.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.some((s) => s === '..' || s.toLowerCase() === '.git' || /[\s.]$/.test(s))) return null;
  if (['.claude', '.myco'].includes(parts[0]!.toLowerCase())) return null;
  return parts.join('/');
}

export interface SafeToolsOptions extends SafeEnvOptions {
  /** Pasta vazia dos hooks (`core.hooksPath`): nenhum hook roda. */
  hooksDir: string;
  gitBin?: string;
  ghBin?: string;
}

/** O que vai antes de todo comando do git. */
const gitOverrides = (hooksDir: string): string[] => [
  '-c', `core.hooksPath=${hooksDir.replace(/\\/g, '/')}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.pager=cat',
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
  '-c', 'diff.ignoreSubmodules=all',
  '-c', 'status.ignoreSubmodules=all',
];

/** O git e o gh com as travas acima. O `GitRun` serve também ao `commitPaths`/`inspectRepo` do autoCommit. */
export function createSafeTools(o: SafeToolsOptions): { git: GitRun; gh: (args: string[], input?: string) => Promise<string> } {
  const exec = (bin: string, args: string[], cwd: string, opts: GitOpts = {}): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = execFile(
        bin,
        args,
        { cwd, env: { ...safeEnv(o), ...opts.env }, windowsHide: true, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) reject(new Error([stderr, stdout].map((s) => s.trim()).filter(Boolean).join('\n') || err.message));
          else resolve(stdout);
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(opts.input ?? '');
    });
  const overrides = gitOverrides(o.hooksDir);
  return {
    git: (cwd, args, opts) => exec(o.gitBin ?? 'git', [...overrides, '-C', cwd, ...args], cwd, opts),
    // O gh roda numa pasta sem repositório (a vazia dos hooks): com `-R` e `--head` ele não precisa do git do projeto, e a config local não o alcança.
    gh: (args, input) => exec(o.ghBin ?? 'gh', args, o.hooksDir, { input, timeoutMs: 60_000 }),
  };
}

const NAME = '[A-Za-z0-9_.-]{1,100}';
const GITHUB_URLS = [
  new RegExp(`^https://github\\.com/(${NAME})/(${NAME}?)(?:\\.git)?/?$`),
  new RegExp(`^git@github\\.com:(${NAME})/(${NAME}?)(?:\\.git)?$`),
  new RegExp(`^ssh://git@github\\.com/(${NAME})/(${NAME}?)(?:\\.git)?/?$`),
];

/** `owner/repo` de uma URL do GitHub (https, `git@github.com:` ou `ssh://git@github.com/`, sem usuário e senha na URL), ou null para qualquer outra. */
export function githubRepoOf(url: string): { owner: string; repo: string } | null {
  for (const re of GITHUB_URLS) {
    const m = re.exec(url.trim());
    if (m && !/^\.+$/.test(m[1]!) && !/^\.+$/.test(m[2]!)) return { owner: m[1]!, repo: m[2]! };
  }
  return null;
}

/** Nome de branch aceito para o push: letras, números, `.`, `_`, `-` e `/`; sem `..`, sem `//`, sem prefixo de ref e sem `.lock` no fim. */
export function validBranchName(name: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(name) &&
    !name.includes('..') &&
    !name.includes('//') &&
    !/[./]$/.test(name) &&
    !/\.lock(\/|$)/.test(name) &&
    !/^(refs|heads|tags|remotes)\//i.test(name)
  );
}

export const isProtectedBranch = (name: string, defaultBranch: string | null): boolean =>
  [...PROTECTED_BRANCHES, ...(defaultBranch ? [defaultBranch] : [])].some((p) => p.toLowerCase() === name.toLowerCase());

export interface GithubDirQuery {
  /** Refs locais do que vai sair (o `HEAD`, `refs/heads/<b>`). */
  heads: string[];
  /** Branches que também valem como head, lidos no remoto (a PR leva o que o GitHub tem, não a cópia local). Os que o remoto não tem são ignorados. */
  remoteHeads?: string[];
  /** Candidatas a base, em ordem: vale a primeira que o remoto tem. */
  bases: Array<string | null>;
  retry?: RetryOptions;
  /** O relógio do disjuntor da rede (os testes trocam). */
  now?: () => number;
}

/**
 * O que a consulta muda em `.github/` desde o que o remoto já tem (diff de três pontos: só o que é dos heads; com mais de um head, a união). A base e os `remoteHeads` vêm do
 * REMOTO de verdade (`git ls-remote` na URL de push do `origin`, com o objeto trazido por `git fetch <sha>` se faltar), nunca do `refs/remotes/origin/*` local: quem tem shell
 * no projeto forja essa ref com `git update-ref` e esvazia o diff. Heads locais que não existem são ignorados. Null: sem base no remoto ou sem head para comparar (fail closed:
 * quem chama recusa). Lança se o remoto não responde (idem). Só olha `.github/` (workflows, actions compostas): código fora dele que o workflow executa roda no CI como em
 * qualquer push (risco aceito, SPEC "Desempenho" 9).
 */
export async function githubDirChanges(git: GitRun, dir: string, q: GithubDirQuery): Promise<string[] | null> {
  const isSha = (s: string) => /^[0-9a-f]{40}$/.test(s);
  const resolve = async (ref: string): Promise<string> => {
    const sha = (await git(dir, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).catch(() => '')).trim();
    return isSha(sha) ? sha : '';
  };
  // A URL de push (a que o push usa e o `originRepo` conferiu), não a de busca: `remote.origin.url` pode apontar para outro lugar.
  const url = (await git(dir, ['remote', 'get-url', '--push', 'origin'])).split(/\r?\n/)[0]!.trim();
  if (!url) return null;
  /** O commit de `refs/heads/<branch>` no remoto, já presente no repositório local; '' se o remoto não tem o branch. */
  const remoteCommit = async (branch: string): Promise<string> => {
    if (!validBranchName(branch)) return '';
    const listed = await withNetworkRetry(() => git(dir, ['ls-remote', '--', url, `refs/heads/${branch}`], { timeoutMs: 60_000 }), q.retry, q.now);
    const sha = listed.split(/\r?\n/).map((l) => l.split('\t')).find(([, ref]) => ref?.trim() === `refs/heads/${branch}`)?.[0]?.trim() ?? '';
    if (!isSha(sha)) return '';
    if (await resolve(sha)) return sha;
    await withNetworkRetry(() => git(dir, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', url, sha], { timeoutMs: 120_000 }), q.retry, q.now);
    return await resolve(sha);
  };
  let base = '';
  for (const b of q.bases) {
    if (b && validBranchName(b) && (base = await remoteCommit(b))) break;
  }
  if (!base) return null;
  const refs: string[] = [];
  for (const head of q.heads) if (await resolve(head)) refs.push(head);
  for (const b of q.remoteHeads ?? []) {
    const sha = await remoteCommit(b);
    if (sha) refs.push(sha);
  }
  const files = new Set<string>();
  for (const head of refs) {
    const out = await git(dir, ['diff', '--name-only', `${base}...${head}`, '--', '.github']);
    for (const l of out.split(/\r?\n/)) if (l.trim()) files.add(l.trim());
  }
  return refs.length ? [...files] : null;
}

/** Falha de rede que vale tentar de novo (DNS, conexão, timeout, 5xx); rejeição do servidor, autenticação e o resto não. */
export const isTransientGitError = (err: unknown): boolean =>
  /could not resolve host|no such host|connection (timed out|reset|refused)|timed out|i\/o timeout|handshake timeout|rpc failed|early eof|unexpected disconnect|remote end hung up|http 5\d\d|returned error: 5\d\d|temporary failure|network is unreachable/i.test(
    (err as Error)?.message ?? '',
  );

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  rand?: () => number;
}

/** Disjuntor do processo: depois de 3 falhas de rede seguidas, recusa por 60 s (o MCP vive uma conversa; o estado não passa disso). */
const breaker = { fails: 0, openUntil: 0 };
const BREAKER_MS = 60_000;
export const resetBreaker = (): void => {
  breaker.fails = 0;
  breaker.openUntil = 0;
};

/**
 * Chamada de rede (push, gh): até 3 tentativas com espera exponencial (1 s, 2 s) e jitter, só para falha de rede. Rejeição do servidor e
 * erro de autenticação voltam na hora. `now` entra por parâmetro para os testes.
 */
export async function withNetworkRetry<T>(fn: () => Promise<T>, o: RetryOptions = {}, now: () => number = Date.now): Promise<T> {
  if (now() < breaker.openUntil) throw new GitMcpError('a rede falhou várias vezes seguidas: tente de novo em cerca de 1 minuto');
  const attempts = o.attempts ?? 3;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const rand = o.rand ?? Math.random;
  for (let i = 1; ; i++) {
    try {
      const out = await fn();
      breaker.fails = 0;
      return out;
    } catch (err) {
      if (!isTransientGitError(err)) throw err;
      if (++breaker.fails >= 3) breaker.openUntil = now() + BREAKER_MS;
      if (i >= attempts) throw err;
      await sleep((o.baseMs ?? 1000) * 2 ** (i - 1) * (0.8 + rand() * 0.4));
    }
  }
}
