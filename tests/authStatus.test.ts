import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Espiona o execFile do `claude auth status`: cada caso diz o que o CLI respondeu (erro, saída).
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

type Cb = (err: Error | null, stdout: string) => void;

/** Carrega o módulo do zero (o cache de `getAuthStatus` e a última leitura boa são de módulo). */
async function load() {
  vi.resetModules();
  const cp = await import('node:child_process');
  const auth = await import('../server/auth');
  return { auth, execFile: vi.mocked(cp.execFile) as unknown as Mock };
}

/** Próxima chamada do `claude auth status` responde com este erro e esta saída. */
function respond(execFile: Mock, err: Error | null, stdout: string) {
  execFile.mockImplementationOnce((...args: unknown[]) => {
    (args[args.length - 1] as Cb)(err, stdout);
  });
}

const timeoutErr = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null });
const LOGGED = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' });
const LOGGED_OUT = JSON.stringify({ loggedIn: false, authMethod: 'none' });

let now = Date.parse('2026-12-17T12:00:00Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
});
function advance(ms: number) {
  now += ms;
  vi.setSystemTime(now);
}

describe('status do login do Claude', () => {
  it('parseAuthStatus: saída vazia ou que não é JSON não é deslogado (null); JSON com loggedIn:false é deslogado', async () => {
    const { auth } = await load();
    expect(auth.parseAuthStatus('')).toBeNull();
    expect(auth.parseAuthStatus('erro: sem resposta')).toBeNull();
    const out = auth.parseAuthStatus(LOGGED_OUT);
    expect(out).toMatchObject({ cliFound: true, loggedIn: false, subscription: false, error: null });
    expect(out?.unknown).toBeUndefined();
    expect(auth.parseAuthStatus(LOGGED)).toMatchObject({ loggedIn: true, subscription: true });
  });

  it('timeout sem estado bom antes: neutro (unknown), não "Entrar"', async () => {
    const { auth, execFile } = await load();
    respond(execFile, timeoutErr, '');
    const s = await auth.getAuthStatus();
    expect(s).toMatchObject({ cliFound: true, loggedIn: false, unknown: true });
  });

  it('saída vazia sem estado bom antes: neutro (unknown)', async () => {
    const { auth, execFile } = await load();
    respond(execFile, null, '');
    expect(await auth.getAuthStatus()).toMatchObject({ loggedIn: false, unknown: true });
  });

  it('timeout depois de um estado bom: mantém o logado, sem virar deslogado', async () => {
    const { auth, execFile } = await load();
    respond(execFile, null, LOGGED);
    expect(await auth.getAuthStatus()).toMatchObject({ loggedIn: true, subscription: true });
    respond(execFile, timeoutErr, '');
    const s = await auth.getAuthStatus({ fresh: true });
    expect(s).toMatchObject({ loggedIn: true, subscription: true });
    expect(s.unknown).toBeUndefined();
  });

  it('JSON com loggedIn:false é deslogado confirmado e fica 5 min; falha fica 30 s', async () => {
    const { auth, execFile } = await load();
    respond(execFile, null, LOGGED_OUT);
    const out = await auth.getAuthStatus();
    expect(out).toMatchObject({ loggedIn: false });
    expect(out.unknown).toBeUndefined();
    advance(4 * 60_000);
    await auth.getAuthStatus();
    expect(execFile).toHaveBeenCalledTimes(1);
    advance(60_001);
    respond(execFile, timeoutErr, '');
    await auth.getAuthStatus();
    expect(execFile).toHaveBeenCalledTimes(2);
    // Falha guardada 30 s: dentro do prazo não pergunta de novo; passado, pergunta.
    advance(20_000);
    await auth.getAuthStatus();
    expect(execFile).toHaveBeenCalledTimes(2);
    advance(11_000);
    respond(execFile, null, LOGGED);
    expect(await auth.getAuthStatus()).toMatchObject({ loggedIn: true, subscription: true });
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('positivo: o execFile roda o `claude auth status --json` (sem isso, o negativo acima não provaria nada)', async () => {
    const { auth, execFile } = await load();
    respond(execFile, null, LOGGED);
    await auth.getAuthStatus();
    expect(execFile).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], expect.anything(), expect.any(Function));
  });
});
