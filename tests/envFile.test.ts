import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv as nodeParseEnv } from 'node:util';
import type http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { admit, type Pairing } from '../server/pairing';
import { listEnvRoute, MAX_VALUE_BYTES, parseEnvWriteBody, revealEnvRoute, writeEnvRoute } from '../server/envFile';
import { isEnvFileRel, ProjectFileError } from '../server/projectFiles';
import { removeTemp } from './support/tmp';

// Cofre do .env (t-8a6f85): listar nomes, revelar UMA variável, gravar UMA. Nenhum valor sai em erro, log ou listagem; o gate é o do pareamento.
const SECRET = 'S3cr3t-VALOR-42';

let base: string;
let n = 0;
const quiet = { log: () => {}, projeto: 'p' };

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-envfile-'));
});

afterAll(async () => {
  await removeTemp(base);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Um projeto novo, vazio, para cada caso. */
async function newRoot(): Promise<string> {
  const dir = path.join(base, `p${n++}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function writeEnv(root: string, text: string, file = '.env'): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), text);
}

const readEnv = (root: string, file = '.env') => fs.readFile(path.join(root, file), 'utf8');
const mtimeOf = async (root: string, file = '.env') => (await fs.stat(path.join(root, file))).mtimeMs;

/** Grava UMA variável com o mtime atual do arquivo e devolve o texto resultante. */
async function setVar(root: string, text: string, name: string, value: string, file = '.env'): Promise<string> {
  await writeEnv(root, text, file);
  await writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: file, name, op: 'set', value, baseMtimeMs: await mtimeOf(root, file) } }, quiet);
  return readEnv(root, file);
}

async function reveal(root: string, name: string, file = '.env'): Promise<string> {
  const out = await revealEnvRoute({ fromBrowser: true, projectDir: root, body: { path: file, name } }, quiet);
  return out!.value;
}

/** O erro da chamada (a chamada tem de falhar). */
async function errorOf(p: Promise<unknown>): Promise<ProjectFileError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ProjectFileError) return err;
    throw err;
  }
  throw new Error('a chamada não falhou');
}

/** Espiona os quatro canais de console: o teste confere o que foi para o log. */
function spyConsole(): unknown[][] {
  const calls: unknown[][] = [];
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      calls.push(args);
    });
  }
  return calls;
}

const symlinkProbe = async (): Promise<boolean> => {
  const target = path.join(os.tmpdir(), `myco-envfile-probe-${process.pid}.txt`);
  const link = path.join(os.tmpdir(), `myco-envfile-probe-${process.pid}.lnk`);
  try {
    await fs.writeFile(target, 'x');
    await fs.symlink(target, link, 'file');
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(link, { force: true }).catch(() => {});
    await fs.rm(target, { force: true }).catch(() => {});
  }
};
const canLink = await symlinkProbe();

describe('escopo: só .env e .env.*', () => {
  it('aceita .env, .env.* e o modelo, em qualquer pasta do projeto', () => {
    for (const rel of ['.env', '.env.local', '.env.production', '.env.example', 'api/.env', 'web/.env.staging']) expect(isEnvFileRel(rel)).toBe(true);
  });

  it('recusa chave, certificado, pasta de segredo, de dependência e o .myco', () => {
    for (const rel of ['.env.pem', '.env.key', '.vps/.env', '.ssh/.env', '.myco/.env', 'node_modules/.env', '.git/.env', 'config.json', 'envrc', 'src/env.ts']) {
      expect(isEnvFileRel(rel)).toBe(false);
    }
  });

  it('listagem recusa fora do escopo com 403 (inclusive arquivo que não existe)', async () => {
    const root = await newRoot();
    for (const p of ['.env.pem', '.vps/.env', 'config.json']) {
      expect((await errorOf(listEnvRoute({ fromBrowser: true, path: p, projectDir: root }))).status).toBe(403);
    }
  });

  it('pasta chamada .env dá 404, não 200', async () => {
    const root = await newRoot();
    await fs.mkdir(path.join(root, '.env'));
    expect((await errorOf(listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root }))).status).toBe(404);
  });

  (canLink ? it : it.skip)('link .env para arquivo comum ou para fora do projeto dá 403; link para .env dentro do projeto funciona', async () => {
    const root = await newRoot();
    const outside = path.join(base, `fora-${n++}`);
    await fs.mkdir(outside, { recursive: true });
    await writeEnv(outside, `DB=${SECRET}\n`, 'fora.env');
    await writeEnv(root, `CONF=${SECRET}\n`, 'config.json');
    await writeEnv(root, `K=${SECRET}\n`, 'sub/.env');
    await fs.symlink(path.join(root, 'config.json'), path.join(root, '.env'), 'file');
    expect((await errorOf(listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root }))).status).toBe(403);
    await fs.rm(path.join(root, '.env'));
    await fs.symlink(path.join(outside, 'fora.env'), path.join(root, '.env'), 'file');
    expect((await errorOf(listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root }))).status).toBe(403);
    await fs.rm(path.join(root, '.env'));
    await fs.symlink(path.join(root, 'sub', '.env'), path.join(root, '.env'), 'file');
    const ok = await listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root });
    expect(ok!.vars.map((v) => v.name)).toEqual(['K']);
  });
});

describe('listagem e revelar', () => {
  it('a listagem traz nomes, linha e estado, e nenhum valor', async () => {
    const root = await newRoot();
    await writeEnv(root, `# cofre\nA=${SECRET}\nB=\nC="x ${SECRET}"\n`);
    const out = await listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root });
    expect(out!.vars).toEqual([
      { name: 'A', line: 2, state: 'definida', ocorrencias: 1 },
      { name: 'B', line: 3, state: 'vazia', ocorrencias: 1 },
      { name: 'C', line: 4, state: 'definida', ocorrencias: 1 },
    ]);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it('revelar devolve UMA variável e o log leva só o nome', async () => {
    const root = await newRoot();
    await writeEnv(root, `A=${SECRET}\nB=outro-valor\n`);
    const logs: string[] = [];
    const out = await revealEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A' } }, { log: (l) => logs.push(l), projeto: 'p' });
    expect(out).toEqual({ name: 'A', value: SECRET });
    expect(logs).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[env\] revelou A em \.env \(projeto p\)$/)]);
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('revelar lê as aspas e o escape do dotenv (aspa dupla, simples, valor com quebra de linha)', async () => {
    const root = await newRoot();
    await writeEnv(root, `Q="a b # não é comentário"\nS='x\\n'\nM="linha1\nlinha2"\nE=valor # nota\n`);
    expect(await reveal(root, 'Q')).toBe('a b # não é comentário');
    expect(await reveal(root, 'S')).toBe('x\\n');
    expect(await reveal(root, 'M')).toBe('linha1\nlinha2');
    expect(await reveal(root, 'E')).toBe('valor');
  });

  it('revelar variável que não existe dá 404 e diz só o nome', async () => {
    const root = await newRoot();
    await writeEnv(root, `A=${SECRET}\n`);
    const err = await errorOf(revealEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'NAO' } }, quiet));
    expect(err.status).toBe(404);
    expect(err.message).toContain('NAO');
    expect(err.message).not.toContain(SECRET);
  });
});

