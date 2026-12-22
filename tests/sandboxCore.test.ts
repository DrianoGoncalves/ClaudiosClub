import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OWNER_PORT,
  SANDBOX_PREFIX,
  STATE_FILE,
  TERMINAL_OWNER,
  assertPorts,
  assertSandboxRoot,
  assertSeedDir,
  claudeConfigFor,
  freePort,
  isOurProcess,
  ownedStates,
  ownerOf,
  readState,
  sandboxEnv,
  sandboxRoots,
  seedDirOf,
  type SandboxState,
} from '../scripts/sandboxCore';
import { PAIR_COOKIE, PAIR_COOKIE_PROVA, Pairing, pairCookieName } from '../server/pairing';

const made: string[] = [];
const newRoot = (name = SANDBOX_PREFIX) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('pasta da prova', () => {
  it('aceita a pasta com o prefixo dentro da temporária', () => {
    const root = newRoot();
    expect(assertSandboxRoot(root)).toBe(path.resolve(root));
  });

  it('recusa pasta sem o prefixo', () => {
    const dir = newRoot('outra-coisa-');
    expect(() => assertSandboxRoot(dir)).toThrow(/myco-prova-/);
  });

  it('recusa a própria temporária e pasta fora dela', () => {
    expect(() => assertSandboxRoot(os.tmpdir())).toThrow();
    expect(() => assertSandboxRoot(path.join(os.homedir(), SANDBOX_PREFIX + 'x'), os.tmpdir(), [])).toThrow(/temporária/);
  });

  it('recusa pasta dentro do Club do dono e pasta que contém a dele', () => {
    const root = newRoot();
    const owner = path.join(root, 'dono');
    expect(() => assertSandboxRoot(path.join(owner, `${SANDBOX_PREFIX}sub`), root, [owner])).toThrow(/encosta/);
    expect(() => assertSandboxRoot(root, path.dirname(root), [path.join(root, 'dono')])).toThrow(/encosta/);
  });
});

describe('projeto de exemplo', () => {
  it('fica numa pasta irmã da prova, fora da temporária (a descoberta do Club ignora a temporária)', () => {
    const base = path.join(os.homedir(), 'AppData', 'Local', 'projetos-prova-tela');
    const root = path.join(os.tmpdir(), `${SANDBOX_PREFIX}abc123`);
    const dir = seedDirOf(root, base);
    expect(dir).toBe(path.join(base, `${SANDBOX_PREFIX}abc123`));
    expect(assertSeedDir(dir, os.tmpdir(), base)).toBe(dir);
  });

  it('recusa apagar fora da base, a própria base, dentro da temporária e sem o prefixo', () => {
    const base = path.join(os.homedir(), 'AppData', 'Local', 'projetos-prova-tela');
    expect(() => assertSeedDir(path.join(base, '..', 'outra'), os.tmpdir(), base)).toThrow(/não está numa pasta de prova/);
    expect(() => assertSeedDir(base, os.tmpdir(), base)).toThrow(/não está numa pasta de prova/);
    expect(() => assertSeedDir(path.join(base, `${SANDBOX_PREFIX}x`, '..'), os.tmpdir(), base)).toThrow();
    expect(() => assertSeedDir(path.join(base, `${SANDBOX_PREFIX}x`, 'aninhada'), os.tmpdir(), base)).toThrow(/não está numa pasta de prova/);
    expect(() => assertSeedDir(path.join(base, 'sem-prefixo'), os.tmpdir(), base)).toThrow(/não está numa pasta de prova/);
    const inTmp = path.join(os.tmpdir(), `${SANDBOX_PREFIX}y`);
    expect(() => assertSeedDir(inTmp, os.tmpdir(), os.tmpdir())).toThrow(/não está numa pasta de prova/);
  });
});

describe('ambiente da prova', () => {
  it('troca MYCO_HOME, MYCO_CLAUDE_HOME e MYCO_CLAUDE_CONFIG do dono pelos da pasta da prova', () => {
    const root = newRoot();
    const base = { MYCO_HOME: '/dono/.myco', MYCO_CLAUDE_HOME: '/dono/.claude', MYCO_CLAUDE_CONFIG: '/dono/.claude.json' };
    const env = sandboxEnv(base, root, { server: 45100, vite: 45101 });
    expect(env.MYCO_HOME).toBe(path.join(root, 'home'));
    expect(env.MYCO_CLAUDE_HOME).toBe(path.join(root, 'claude'));
    expect(env.MYCO_CLAUDE_CONFIG).toBe(path.join(root, 'claude.json'));
    expect(env.MYCO_PORT).toBe('45100');
    expect(env.MYCO_VITE_PORT).toBe('45101');
    expect(env.MYCO_PAIR_COOKIE).toBe(PAIR_COOKIE_PROVA);
  });

  it('tira o que veio de uma conversa ou de outro vigia e põe o padrão do pool de I/O', () => {
    const env = sandboxEnv({ MYCO_TOKEN: 't', MYCO_SESSION_ID: 's', MYCO_DAEMON: '1', PATH: 'p' }, newRoot(), { server: 45100, vite: 45101 });
    expect([env.MYCO_TOKEN, env.MYCO_SESSION_ID, env.MYCO_DAEMON]).toEqual([undefined, undefined, undefined]);
    expect(env.PATH).toBe('p');
    expect(env.UV_THREADPOOL_SIZE).toBe('16');
  });

  it('recusa a porta 4848 e portas iguais', () => {
    expect(() => assertPorts({ server: OWNER_PORT, vite: 45101 })).toThrow(/4848/);
    expect(() => assertPorts({ server: 45100, vite: OWNER_PORT })).toThrow(/4848/);
    expect(() => assertPorts({ server: 45100, vite: 45100 })).toThrow(/diferentes/);
    expect(() => sandboxEnv({}, newRoot(), { server: OWNER_PORT, vite: 45101 })).toThrow(/4848/);
  });
});

