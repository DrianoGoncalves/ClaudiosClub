import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer } from 'vite';
import { clubPorts, originsDir, pidAlive, registeredOrigins, registeredPorts, registerOrigin, userOriginsDir, viteOriginsDirs } from '../scripts/hooks/club-origins.mjs';
import { clubBlockedOrigins, registeredClubPorts, registerClubServer } from '../server/clubAddress';
import { cleanBrowserOf, codexChromeOf } from '../server/staff/launch';
import { removeTemp } from './support/tmp';

// O navegador dos funcionários não abre a tela do Club por origem nenhuma: a porta do servidor, o Vite do `npm run dev` (127.0.0.1:5173, com proxy de
// /api para o servidor) e os nomes claudio.localhost / myco.localhost. A prévia de interface (127.0.0.1:5199) e uma instância isolada seguem abertas.
// As origens ficam no registro de scripts/hooks/club-origins.mjs; o hook (club-guard.mjs) o relê a cada chamada.

let root: string;
let hooksDir: string;
let n = 0;
/** Um MYCO_HOME de teste (a pasta `run/origins` fica dentro dele). */
const newHome = async () => {
  const home = path.join(root, `home-${n++}`);
  await fs.mkdir(home, { recursive: true });
  return home;
};
/** PID de um processo que já saiu (o registro dele é lixo). */
const deadPid = () => {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(r.stdout.toString());
};
const writeRecord = async (home: string, name: string, rec: unknown) => {
  const dir = originsDir({ MYCO_HOME: home });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), typeof rec === 'string' ? rec : JSON.stringify(rec));
};

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-origins-'));
  // A cópia dos hooks como a conversa a leva (prepareRun copia os dois arquivos para a mesma pasta): o import relativo tem de funcionar lá.
  hooksDir = path.join(root, 'hooks');
  await fs.mkdir(hooksDir, { recursive: true });
  const src = fileURLToPath(new URL('../scripts/hooks/', import.meta.url));
  for (const f of ['club-guard.mjs', 'club-origins.mjs']) await fs.copyFile(path.join(src, f), path.join(hooksDir, f));
});
afterAll(() => removeTemp(root));

const hook = () => path.join(hooksDir, 'club-guard.mjs');
/** Roda o hook com o ambiente do teste por cima do atual; valor `undefined` tira a variável (o MYCO_HOME do hook da conversa real não existe). */
const run = (input: unknown, env: Record<string, string | undefined>) => {
  const merged: Record<string, string | undefined> = { ...process.env, ...env };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete merged[k];
  return execFileSync(process.execPath, [hook(), 'pre'], { input: JSON.stringify(input), env: merged as NodeJS.ProcessEnv }).toString();
};
/** A pasta do registro do "usuário real" de mentira (a casa do passwd que `os.userInfo()` devolve nos testes do Vite). */
const userDirOf = (user: string) => path.join(user, '.myco', 'run', 'origins');
/** O ambiente do hook da conversa real: sem MYCO_HOME, com a casa (HOME) do usuário real. */
const realEnv = (user: string, port = '4848') => ({ MYCO_HOME: undefined, HOME: user, USERPROFILE: user, MYCO_PORT: port });
const denied = (out: string) => out !== '' && JSON.parse(out).hookSpecificOutput?.permissionDecision === 'deny';
const nav = (url: string) => ({ tool_name: 'mcp__claude-in-chrome__navigate', tool_input: { url } });

