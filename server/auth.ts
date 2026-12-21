import { execFile, spawn } from 'node:child_process';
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

export function parseAuthStatus(stdout: string, checkedAt = new Date()): AuthStatus {
  const json = stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1);
  let parsed: z.ZodSafeParseResult<z.infer<typeof StatusOutput>>;
  try {
    parsed = StatusOutput.safeParse(JSON.parse(json));
  } catch {
    parsed = StatusOutput.safeParse(null);
  }
  if (!parsed.success) {
    return { cliFound: true, loggedIn: false, authMethod: null, subscription: false, error: 'resposta inesperada do `claude auth status`', checkedAt: checkedAt.toISOString() };
  }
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

let cache: { at: number; status: Promise<AuthStatus> } | null = null;
/**
 * Quanto o status do login vale sem perguntar de novo. Cada pergunta sobe o CLI do `claude` inteiro (centenas de MB; no HDD, segundos), e o selo da
 * barra relê a cada minuto por aba: com 20 s, era um `claude` novo por minuto à toa. O login muda raramente, e o fluxo de entrar pede `fresh`.
 */
const AUTH_TTL_MS = 5 * 60_000;

/**
 * Sessão recusada num turno (login expirado, ver `isAuthFailure`): desde quando. O `claude auth status` segue dizendo `loggedIn: true` enquanto a credencial
 * existir, mesmo com o refresh do OAuth falhando, então este sinal manda no status até um turno concluir (`clearAuthExpired`).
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

export function getAuthStatus(opts: { fresh?: boolean } = {}): Promise<AuthStatus> {
  return cliAuthStatus(opts).then((status) => (expiredSince && status.cliFound ? { ...status, loggedIn: false, subscription: false, expiredSince } : status));
}

function cliAuthStatus(opts: { fresh?: boolean }): Promise<AuthStatus> {
  if (!opts.fresh && cache && Date.now() - cache.at < AUTH_TTL_MS) return cache.status;
  const status = new Promise<AuthStatus>((resolve) => {
    // Deslogado, o CLI sai com código 1 mas ainda imprime o JSON: o stdout decide, não o código.
    // No Windows o `claude` do npm é um .cmd: sem shell o execFile não o acha (os argumentos são fixos, sem aspas).
    execFile('claude', ['auth', 'status', '--json'], { env: cleanEnv(), timeout: 15_000, windowsHide: true, shell: process.platform === 'win32' }, (err, stdout) => {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        resolve({ cliFound: false, loggedIn: false, authMethod: null, subscription: false, error: '`claude` não encontrado no PATH', checkedAt: new Date().toISOString() });
        return;
      }
      resolve(parseAuthStatus(stdout));
    });
  });
  cache = { at: Date.now(), status };
  return status;
}

export const LOGIN_COMMAND = 'claude auth login --claudeai';

/** Abre uma janela de terminal com o login pela assinatura. O usuário conclui no navegador. */
export function openLoginTerminal(): { ok: boolean; command: string; error: string | null } {
  const r = openCliLoginTerminal(LOGIN_COMMAND, 'login no Claude');
  if (r.ok) cache = null;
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
