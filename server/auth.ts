import { execFile, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AuthStatus } from '../shared/model';
import { openTerminal } from './terminal';

// O Claudio’s Club nunca lê credenciais: pergunta ao próprio `claude` se está logado e, se não estiver,
// abre um terminal com `claude auth login` para o usuário entrar pela assinatura.

const StatusOutput = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().optional(),
});

/**
 * Ambiente sem variáveis do Claude/Anthropic. Herdadas do app desktop, elas desviam o CLI para a
 * autenticação do app; e `ANTHROPIC_API_KEY` faria as sessões cobrarem pela API em vez da assinatura.
 */
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)));
}

/** Sem o `MYCO_TOKEN` herdado: se o servidor sobe de dentro de uma conversa (teste, `npm run dev`), a conversa sem token não leva o de quem o abriu. */
export function withoutMycoToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { MYCO_TOKEN: _, ...rest } = env;
  return rest;
}

/** Sem o token da extensão do Chrome herdado: o do cofre entra só na execução que tem o MCP do Chrome (ver codexProcess.ts). */
export function withoutChromeToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { PLAYWRIGHT_MCP_EXTENSION_TOKEN: _, ...rest } = env;
  return rest;
}

/** Pasta de config do gh que não existe: o gh do agente não acha o login do dono (o do keyring não entra sem o arquivo de hosts). */
export const AGENT_GH_CONFIG_DIR = join(tmpdir(), 'myco-agente-sem-gh');

// Variáveis que levam a credencial do dono ou trocam o caminho de rede do git (f-a6adc1). O SSH do GitHub também cai aqui: sem o GIT_SSH_COMMAND e com o
// insteadOf abaixo, o agente não usa a chave dele. O SSH_AUTH_SOCK fica (outras ferramentas dele usam o agente de chaves; o SSH do GitHub é reescrito).
const AGENT_GIT_DROP = /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_CONFIG_DIR|GIT_ASKPASS|SSH_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_CONFIG.*|GIT_CREDENTIAL.*|GCM_.*)$/i;

/**
 * Ambiente do terminal do agente (Claude e Codex) sem a credencial do GitHub do dono: o gh não acha o login, o helper de credencial do Git é zerado (`credential.helper=`)
 * e o SSH do GitHub vira HTTPS (sem credencial, o push falha; o fetch de repo público segue). Quem publica é o MCP de git, que monta o ambiente pela lista de permitidos
 * (server/staff/gitSafe.ts, sem GIT_* nem GH_*) e não herda isto; o servidor do Club também não usa este ambiente.
 * `publish` (a ficha tem "Pode publicar pelo terminal", t-f0c4af): a credencial fica (token, helper, login do gh, SSH); só os avisos que travariam esperando resposta seguem desligados.
 * O que o terminal pode fazer com ela é do git-guard (`--publish`); o hook não é barreira completa, então a chave é um voto de confiança (SECURITY.md).
 */
export function agentGitEnv(env: NodeJS.ProcessEnv, o: { publish?: boolean } = {}): NodeJS.ProcessEnv {
  if (o.publish) return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' };
  return {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => !AGENT_GIT_DROP.test(k))),
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1',
    GH_CONFIG_DIR: AGENT_GH_CONFIG_DIR,
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'url.https://github.com/.insteadOf',
    GIT_CONFIG_VALUE_1: 'git@github.com:',
    GIT_CONFIG_KEY_2: 'url.https://github.com/.insteadOf',
    GIT_CONFIG_VALUE_2: 'ssh://git@github.com/',
  };
}

/** Lê o JSON do `claude auth status`. Null quando não dá para ler (timeout, saída vazia, JSON fora do formato): isso não é "deslogado". */
export function parseAuthStatus(stdout: string, checkedAt = new Date()): AuthStatus | null {
  const json = stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1);
  let parsed: z.ZodSafeParseResult<z.infer<typeof StatusOutput>>;
  try {
    parsed = StatusOutput.safeParse(JSON.parse(json));
  } catch {
    return null;
  }
  if (!parsed.success) return null;
  const { loggedIn, authMethod = null } = parsed.data;
  return {
    cliFound: true,
    loggedIn,
    authMethod,
    subscription: loggedIn && !/console|api/i.test(authMethod ?? ''),
    error: null,
    checkedAt: checkedAt.toISOString(),
  };
}