describe('registro de origens (club-origins.mjs)', () => {
  it('grava a origem de quem serve, lê de volta e apaga ao desregistrar', async () => {
    const dir = originsDir({ MYCO_HOME: await newHome() });
    const off = registerOrigin({ kind: 'vite', port: 5173, proxyTo: 4848 }, dir);
    expect(off).toBeTypeOf('function');
    expect(registeredOrigins(dir)).toEqual([{ kind: 'vite', port: 5173, proxyTo: 4848, pid: process.pid }]);
    expect(registeredPorts(dir)).toEqual([5173]);
    off!();
    expect(registeredPorts(dir)).toEqual([]);
  });

  it('só vale quem está vivo: o registro de processo morto some (e é apagado)', async () => {
    const home = await newHome();
    await writeRecord(home, 'vite-5173.json', { kind: 'vite', port: 5173, pid: deadPid() });
    await writeRecord(home, 'server-4900.json', { kind: 'server', port: 4900, pid: process.pid });
    const dir = originsDir({ MYCO_HOME: home });
    expect(registeredPorts(dir)).toEqual([4900]);
    await expect(fs.stat(path.join(dir, 'vite-5173.json'))).rejects.toThrow();
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(0)).toBe(false);
  });

  it('lixo no registro não derruba nem entra: JSON quebrado, porta inválida, tipo desconhecido, pasta ausente', async () => {
    const home = await newHome();
    await writeRecord(home, 'a.json', 'não é json');
    await writeRecord(home, 'b.json', { kind: 'vite', port: 99999, pid: process.pid });
    await writeRecord(home, 'c.json', { kind: 'outro', port: 5173, pid: process.pid });
    await writeRecord(home, 'd.txt', { kind: 'vite', port: 5173, pid: process.pid });
    expect(registeredPorts(originsDir({ MYCO_HOME: home }))).toEqual([]);
    expect(registeredPorts(path.join(root, 'nao-existe'))).toEqual([]);
    expect(registerOrigin({ kind: 'vite', port: 0 } as never, originsDir({ MYCO_HOME: home }))).toBeNull();
  });

  it('quem desregistra só apaga o que é seu (outro processo tomou a porta)', async () => {
    const home = await newHome();
    const dir = originsDir({ MYCO_HOME: home });
    const off = registerOrigin({ kind: 'vite', port: 5173 }, dir);
    await writeRecord(home, 'vite-5173.json', { kind: 'vite', port: 5173, pid: process.ppid });
    off!();
    expect(registeredOrigins(dir, () => true)).toHaveLength(1);
  });

  it('com várias pastas grava e apaga em todas; uma que não aceita não derruba as outras (todas falham: null)', async () => {
    const a = originsDir({ MYCO_HOME: await newHome() });
    const b = originsDir({ MYCO_HOME: await newHome() });
    const off = registerOrigin({ kind: 'vite', port: 5173, proxyTo: 4848 }, [a, b, a]);
    expect(registeredPorts(a)).toEqual([5173]);
    expect(registeredPorts(b)).toEqual([5173]);
    off!();
    expect(registeredPorts(a)).toEqual([]);
    expect(registeredPorts(b)).toEqual([]);
    // uma pasta impossível (dentro de um arquivo): a outra grava e o desregistro limpa o que foi gravado
    const arquivo = path.join(root, 'arquivo');
    await fs.writeFile(arquivo, 'x');
    const off2 = registerOrigin({ kind: 'vite', port: 5173 }, [path.join(arquivo, 'run'), a]);
    expect(off2).toBeTypeOf('function');
    expect(registeredPorts(a)).toEqual([5173]);
    off2!();
    expect(registeredPorts(a)).toEqual([]);
    expect(registerOrigin({ kind: 'vite', port: 5173 }, [path.join(arquivo, 'run')])).toBeNull();
  });

  it('desregistrar tira o ouvinte de `exit`: reiniciar o Vite dezenas de vezes não acumula ouvintes (MaxListeners)', async () => {
    const dir = originsDir({ MYCO_HOME: await newHome() });
    const before = process.listenerCount('exit');
    for (let i = 0; i < 30; i++) {
      const off = registerOrigin({ kind: 'vite', port: 5173 }, dir);
      expect(process.listenerCount('exit')).toBe(before + 1);
      off!();
      off!(); // idempotente
      expect(process.listenerCount('exit')).toBe(before);
    }
  });
});

