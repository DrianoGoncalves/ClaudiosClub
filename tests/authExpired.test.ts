import { beforeEach, describe, expect, it, vi } from 'vitest';

// O `claude auth status` responde `loggedIn: true` enquanto a credencial existir, mesmo com o refresh falhando: o teste finge isso.
const cli = vi.hoisted(() => ({ stdout: '' }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, stdout: string) => void) => cb(null, cli.stdout),
  spawn: () => ({ unref() {} }),
}));
// O login abre uma janela de verdade: o teste só confere que ela foi pedida.
vi.mock('../server/terminal', () => ({ openTerminal: () => ({ ok: true, error: null }) }));

import { authExpiredSince, clearAuthExpired, getAuthStatus, getRawAuthStatus, markAuthExpired, openLoginTerminal, setCredentialsStatForTest } from '../server/auth';

const LOGGED_IN = '{"loggedIn":true,"authMethod":"claude.ai"}';

describe('sessão expirada no status do login', () => {
  beforeEach(() => {
    clearAuthExpired();
    setCredentialsStatForTest(null);
    cli.stdout = LOGGED_IN;
  });

  it('login pelo botão: depois de abrir o terminal, a credencial nova (data de modificação maior) limpa o sinal na consulta seguinte', async () => {
    setCredentialsStatForTest(() => 1000);
    markAuthExpired();
    expect(openLoginTerminal().ok).toBe(true);
    // Credencial ainda a mesma: o CLI diz logado, mas a sessão segue expirada.
    expect((await getAuthStatus({ fresh: true })).loggedIn).toBe(false);
    setCredentialsStatForTest(() => 2000);
    const status = await getAuthStatus({ fresh: true });
    expect(status).toMatchObject({ loggedIn: true, subscription: true });
    expect(status.expiredSince).toBeUndefined();
    expect(authExpiredSince()).toBeNull();
  });

  it('sem passar pelo login, a consulta com fresh continua expirada (mesmo com a credencial mais nova, sem terminal aberto)', async () => {
    setCredentialsStatForTest(() => 1000);
    markAuthExpired();
    setCredentialsStatForTest(() => 2000);
    expect((await getAuthStatus({ fresh: true })).loggedIn).toBe(false);
    expect(authExpiredSince()).not.toBeNull();
  });

  it('a credencial que ainda não existia quando o login abriu conta como nova quando aparece', async () => {
    setCredentialsStatForTest(() => null);
    markAuthExpired();
    openLoginTerminal();
    setCredentialsStatForTest(() => 3000);
    expect((await getAuthStatus({ fresh: true })).loggedIn).toBe(true);
  });

  it('sem o sinal, o status é o que o CLI diz', async () => {
    const status = await getAuthStatus({ fresh: true });
    expect(status).toMatchObject({ cliFound: true, loggedIn: true, subscription: true });
    expect(status.expiredSince).toBeUndefined();
  });

  it('turno recusado: a consulta seguinte já responde deslogado, mesmo com o cache do CLI ainda válido', async () => {
    await getAuthStatus();
    markAuthExpired(new Date('2026-12-18T10:00:00.000Z'));
    const status = await getAuthStatus();
    expect(status).toMatchObject({ cliFound: true, loggedIn: false, subscription: false, expiredSince: '2026-12-18T10:00:00.000Z' });
    expect(authExpiredSince()).toBe('2026-12-18T10:00:00.000Z');
  });

  it('o retomar lê o status cru: com a sessão marcada como expirada e a CLI logada, `getRawAuthStatus` diz logado (é o que `claudeAuthOk` e o gatilho de `authRecovered` usam)', async () => {
    markAuthExpired();
    expect((await getAuthStatus()).loggedIn).toBe(false);
    const raw = await getRawAuthStatus();
    expect(raw).toMatchObject({ loggedIn: true, subscription: true });
    expect(raw.expiredSince).toBeUndefined();
  });

  it('a data é a da primeira recusa: outra recusa depois não a empurra', () => {
    markAuthExpired(new Date('2026-12-18T10:00:00.000Z'));
    markAuthExpired(new Date('2026-12-18T11:00:00.000Z'));
    expect(authExpiredSince()).toBe('2026-12-18T10:00:00.000Z');
  });

  it('turno concluído (ou o login feito): o selo volta a conectado, com o CLI dizendo logado', async () => {
    markAuthExpired();
    expect((await getAuthStatus()).loggedIn).toBe(false);
    clearAuthExpired();
    const status = await getAuthStatus();
    expect(status.loggedIn).toBe(true);
    expect(status.expiredSince).toBeUndefined();
  });

  it('o status não traz token nem conteúdo de credencial, só o instante', async () => {
    cli.stdout = '{"loggedIn":true,"authMethod":"claude.ai","accessToken":"segredo-xyz"}';
    markAuthExpired(new Date('2026-12-18T10:00:00.000Z'));
    const status = await getAuthStatus();
    expect(JSON.stringify(status)).not.toContain('segredo-xyz');
    expect(Object.keys(status).sort()).toEqual(['authMethod', 'checkedAt', 'cliFound', 'error', 'expiredSince', 'loggedIn', 'subscription']);
  });
});