/**
 * Quanto o status do login vale sem perguntar de novo. Cada pergunta sobe o CLI do `claude` inteiro (centenas de MB; no HDD, segundos), e o selo da
 * barra relê a cada minuto por aba: com 20 s, era um `claude` novo por minuto à toa. O login muda raramente, e o fluxo de entrar pede `fresh`.
 */
const AUTH_TTL_MS = 5 * 60_000;
let cache: { at: number; life: { ttl: number }; status: Promise<AuthStatus> } | null = null;
/** Consulta que falhou (timeout, saída que não é JSON) fica pouco tempo guardada: a próxima pergunta vem logo. */
const AUTH_FAIL_TTL_MS = 30_000;
/** Último status lido com sucesso: uma consulta que falha mantém este, em vez de virar "deslogado". */
let lastKnown: AuthStatus | null = null;

/**
 * Sessão recusada num turno (login expirado, ver `isAuthFailure`): desde quando. O `claude auth status` segue dizendo `loggedIn: true` enquanto a credencial
 * existir, mesmo com o refresh do OAuth falhando, então este sinal manda no selo (`getAuthStatus`) até um turno concluir (`clearAuthExpired`). O login de
 * verdade (o que o retomar usa) continua sendo o do CLI cru (`getRawAuthStatus`).
 */
let expiredSince: string | null = null;

/** Marca a sessão como expirada e descarta o cache: a próxima consulta já mostra. Repetir não muda a data da primeira falha. */
export function markAuthExpired(at = new Date()): void {
  expiredSince ??= at.toISOString();
  cache = null;
}

/** Um turno do Claude concluiu: o token funciona, então a sessão não está mais expirada. */
export function clearAuthExpired(): void {
  expiredSince = null;
}

export function authExpiredSince(): string | null {
  return expiredSince;
}

/**
 * O login pelo botão: a data de modificação da credencial do CLI (`~/.claude/.credentials.json`, só o metadado; o conteúdo nunca é lido) no momento em que o terminal
 * de login abriu. Quando ela passa dessa, o login foi refeito e o sinal sai na próxima leitura crua. O CLI em si não diz se a sessão é nova (o JSON não tem validade).
 * Sem o arquivo (outro sistema, p.ex. chaveiro), o login não limpa: sai com um turno concluído.
 */
const CREDENTIALS_FILE = join(homedir(), '.claude', '.credentials.json');
let statCredentials = (): number | null => {
  try {
    return statSync(CREDENTIALS_FILE).mtimeMs;
  } catch {
    return null;
  }
};
let loginArmed: { mtimeMs: number } | null = null;

/** Teste: troca a leitura da data da credencial (`null` volta à real). */
export function setCredentialsStatForTest(fn: (() => number | null) | null): void {
  statCredentials = fn ?? ((): number | null => null);
}

function noteLoginDone(status: AuthStatus): void {
  if (!loginArmed || !expiredSince || !status.loggedIn || !status.subscription) return;
  const mtime = statCredentials();
  if (mtime === null || mtime <= loginArmed.mtimeMs) return;
  loginArmed = null;
  clearAuthExpired();
}

/** O status que o selo mostra: o do CLI, com a sessão recusada por um turno (`markAuthExpired`) por cima. */
export async function getAuthStatus(opts: { fresh?: boolean } = {}): Promise<AuthStatus> {
  return withAuthExpired(await getRawAuthStatus(opts));
}

/** Põe o sinal de sessão expirada por cima de um status cru (o selo e a rota `/api/auth` usam este; o retomar, não). */
export function withAuthExpired(status: AuthStatus): AuthStatus {
  return expiredSince && status.cliFound ? { ...status, loggedIn: false, subscription: false, expiredSince } : status;
}