describe('gravar: preserva o resto do arquivo', () => {
  it('troca só o valor, mantém comentário, ordem, CRLF e aspa simples', async () => {
    const root = await newRoot();
    const text = "# cabeçalho\r\nB=2\r\nA='x y' # nota\r\nC=3\r\n";
    expect(await setVar(root, text, 'A', 'novo valor')).toBe("# cabeçalho\r\nB=2\r\nA='novo valor' # nota\r\nC=3\r\n");
  });

  it('nome novo vai ao fim, respeitando a falta de quebra final e o BOM', async () => {
    const root = await newRoot();
    expect(await setVar(root, 'A=1\nB=2', 'C', '3')).toBe('A=1\nB=2\nC=3');
    expect(await setVar(root, 'A=1\n', 'C', '3')).toBe('A=1\nC=3\n');
    expect(await setVar(root, '', 'C', '3')).toBe('C=3\n');
    const bom = await setVar(root, '﻿A=1\n', 'A', '2');
    expect(bom.charCodeAt(0)).toBe(0xfeff);
    expect(bom).toBe('﻿A=2\n');
  });

  it('valor com espaço vai entre aspas duplas; com aspa dupla e quebra, vai entre simples (o Node não tem escape de aspa)', async () => {
    const root = await newRoot();
    expect(await setVar(root, 'K=1\n', 'K', 'x y')).toBe('K="x y"\n');
    expect(await reveal(root, 'K')).toBe('x y');
    expect(await setVar(root, 'K=1\nZ=ok\n', 'K', 'a\nb "c" \\d')).toBe("K='a\nb \"c\" \\d'\nZ=ok\n");
    expect(await reveal(root, 'K')).toBe('a\nb "c" \\d');
  });

  it('ida e volta: o valor gravado é o que o dotenv do Node lê (barra, aspas, quebra, espaço, vazio)', async () => {
    const values = ['C:\\pasta', 'C:\\new', 'a\\\\b', 'C:\\', 'fim\\\n', 'diz "oi"', "it's", 'um\nDois', ' pontas ', 'a=b # c', ''];
    for (const value of values) {
      const root = await newRoot();
      const text = await setVar(root, 'K=1\n', 'K', value);
      expect(nodeParseEnv(text).K, JSON.stringify(text)).toBe(value);
      expect(await reveal(root, 'K')).toBe(value);
    }
  });

  it('valor que nenhum formato guarda igual (aspa simples, dupla e crase juntas; retorno de carro) dá 422 e o arquivo não muda', async () => {
    for (const value of [`a'b"c\`d`, 'um\rdois']) {
      const root = await newRoot();
      await writeEnv(root, 'K=1\n');
      const err = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'K', op: 'set', value, baseMtimeMs: await mtimeOf(root) } }, quiet));
      expect(err.status).toBe(422);
      expect(err.message).not.toContain(value);
      expect(await readEnv(root)).toBe('K=1\n');
    }
  });

  it('o reveal lê igual ao dotenv do Node (util.parseEnv) em aspa, escape e comentário', async () => {
    const lines = ['K="C:\\pasta"', 'K="a\\\\b"', 'K="a\\"b"', 'K="a\\nb"', "K='x\\ny'", 'K=`a\\nb`', 'K="C:\\"', 'K="linha1\nlinha2"', "K='a b # não é comentário'", 'K=valor # nota', 'K="x" # nota'];
    for (const line of lines) {
      const root = await newRoot();
      await writeEnv(root, `${line}\n`);
      expect(await reveal(root, 'K'), line).toBe(nodeParseEnv(`${line}\n`).K);
    }
  });

  it('valor em várias linhas vira uma linha, com a aspa dupla e o resto do arquivo igual', async () => {
    const root = await newRoot();
    const text = 'K="linha1\nlinha2"\nZ=ok\n';
    expect(await setVar(root, text, 'K', 'novo')).toBe('K="novo"\nZ=ok\n');
  });

  it('export e comentário depois de valor sem aspas são preservados', async () => {
    const root = await newRoot();
    expect(await setVar(root, 'export K=abc # nota\n', 'K', 'x y')).toBe('export K="x y" # nota\n');
  });

  it('chave duplicada: troca a última (a que vale) e não mexe nas outras linhas', async () => {
    const root = await newRoot();
    const out = await setVar(root, 'A=1\nB=2\nA=3\n', 'A', '9');
    expect(out).toBe('A=1\nB=2\nA=9\n');
    const list = await listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root });
    expect(list!.vars.find((v) => v.name === 'A')).toEqual({ name: 'A', line: 3, state: 'definida', ocorrencias: 2 });
  });

  it('delete apaga todas as ocorrências e o comentário da linha sobra como linha própria', async () => {
    const root = await newRoot();
    await writeEnv(root, '# topo\nA=1 # só isto\nB=2\nA=3\n');
    await writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'delete', baseMtimeMs: await mtimeOf(root) } }, quiet);
    expect(await readEnv(root)).toBe('# topo\n# só isto\nB=2\n');
  });

  (process.platform === 'win32' ? it.skip : it)('mantém a permissão do arquivo', async () => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    await fs.chmod(path.join(root, '.env'), 0o600);
    await setVar(root, 'A=1\n', 'A', '2');
    expect((await fs.stat(path.join(root, '.env'))).mode & 0o777).toBe(0o600);
  });

  it('409 quando o arquivo mudou desde a leitura, e nada é gravado', async () => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    const err = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: '2', baseMtimeMs: (await mtimeOf(root)) - 5000 } }, quiet));
    expect(err.status).toBe(409);
    expect(err.extra).toHaveProperty('mtimeMs');
    expect(await readEnv(root)).toBe('A=1\n');
  });

  it('409 quando outra escrita entra entre a leitura e a troca: o que ela gravou fica', async () => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    const file = path.join(root, '.env');
    // A janela: depois de ler o .env e antes da troca, outro processo grava (com mtime novo). Só o mkdir da gravação passa por aqui.
    const mkdir = vi.spyOn(fs, 'mkdir').mockImplementationOnce(async () => {
      await fs.writeFile(file, 'A=externo\n');
      const later = new Date(Date.now() + 5000);
      await fs.utimes(file, later, later);
      return undefined;
    });
    const err = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: '2', baseMtimeMs: await mtimeOf(root) } }, quiet));
    expect(mkdir).toHaveBeenCalled();
    expect(err.status).toBe(409);
    expect(await readEnv(root)).toBe('A=externo\n');
    expect((await fs.readdir(root)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('apagar nome que não existe dá 404 e nada muda', async () => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    const err = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'B', op: 'delete', baseMtimeMs: await mtimeOf(root) } }, quiet));
    expect(err.status).toBe(404);
    expect(await readEnv(root)).toBe('A=1\n');
  });

  it('valor de exatamente 64 KB passa; um byte a mais dá 413', async () => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    const ok = 'x'.repeat(MAX_VALUE_BYTES);
    await writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: ok, baseMtimeMs: await mtimeOf(root) } }, quiet);
    expect((await reveal(root, 'A')).length).toBe(MAX_VALUE_BYTES);
    const err = await errorOf(Promise.resolve().then(() => parseEnvWriteBody({ path: '.env', name: 'A', op: 'set', value: 'x'.repeat(MAX_VALUE_BYTES + 1), baseMtimeMs: 1 })));
    expect(err.status).toBe(413);
  });
});