describe('cookie de pareamento da prova', () => {
  it('a prova usa um nome próprio; o Club do dono continua com myco_pair', () => {
    expect(pairCookieName({})).toBe(PAIR_COOKIE);
    expect(pairCookieName({ MYCO_PAIR_COOKIE: PAIR_COOKIE_PROVA })).toBe(PAIR_COOKIE_PROVA);
    // Valor fora do formato não vira cookie: volta o do dono.
    expect(pairCookieName({ MYCO_PAIR_COOKIE: 'a; b=1' })).toBe(PAIR_COOKIE);
  });

  it('o cookie da prova pareia a prova, e o do dono (mesmo host, outra porta) não pareia nem a troca', () => {
    const key = path.join(newRoot(), 'pairing.key');
    const prova = new Pairing(key, () => 1, PAIR_COOKIE_PROVA);
    const dono = new Pairing(key, () => 1);
    // Positivo: o cookie da própria prova pareia.
    expect(prova.isPaired(`${PAIR_COOKIE_PROVA}=${prova.cookieValue()}`)).toBe(true);
    // Negativo: o cookie do dono (mesma chave, mesmo valor) não pareia a prova.
    expect(prova.isPaired(`${PAIR_COOKIE}=${dono.cookieValue()}`)).toBe(false);
    // E a prova não grava no nome do dono.
    expect(prova.setCookieHeader().startsWith(`${PAIR_COOKIE_PROVA}=`)).toBe(true);
    expect(dono.setCookieHeader().startsWith(`${PAIR_COOKIE}=`)).toBe(true);
  });
});

describe('dono das provas (--stop e --link)', () => {
  const state = (owner: string | undefined, n: number): SandboxState => ({
    root: `/tmp/${SANDBOX_PREFIX}${n}`,
    serverPort: 45100 + n,
    vitePort: 45200 + n,
    server: 0,
    vite: 0,
    startedAt: '2026-12-21T00:00:00.000Z',
    ...(owner === undefined ? {} : { owner }),
  });

  it('o dono é a sessão do Club; sem ela, o terminal (não o PPID)', () => {
    expect(ownerOf({ MYCO_SESSION_ID: ' s1 ' })).toBe('s1');
    expect(ownerOf({})).toBe(TERMINAL_OWNER);
  });

  it('--stop sem --all só pega as provas do mesmo dono; --all pega todas', () => {
    const all = [state('s1', 1), state('s2', 2), state(undefined, 3)];
    // Positivo: a prova da sessão s1 é encontrada.
    expect(ownedStates(all, 's1').map((s) => s.serverPort)).toEqual([45101]);
    // Negativo: a sessão s3 não encontra prova de outra sessão nem a sem dono.
    expect(ownedStates(all, 's3')).toEqual([]);
    expect(ownedStates(all, 's3', true)).toHaveLength(3);
  });
});

describe('portas e processos', () => {
  it('freePort pula a porta ocupada e nunca devolve a 4848', async () => {
    const busy = net.createServer();
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', () => resolve()));
    const taken = (busy.address() as net.AddressInfo).port;
    try {
      const port = await freePort(taken);
      expect(port).not.toBe(taken);
      expect(port).not.toBe(OWNER_PORT);
    } finally {
      await new Promise((resolve) => busy.close(resolve));
    }
  });

  it('isOurProcess reconhece só o Vite e o servidor desta prova (pela porta e pelo marcador)', () => {
    const ports = { server: 45100, vite: 45101 };
    expect(isOurProcess('vite', 'node C:\\MyCo\\node_modules\\vite\\bin\\vite.js --port 45101 --strictPort', ports)).toBe(true);
    expect(isOurProcess('vite', 'node C:\\MyCo\\node_modules\\vite\\bin\\vite.js --port 5173', ports)).toBe(false);
    expect(isOurProcess('server', 'node --import tsx server/index.ts --prova-de-tela 45100', ports)).toBe(true);
    // O servidor do dono (`npm run dev`) também tem server/index.ts, mas não o marcador da prova.
    expect(isOurProcess('server', 'node tsx watch server/index.ts', ports)).toBe(false);
    expect(isOurProcess('server', '', ports)).toBe(false);
  });
});

describe('estado e configuração da prova', () => {
  it('readState lê o estado gravado e devolve null sem ele ou fora do formato', () => {
    const root = newRoot();
    expect(readState(root)).toBeNull();
    const state = { root, serverPort: 45100, vitePort: 45101, server: 1, vite: 2, startedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(root, STATE_FILE), JSON.stringify(state));
    expect(readState(root)).toEqual(state);
    fs.writeFileSync(path.join(root, STATE_FILE), '{"x":1}');
    expect(readState(root)).toBeNull();
  });

  it('sandboxRoots acha as pastas com o prefixo da prova na temporária', () => {
    const root = newRoot();
    expect(sandboxRoots()).toContain(root);
    expect(sandboxRoots().every((r) => path.basename(r).startsWith(SANDBOX_PREFIX))).toBe(true);
  });

  it('claudeConfigFor lista só os projetos da prova (sem projeto, lista vazia)', () => {
    expect(JSON.parse(claudeConfigFor([]))).toEqual({ projects: {} });
    const project = path.resolve('projeto-exemplo');
    expect(Object.keys(JSON.parse(claudeConfigFor([project])).projects)).toEqual([project]);
  });
});