/** O que o `claude auth status` diz, sem o sinal de sessão expirada: é o que vale para retomar um card parado por login (`claudeAuthOk`, `authRecovered`). */
export function getRawAuthStatus(opts: { fresh?: boolean } = {}): Promise<AuthStatus> {
  const cur = cache;
  if (!opts.fresh && cur && Date.now() - cur.at < cur.life.ttl) return cur.status;
  // O prazo (`ttl`) fica num objeto à parte: a resposta pode chegar antes de `cache` existir (no teste, o execFile é síncrono).
  const life = { ttl: AUTH_TTL_MS };
  const status = new Promise<AuthStatus>((resolve) => {
      // Deslogado, o CLI sai com código 1 mas ainda imprime o JSON: o stdout decide, não o código.
      // No Windows o `claude` do npm é um .cmd: sem shell o execFile não o acha (os argumentos são fixos, sem aspas).
      execFile('claude', ['auth', 'status', '--json'], { env: cleanEnv(), timeout: 15_000, windowsHide: true, shell: process.platform === 'win32' }, (err, stdout) => {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          resolve({ cliFound: false, loggedIn: false, authMethod: null, subscription: false, error: '`claude` não encontrado no PATH', checkedAt: new Date().toISOString() });
          return;
        }
        const known = parseAuthStatus(stdout);
        if (known) {
          lastKnown = known;
          resolve(known);
          return;
        }
        // Não deu para ler: não é deslogado. Vale o último estado bom; sem ele, neutro (sem botão "Entrar").
        life.ttl = AUTH_FAIL_TTL_MS;
        resolve(lastKnown ?? { cliFound: true, loggedIn: false, authMethod: null, subscription: false, error: 'não consegui ler o status do `claude auth status`', checkedAt: new Date().toISOString(), unknown: true });
      });
    });
  const seen = status.then((s) => {
    noteLoginDone(s);
    return s;
  });
  cache = { at: Date.now(), life, status: seen };
  return seen;
}

export const LOGIN_COMMAND = 'claude auth login --claudeai';

/** Abre uma janela de terminal com o login pela assinatura. O usuário conclui no navegador. */
export function openLoginTerminal(): { ok: boolean; command: string; error: string | null } {
  const r = openCliLoginTerminal(LOGIN_COMMAND, 'login no Claude');
  if (r.ok) {
    cache = null;
    loginArmed = { mtimeMs: statCredentials() ?? 0 };
  }
  return { ...r, command: LOGIN_COMMAND };
}

/**
 * Mecanismo do login de uma CLI num terminal de verdade (o mesmo do Claude): abre `command` numa janela e não espera o login
 * (quem chama confere depois). Login concluído, a janela fecha sozinha; se falhar, segura para o usuário ler o erro.
 */
export function openCliLoginTerminal(command: string, title: string): { ok: boolean; error: string | null } {
  if (process.platform === 'linux') return openLinuxLoginTerminal(command);
  if (process.platform !== 'win32') {
    return { ok: false, error: 'abrir terminal automaticamente só no Windows e no Linux por enquanto' };
  }
  try {
    // `start` abre uma janela nova; o primeiro argumento entre aspas é o título. Com login concluído a
    // janela fecha sozinha; se falhar, `pause` segura para o usuário ler o erro.
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"start "Claudio’s Club - ${title}" cmd /c "${command} || pause""`], {
      env: cleanEnv(),
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    });
    child.unref();
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function openLinuxLoginTerminal(command: string): { ok: boolean; error: string | null } {
  // Login concluído fecha a janela; se falhar, ela espera um Enter para o usuário ler o erro.
  const script = `${command} || { echo; echo 'O login falhou. Enter para fechar.'; read _; }`;
  const r = openTerminal(['sh', '-c', script], { env: cleanEnv() });
  const error = r.error === 'nenhum terminal encontrado' ? `nenhum terminal encontrado: rode ${command} num terminal` : r.error;
  return { ok: r.ok, error };
}