describe('validação antes de tocar no arquivo', () => {
  it.each(['A=B', 'A B', 'A\nB', 'A#', '1A', '', 'A-B'])('nome %j dá 400, o arquivo fica igual e a mensagem não ecoa o nome', async (name) => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    const err = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name, op: 'set', value: SECRET, baseMtimeMs: await mtimeOf(root) } }, quiet));
    expect(err.status).toBe(400);
    expect(err.message).not.toContain(name.trim() || '\u0000');
    expect(err.message).not.toContain(SECRET);
    expect(await readEnv(root)).toBe('A=1\n');
  });

  it('valor com byte nulo dá 400; delete que leva valor dá 400', async () => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    const nul = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: 'a\0b', baseMtimeMs: await mtimeOf(root) } }, quiet));
    expect(nul.status).toBe(400);
    const del = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'delete', value: SECRET, baseMtimeMs: await mtimeOf(root) } }, quiet));
    expect(del.status).toBe(400);
    expect(del.message).not.toContain(SECRET);
  });

  it('aspa sem fechar dá 422 com o número da linha, sem o conteúdo', async () => {
    const root = await newRoot();
    await writeEnv(root, `A="${SECRET}\nB=2\n`);
    const err = await errorOf(writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'B', op: 'set', value: '3', baseMtimeMs: await mtimeOf(root) } }, quiet));
    expect(err.status).toBe(422);
    expect(err.message).toContain('linha 1');
    expect(err.message).not.toContain(SECRET);
    expect(await readEnv(root)).toBe(`A="${SECRET}\nB=2\n`);
  });
});