describe('as pastas do registro: a do MYCO_HOME/HOME e a do usuário real', () => {
  const withEnv = async (vars: Record<string, string | undefined>, fn: () => void | Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    const set = (v: Record<string, string | undefined>) => {
      for (const [k, val] of Object.entries(v)) {
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
      }
    };
    set(vars);
    try {
      await fn();
    } finally {
      set(saved);
    }
  };

  it('userOriginsDir vem da casa do passwd (os.userInfo), não do $HOME nem do MYCO_HOME', async () => {
    const user = await newHome();
    const temp = await newHome();
    const spy = vi.spyOn(os, 'userInfo').mockReturnValue({ homedir: user } as os.UserInfo<string>);
    try {
      await withEnv({ HOME: temp, USERPROFILE: temp, MYCO_HOME: undefined }, () => {
        expect(userOriginsDir()).toBe(userDirOf(user));
        expect(originsDir()).toBe(userDirOf(temp)); // o do HOME segue o HOME...
        expect(viteOriginsDirs()).toEqual([userDirOf(temp), userDirOf(user)]); // ...e o Vite grava nas duas
      });
      await withEnv({ MYCO_HOME: temp }, () => {
        expect(viteOriginsDirs()).toEqual([path.join(temp, 'run', 'origins'), userDirOf(user)]);
      });
      // a mesma pasta não repete
      await withEnv({ MYCO_HOME: path.join(user, '.myco') }, () => expect(viteOriginsDirs()).toEqual([userDirOf(user)]));
    } finally {
      spy.mockRestore();
    }
  });

  it('sem entrada no passwd (userInfo lança), cai na casa do ambiente', async () => {
    const temp = await newHome();
    const spy = vi.spyOn(os, 'userInfo').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    try {
      await withEnv({ HOME: temp, USERPROFILE: temp, MYCO_HOME: undefined }, () => {
        expect(userOriginsDir()).toBe(userDirOf(temp));
        expect(viteOriginsDirs()).toEqual([userDirOf(temp)]);
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('clubPorts: quem barra é o servidor e o Vite que faz proxy para um servidor do Club', () => {
  const live = () => true;
  const put = async (home: string, name: string, rec: unknown) => writeRecord(home, name, rec);

  it('o Vite com proxy para a porta do servidor entra; o com proxy para outro servidor (cópia isolada em 4849) não', async () => {
    const home = await newHome();
    await put(home, 'vite-5173.json', { kind: 'vite', port: 5173, proxyTo: 4848, pid: process.pid });
    await put(home, 'vite-5199.json', { kind: 'vite', port: 5199, proxyTo: 4849, pid: process.pid });
    const dir = originsDir({ MYCO_HOME: home });
    expect(clubPorts(4848, dir, live)).toEqual([4848, 5173]);
    // visto do servidor 4849 (a conversa da cópia), é o contrário
    expect(clubPorts(4849, dir, live)).toEqual([4849, 5199]);
  });

  it('o Vite com proxy para um servidor registrado e vivo entra (e a porta dele); com o servidor morto, não', async () => {
    const home = await newHome();
    await put(home, 'server-4849.json', { kind: 'server', port: 4849, pid: process.pid });
    await put(home, 'vite-5199.json', { kind: 'vite', port: 5199, proxyTo: 4849, pid: process.pid });
    const dir = originsDir({ MYCO_HOME: home });
    expect(clubPorts(4848, dir, live)).toEqual([4848, 4849, 5199]);
    // o servidor 4849 caiu (o registro dele é lixo): o Vite que fazia proxy para ele deixa de ser a tela do Club
    await put(home, 'server-4849.json', { kind: 'server', port: 4849, pid: deadPid() });
    expect(clubPorts(4848, dir)).toEqual([4848]);
  });

  it('Vite sem proxyTo no registro (formato antigo) barra: sem saber para onde vai; MYCO_PORT inválido não vira porta', async () => {
    const home = await newHome();
    await put(home, 'vite-5173.json', { kind: 'vite', port: 5173, pid: process.pid });
    const dir = originsDir({ MYCO_HOME: home });
    expect(clubPorts(4848, dir, live)).toEqual([4848, 5173]);
    expect(clubPorts(Number.NaN, dir, live)).toEqual([5173]);
    expect(clubPorts(Number.NaN, path.join(root, 'nao-existe'), live)).toEqual([]);
  });
});

describe('club-guard: o Vite do dev (127.0.0.1:5173, com proxy para o servidor) fica barrado', () => {
  it('1. 127.0.0.1:<porta do Vite> e localhost:<mesma porta> barrados, em qualquer forma do endereço', async () => {
    const home = await newHome();
    await writeRecord(home, 'vite-5173.json', { kind: 'vite', port: 5173, proxyTo: 4848, pid: process.pid });
    const env = { MYCO_HOME: home, MYCO_PORT: '4848' };
    for (const url of [
      'http://127.0.0.1:5173',
      'http://127.0.0.1:5173/#/settings',
      'http://localhost:5173/',
      '127.0.0.1:5173',
      'http://127.1:5173',
      'http://[::1]:5173',
      'http://127.0.0.1:05173/',
      'http://127.0.0.1%3A5173',
      'HTTP://LOCALHOST:5173',
    ]) {
      const out = run(nav(url), env);
      expect(denied(out), url).toBe(true);
      expect(JSON.parse(out).hookSpecificOutput.permissionDecisionReason).toContain('[MyCo]');
    }
    // também por código do javascript_tool e por ação aninhada
    expect(denied(run({ tool_name: 'mcp__claude-in-chrome__javascript_tool', tool_input: { text: "location.href='http://127.0.0.1:5173'" } }, env))).toBe(true);
    expect(denied(run({ tool_name: 'mcp__playwright__browser_run_code', tool_input: { actions: [{ goto: ['http://localhost:5173'] }] } }, env))).toBe(true);
  });

  it('um Vite que sobe depois da conversa também vale (o registro é relido a cada chamada)', async () => {
    const home = await newHome();
    const env = { MYCO_HOME: home, MYCO_PORT: '4848' };
    expect(run(nav('http://127.0.0.1:5180'), env)).toBe('');
    await writeRecord(home, 'vite-5180.json', { kind: 'vite', port: 5180, proxyTo: 4848, pid: process.pid });
    expect(denied(run(nav('http://127.0.0.1:5180'), env))).toBe(true);
  });

  it('2. a prévia de interface (127.0.0.1:5199, sem servidor) continua abrindo, com o Vite do dev registrado', async () => {
    const home = await newHome();
    await writeRecord(home, 'vite-5173.json', { kind: 'vite', port: 5173, proxyTo: 4848, pid: process.pid });
    const env = { MYCO_HOME: home, MYCO_PORT: '4848' };
    for (const url of ['http://127.0.0.1:5199', 'http://localhost:5199/', 'http://127.0.0.1:5199/#/quadro']) expect(run(nav(url), env), url).toBe('');
  });

  it('2. uma instância isolada (MYCO_HOME próprio, outra porta) abre: o registro dela não é o do Club', async () => {
    const real = await newHome();
    const isolada = await newHome();
    // O servidor e o Vite da instância de teste gravam na pasta dela; o hook do Club real só lê a do Club real.
    await writeRecord(isolada, 'server-4950.json', { kind: 'server', port: 4950, pid: process.pid });
    await writeRecord(isolada, 'vite-5180.json', { kind: 'vite', port: 5180, proxyTo: 4950, pid: process.pid });
    const env = { MYCO_HOME: real, MYCO_PORT: '4848' };
    for (const url of ['http://127.0.0.1:4950', 'http://127.0.0.1:5180', 'http://localhost:5180/#/settings']) expect(run(nav(url), env), url).toBe('');
    // ... e a porta do Club real segue barrada
    expect(denied(run(nav('http://127.0.0.1:4848'), env))).toBe(true);
  });

  it('3. claudio.localhost em qualquer porta e a porta do servidor seguem barrados (com e sem registro)', async () => {
    const vazio = { MYCO_HOME: await newHome(), MYCO_PORT: '4848' };
    const home = await newHome();
    await writeRecord(home, 'vite-5173.json', { kind: 'vite', port: 5173, proxyTo: 4848, pid: process.pid });
    await writeRecord(home, 'server-4848.json', { kind: 'server', port: 4848, pid: process.pid });
    const comRegistro = { MYCO_HOME: home, MYCO_PORT: '4848' };
    for (const env of [vazio, comRegistro]) {
      for (const url of ['http://claudio.localhost:5173', 'http://claudio.localhost:4848/', 'http://claudio.localhost', 'http://myco.localhost:5173', 'http://localhost:4848/api/inbox', 'http://127.0.0.1:4848', 'http://[::1]:4848']) {
        expect(denied(run(nav(url), env)), `${url} (${env.MYCO_HOME === home ? 'com' : 'sem'} registro)`).toBe(true);
      }
    }
  });

  it('o projeto do funcionário em outra porta, e o registro de processo morto, não barram', async () => {
    const home = await newHome();
    await writeRecord(home, 'vite-5173.json', { kind: 'vite', port: 5173, proxyTo: 4848, pid: deadPid() });
    const env = { MYCO_HOME: home, MYCO_PORT: '4848' };
    for (const url of ['http://localhost:3000', 'http://127.0.0.1:5173', 'http://localhost:51730', 'http://localhost:05174', 'https://example.com']) expect(run(nav(url), env), url).toBe('');
  });
});

describe('clubBlockedOrigins: o --blocked-origins do Playwright (Codex e navegador limpo)', () => {
  it('sem portas extras, igual ao que era', () => {
    expect(clubBlockedOrigins(4848)).toBe('http://claudio.localhost:*;http://myco.localhost:*;http://localhost:4848;http://127.0.0.1:4848');
    expect(clubBlockedOrigins(4848, [])).toBe(clubBlockedOrigins(4848));
  });

  it('1. com o Vite registrado, localhost e 127.0.0.1 na porta dele entram (sem repetir a do servidor)', () => {
    expect(clubBlockedOrigins(4848, [5173, 4848, 5173])).toBe(
      'http://claudio.localhost:*;http://myco.localhost:*;http://localhost:4848;http://127.0.0.1:4848;http://localhost:5173;http://127.0.0.1:5173',
    );
    expect(clubBlockedOrigins(4848, [5173])).not.toContain('5199');
  });

  const CLI = fileURLToPath(import.meta.url); // qualquer arquivo que exista: o MCP só confere a existência
  const blocked = (args: string[] | undefined) => (args?.includes('--blocked-origins') ? args[args.indexOf('--blocked-origins') + 1] : undefined);

  it('o Codex (Chrome do dono) e o navegador limpo levam as origens registradas na hora de subir', () => {
    const ports = [5173];
    const chrome = codexChromeOf({ browser: true }, { codexBrowser: true, chromeMcpCli: CLI, clubPorts: ports }, false, root).mcp;
    expect(blocked(chrome?.args)).toBe(clubBlockedOrigins(undefined, ports));
    expect(blocked(chrome?.args)).toContain('http://127.0.0.1:5173');
    const limpo = cleanBrowserOf(true, { chromeMcpCli: CLI, cleanBrowserChannel: 'chrome', clubPorts: ports }, false, root).mcp;
    expect(limpo).not.toBeNull();
    expect(JSON.stringify(limpo?.args)).toContain('http://127.0.0.1:5173');
    expect(JSON.stringify(limpo?.args)).toContain('http://localhost:5173');
    expect(JSON.stringify(limpo?.args)).not.toContain('5199');
  });

  it('com o bloqueio desligado nas Configurações, nada disso entra; sem portas, o que já era', () => {
    expect(blocked(codexChromeOf({ browser: true }, { codexBrowser: true, chromeMcpCli: CLI, clubGuard: false, clubPorts: [5173] }, false, root).mcp?.args)).toBeUndefined();
    expect(blocked(codexChromeOf({ browser: true }, { codexBrowser: true, chromeMcpCli: CLI }, false, root).mcp?.args)).toBe(clubBlockedOrigins());
  });

  it('registeredClubPorts lê o registro do MYCO_HOME atual, sem a porta do servidor', async () => {
    const home = await newHome();
    await writeRecord(home, 'vite-5173.json', { kind: 'vite', port: 5173, proxyTo: 4848, pid: process.pid });
    await writeRecord(home, 'server-4848.json', { kind: 'server', port: 4848, pid: process.pid });
    const before = process.env.MYCO_HOME;
    process.env.MYCO_HOME = home;
    try {
      expect(registeredClubPorts()).toEqual([5173]);
    } finally {
      if (before === undefined) delete process.env.MYCO_HOME;
      else process.env.MYCO_HOME = before;
    }
  });
});

describe('o servidor do Club grava a origem que serve', () => {
  it('registerClubServer grava a porta dele no MYCO_HOME atual e apaga ao desregistrar', async () => {
    const home = await newHome();
    const before = process.env.MYCO_HOME;
    process.env.MYCO_HOME = home;
    try {
      const off = registerClubServer(4900);
      expect(registeredOrigins(originsDir({ MYCO_HOME: home }))).toEqual([{ kind: 'server', port: 4900, pid: process.pid }]);
      off!();
      expect(registeredPorts(originsDir({ MYCO_HOME: home }))).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.MYCO_HOME;
      else process.env.MYCO_HOME = before;
    }
  });
});

describe('vite.config.ts: o Vite do dev grava a origem que serve', () => {
  /**
   * Sobe o Vite do dev (vite.config.ts) numa porta livre com o ambiente dado e o fecha ao final. `user` é a casa do passwd de mentira (`os.userInfo()`):
   * o registro "do usuário real" cai nela, nunca no ~/.myco de quem roda o teste.
   */
  const withVite = async (env: Record<string, string | undefined>, user: string, fn: (port: number) => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    const set = (v: Record<string, string | undefined>) => {
      for (const [k, val] of Object.entries(v)) {
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
      }
    };
    const spy = vi.spyOn(os, 'userInfo').mockReturnValue({ homedir: user } as os.UserInfo<string>);
    set(env);
    let vite: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      vite = await createServer({
        configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
        logLevel: 'silent',
        server: { port: 0, strictPort: false, watch: null, hmr: false },
        optimizeDeps: { noDiscovery: true, include: [] },
      });
      await vite.listen();
      await fn((vite.httpServer!.address() as { port: number }).port);
      await vite.close();
      vite = undefined;
    } finally {
      await vite?.close().catch(() => {});
      spy.mockRestore();
      set(saved);
    }
  };

  it('ao abrir a porta, registra porta + proxy para o servidor; ao fechar, apaga (nas duas pastas)', async () => {
    const home = await newHome();
    const user = await newHome();
    await withVite({ MYCO_HOME: home, MYCO_PORT: undefined }, user, async (port) => {
      const dir = originsDir({ MYCO_HOME: home });
      const rec = { kind: 'vite', port, proxyTo: 4848, pid: process.pid };
      expect(registeredOrigins(dir)).toEqual([rec]);
      expect(registeredOrigins(userDirOf(user))).toEqual([rec]);
      // o hook vê o endereço que o Vite abriu
      expect(denied(run(nav(`http://127.0.0.1:${port}`), { MYCO_HOME: home, MYCO_PORT: '4848' }))).toBe(true);
    });
    expect(registeredPorts(originsDir({ MYCO_HOME: home }))).toEqual([]);
    expect(registeredPorts(userDirOf(user))).toEqual([]);
  }, 60_000);

  it.each([
    ['MYCO_HOME temporário', (tmp: string) => ({ MYCO_HOME: tmp, HOME: undefined })],
    ['HOME temporário (sem MYCO_HOME)', (tmp: string) => ({ MYCO_HOME: undefined, HOME: tmp, USERPROFILE: tmp })],
  ])('Vite de cópia com %s e sem MYCO_PORT (proxy para o servidor real 4848): fica barrado na conversa real', async (_nome, envOf) => {
    const tmp = await newHome();
    const user = await newHome();
    await withVite({ MYCO_PORT: undefined, ...envOf(tmp) }, user, async (port) => {
      // o registro da cópia fica na pasta temporária E na do usuário real: o hook da conversa real (HOME real, sem MYCO_HOME) o vê
      expect(registeredPorts(userDirOf(user))).toEqual([port]);
      for (const url of [`http://127.0.0.1:${port}`, `http://localhost:${port}/#/settings`]) expect(denied(run(nav(url), realEnv(user))), url).toBe(true);
      // ... e a prévia/projeto em outra porta segue aberto
      expect(run(nav('http://127.0.0.1:5199'), realEnv(user))).toBe('');
    });
  }, 60_000);

  it('Vite de cópia isolada (MYCO_PORT=4849, proxy para o servidor dela) não barra a conversa do servidor 4848; a conversa da cópia o barra', async () => {
    const tmp = await newHome();
    const user = await newHome();
    await withVite({ MYCO_PORT: '4849', MYCO_HOME: tmp }, user, async (port) => {
      // o registro dele está na pasta do usuário real (o Vite grava nas duas), mas o proxy é para 4849: não é a tela do dono
      expect(registeredOrigins(userDirOf(user)).map((o) => [o.port, o.proxyTo])).toEqual([[port, 4849]]);
      expect(run(nav(`http://127.0.0.1:${port}`), realEnv(user, '4848'))).toBe('');
      expect(run(nav(`http://localhost:${port}/#/settings`), realEnv(user, '4848'))).toBe('');
      expect(denied(run(nav('http://127.0.0.1:4848'), realEnv(user, '4848')))).toBe(true);
      // visto de dentro da cópia (o servidor 4849, a pasta dela), a mesma porta é a tela dela e fica barrada
      expect(denied(run(nav(`http://127.0.0.1:${port}`), { MYCO_HOME: tmp, MYCO_PORT: '4849', HOME: user, USERPROFILE: user }))).toBe(true);
    });
  }, 60_000);

  it('a prévia de interface (vite.preview.config.ts) não registra nada', async () => {
    const text = await fs.readFile(fileURLToPath(new URL('../vite.preview.config.ts', import.meta.url)), 'utf8');
    expect(text).not.toContain('club-origins');
    expect(text).not.toMatch(/proxy\s*:\s*\{/);
  });
});