describe('gate do pareamento (x-myco + Origin local + cookie pareado)', () => {
  const pairing = { isPaired: (cookie?: string) => cookie === 'myco_pair=ok' } as unknown as Pairing;
  const o = { isLocalOrigin: (origin: string | undefined) => !!origin && origin.startsWith('http://localhost') };
  const fakeRes = () => {
    const res = { status: 0, writeHead(s: number) { res.status = s; return res; }, setHeader() {}, end() {} };
    return res;
  };
  const req = (method: string, headers: Record<string, string>) => ({ method, headers }) as unknown as http.IncomingMessage;
  const url = (p: string) => new URL(`http://localhost:4848${p}`);

  it('GET com Origin local e SEM cookie pareado: não é a tela, e a listagem dá 403', async () => {
    const root = await newRoot();
    await writeEnv(root, `A=${SECRET}\n`);
    const res = fakeRes();
    const adm = admit(req('GET', { origin: 'http://localhost:5173' }), res as unknown as http.ServerResponse, url('/api/projects/x/files/env?path=.env'), pairing, o);
    expect(adm).toEqual({ done: false, fromBrowser: false });
    expect((await errorOf(listEnvRoute({ fromBrowser: false, path: '.env', projectDir: root }))).status).toBe(403);
  });

  it('POST de reveal e de gravar sem cookie pareado: o gate já recusa (403)', () => {
    for (const p of ['/api/projects/x/files/env/reveal', '/api/projects/x/files/env/write']) {
      const res = fakeRes();
      const adm = admit(req('POST', { origin: 'http://localhost:5173', 'x-myco': '1' }), res as unknown as http.ServerResponse, url(p), pairing, o);
      expect(adm.done).toBe(true);
      expect(res.status).toBe(403);
    }
  });

  it('POST sem x-myco dá 403 mesmo com Origin local e cookie pareado', () => {
    const res = fakeRes();
    const adm = admit(req('POST', { origin: 'http://localhost:5173', cookie: 'myco_pair=ok' }), res as unknown as http.ServerResponse, url('/api/projects/x/files/env/write'), pairing, o);
    expect(adm.done).toBe(true);
    expect(res.status).toBe(403);
  });

  it('com Origin local e cookie pareado: fromBrowser vale e a listagem segue (controle positivo)', async () => {
    const root = await newRoot();
    await writeEnv(root, `A=${SECRET}\n`);
    const adm = admit(req('GET', { origin: 'http://localhost:5173', cookie: 'myco_pair=ok' }), fakeRes() as unknown as http.ServerResponse, url('/api/projects/x/files/env?path=.env'), pairing, o);
    expect(adm).toEqual({ done: false, fromBrowser: true });
    const out = await listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root });
    expect(out!.vars.map((v) => v.name)).toEqual(['A']);
  });

  it('as três rotas recusam com fromBrowser falso (ferramenta, funcionário, agente), mesmo com tudo certo no resto', async () => {
    const root = await newRoot();
    await writeEnv(root, `A=${SECRET}\n`);
    const mt = await mtimeOf(root);
    expect((await errorOf(listEnvRoute({ fromBrowser: false, path: '.env', projectDir: root }))).status).toBe(403);
    expect((await errorOf(revealEnvRoute({ fromBrowser: false, projectDir: root, body: { path: '.env', name: 'A' } }, quiet))).status).toBe(403);
    expect((await errorOf(writeEnvRoute({ fromBrowser: false, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: 'x', baseMtimeMs: mt } }, quiet))).status).toBe(403);
    expect(await readEnv(root)).toBe(`A=${SECRET}\n`);
  });
});

describe('nenhum valor em log, erro ou mensagem', () => {
  it('os casos de erro não jogam o valor no console nem na mensagem', async () => {
    const root = await newRoot();
    await writeEnv(root, `A=${SECRET}\nB="aberta ${SECRET}\n`);
    const calls = spyConsole();
    const mt = await mtimeOf(root);
    const cases: Array<() => Promise<unknown>> = [
      () => writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: SECRET, baseMtimeMs: mt - 9999 } }, quiet),
      () => writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A=B', op: 'set', value: SECRET, baseMtimeMs: mt } }, quiet),
      () => writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'delete', value: SECRET, baseMtimeMs: mt } }, quiet),
      () => writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: 'x'.repeat(MAX_VALUE_BYTES + 1) + SECRET, baseMtimeMs: mt } }, quiet),
      () => writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'B', op: 'set', value: SECRET, baseMtimeMs: mt } }, quiet),
      () => revealEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'NAO' } }, quiet),
      () => listEnvRoute({ fromBrowser: true, path: '.env', projectDir: root }),
    ];
    for (const c of cases) {
      const r = await c().then(
        () => null,
        (err: unknown) => err,
      );
      expect(r).toBeInstanceOf(ProjectFileError);
      expect((r as ProjectFileError).message).not.toContain(SECRET);
    }
    // O caso B é 422 (aspa aberta) e a listagem também cai nele: nenhum canal do console leva o valor.
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  it('o caminho positivo grava e o log leva só o nome (controle do caso acima)', async () => {
    const root = await newRoot();
    await writeEnv(root, 'A=1\n');
    const calls = spyConsole();
    const logs: string[] = [];
    await writeEnvRoute({ fromBrowser: true, projectDir: root, body: { path: '.env', name: 'A', op: 'set', value: SECRET, baseMtimeMs: await mtimeOf(root) } }, { log: (l) => logs.push(l), projeto: 'p' });
    expect(logs).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[env\] gravou A em \.env \(projeto p\)$/)]);
    expect(logs.join('\n')).not.toContain(SECRET);
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });
});
