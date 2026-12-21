import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionTokens } from '../server/callers';
import { codexDenyPaths } from '../server/chat/codexArgs';
import { MYCO_HOME } from '../server/config';
import { gate } from '../server/gate';
import { Pairing } from '../server/pairing';
import { applyUpdate, defaultBackupRoot, SelfUpdater, UpdateBlockedError, UpdateError } from '../server/selfUpdate';
import { peopleRuleDir, secretDenyRules } from '../server/staff/ficha';
import { backupLocalChanges, classifyLocalChanges, discardLocalChanges, ensureBackupsDir, unsafePathReason, type ClassifiedChange, type Classification } from '../server/updateChanges';
import { removeTempSync } from './support/tmp';

// Mudança local na hora de Atualizar, em repositórios de mentira (um "GitHub" bare, o clone do dev que publica as versões e o clone do Club).
// A versão de destino v0.2.0 mexe nos arquivos de formas diferentes, e cada arquivo do clone do Club exercita uma regra da classificação.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let dir: string;
let app: string;
let dev: string;
let backups: string;
const POSIX = process.platform !== 'win32';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString().trim();
const write = (cwd: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
};
const read = (cwd: string, file: string) => fs.readFileSync(path.join(cwd, file), 'utf8');
const commit = (cwd: string, msg: string) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', msg);
};
/** n linhas "linha i", com as de `over` trocadas. */
const lines = (n: number, over: Record<number, string> = {}) => `${Array.from({ length: n }, (_, i) => over[i + 1] ?? `linha ${i + 1}`).join('\n')}\n`;
const noInstall = async () => ({ ok: true, out: '', err: '' });
const status = (cwd: string) => git(cwd, 'status', '--porcelain', '--untracked-files=no');
const release = (tag: string) => {
  git(dev, 'tag', '-a', tag, '-m', `versão ${tag}`);
  git(dev, 'push', '-q', 'origin', 'main', tag);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-updchg-'));
  backups = path.join(dir, 'home', 'backups', 'atualizar');
  const remote = path.join(dir, 'remote.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  dev = path.join(dir, 'dev');
  git(dir, 'clone', '-q', remote, dev);
  git(dev, 'checkout', '-q', '-b', 'main');
  for (const f of ['a', 'c', 'd']) write(dev, `${f}.txt`, lines(10));
  for (const f of ['b', 'e']) write(dev, `${f}.txt`, lines(12));
  for (const f of ['f', 'g']) write(dev, `${f}.txt`, lines(5));
  write(dev, 'run.sh', '#!/bin/sh\n');
  write(dev, 'sub/x.txt', 'x\n');
  write(dev, '.gitignore', '*.local\n');
  commit(dev, 'inicial');
  release('v0.1.0');
  app = path.join(dir, 'app');
  git(dir, 'clone', '-q', remote, app);

  // O que a v0.2.0 faz em cada arquivo.
  write(dev, 'a.txt', lines(10, { 2: 'A1' }));
  commit(dev, 'a: primeira');
  write(dev, 'a.txt', lines(10, { 2: 'A2' }));
  commit(dev, 'a: segunda');
  write(dev, 'b.txt', lines(12, { 1: 'B1', 11: 'B11' }));
  commit(dev, 'b: duas mudanças de uma vez');
  write(dev, 'c.txt', lines(10, { 5: 'destino' }));
  commit(dev, 'c');
  write(dev, 'e.txt', lines(12, { 1: 'E-destino' }));
  commit(dev, 'e');
  git(dev, 'rm', '-q', 'f.txt');
  git(dev, 'commit', '-q', '-m', 'f some');
  write(dev, 'g.txt', lines(5, { 1: 'g2' }));
  commit(dev, 'g');
  release('v0.2.0');
  // Depois da versão: não conta para o Atualizar.
  write(dev, 'depois.txt', 'depois\n');
  commit(dev, 'só no main');
  git(dev, 'push', '-q', 'origin', 'main');
  git(app, 'fetch', '-q', '--tags');
});

afterEach(() => removeTempSync(dir));

/** As mudanças locais de cada tipo de caso. */
const edits = {
  /** igual a uma versão intermediária do histórico (a v0.2.0 tem a A2) */
  a: () => write(app, 'a.txt', lines(10, { 2: 'A1' })),
  /** só a metade que a versão já traz (linha 11): o merge de 3 vias dá a versão */
  b: () => write(app, 'b.txt', lines(12, { 11: 'B11' })),
  /** a mesma linha, outro texto: conflito */
  c: () => write(app, 'c.txt', lines(10, { 5: 'local' })),
  /** a versão nem mexe neste arquivo */
  d: () => write(app, 'd.txt', lines(10, { 3: 'meu' })),
  /** o merge fecha limpo, mas não dá a versão (a mudança daqui continua lá) */
  e: () => write(app, 'e.txt', lines(12, { 12: 'meu-e' })),
  /** apagado aqui, e a versão também apaga */
  f: () => fs.rmSync(path.join(app, 'f.txt')),
  /** apagado aqui, e a versão mudou o arquivo */
  g: () => fs.rmSync(path.join(app, 'g.txt')),
  /** só o bit de executável */
  run: () => fs.chmodSync(path.join(app, 'run.sh'), 0o755),
};

const byPath = (files: { path: string }[]) => Object.fromEntries(files.map((f) => [f.path, f])) as Record<string, ClassifiedChange>;

describe('classificar a mudança local contra a versão de destino', () => {
  it('"já está no destino": igual a versão do histórico, merge de 3 vias que dá a versão, apagado que a versão também apaga; o resto é mudança própria', async () => {
    edits.a();
    edits.b();
    edits.c();
    edits.d();
    edits.e();
    edits.f();
    edits.g();
    if (POSIX) edits.run();
    const c = await classifyLocalChanges(app, 'v0.2.0');
    const f = byPath(c.files);
    const tag = git(app, 'rev-parse', 'refs/tags/v0.2.0^{commit}');
    expect(c).toMatchObject({ target: 'v0.2.0', head: git(app, 'rev-parse', 'HEAD'), targetCommit: tag });
    expect(f['a.txt']).toMatchObject({ kind: 'integrated', why: 'history', state: 'modified', touched: true });
    expect(f['b.txt']).toMatchObject({ kind: 'integrated', why: 'merge', state: 'modified', touched: true });
    expect(f['f.txt']).toMatchObject({ kind: 'integrated', why: 'history', state: 'deleted' });
    expect(f['c.txt']).toMatchObject({ kind: 'own', why: 'conflict', touched: true });
    expect(f['d.txt']).toMatchObject({ kind: 'own', why: 'differs', touched: false });
    expect(f['e.txt']).toMatchObject({ kind: 'own', why: 'differs', touched: true });
    expect(f['g.txt']).toMatchObject({ kind: 'own', why: 'differs', state: 'deleted' });
    if (POSIX) expect(f['run.sh']).toMatchObject({ kind: 'own', why: 'differs' });
    expect(c.files.map((x) => x.path)).toEqual([...c.files.map((x) => x.path)].sort());
    // Cada arquivo traz a frase para a tela, com a versão.
    for (const x of c.files) expect(x.reason).toContain(x.kind === 'integrated' || x.why !== 'unsupported' ? 'v0.2.0' : '');
  });

  it('o arquivo mexido por quem não é a versão volta com `touched: false`; um tipo de mudança que não sabe descartar é "unsupported" (arquivo novo no índice)', async () => {
    write(app, 'novo.txt', 'novo\n');
    git(app, 'add', 'novo.txt');
    const c = await classifyLocalChanges(app, 'v0.2.0');
    expect(c.files).toEqual([expect.objectContaining({ path: 'novo.txt', kind: 'own', why: 'unsupported', state: 'other', blob: null })]);
  });

  it('arquivo não rastreado e arquivo ignorado não aparecem: nem são lidos', async () => {
    write(app, 'solto.txt', 'solto\n');
    write(app, 'cache.local', 'cache\n');
    expect((await classifyLocalChanges(app, 'v0.2.0')).files).toEqual([]);
  });

  it('a versão de destino só aceita tag vX.Y.Z (a ref é escolhida pelo servidor)', async () => {
    await expect(classifyLocalChanges(app, 'main')).rejects.toThrow(/inválida/);
    await expect(classifyLocalChanges(app, 'v9.9.9')).rejects.toThrow(/não achei/);
    await expect(classifyLocalChanges(app, '--upload-pack=x')).rejects.toThrow(/inválida/);
  });
});

describe('Atualizar com mudança local', () => {
  const logs: string[] = [];
  const log = (l: string) => void logs.push(l);
  beforeEach(() => {
    logs.length = 0;
  });

  it('tudo já está no destino: guarda a cópia, descarta e atualiza sozinho (o log diz os arquivos e onde ficou a cópia)', async () => {
    edits.a();
    edits.b();
    edits.f();
    git(app, 'add', 'a.txt'); // mudança no índice também volta
    write(app, 'solto.txt', 'não rastreado\n');
    write(app, 'cache.local', 'ignorado\n');
    const head = git(app, 'rev-parse', 'HEAD');

    const r = await applyUpdate(app, noInstall, { backupRoot: backups, log });
    expect(r).toMatchObject({ to: 'v0.2.0', installed: false });
    expect(r.discarded!.files).toEqual(['a.txt', 'b.txt', 'f.txt']);
    expect(r.discarded!.own).toEqual([]);

    // A cópia: patch + o conteúdo de cada arquivo, com HEAD e destino.
    const bk = r.discarded!.backup;
    expect(path.dirname(bk)).toBe(backups);
    expect(read(bk, 'files/a.txt')).toBe(lines(10, { 2: 'A1' }));
    expect(read(bk, 'files/b.txt')).toBe(lines(12, { 11: 'B11' }));
    expect(fs.existsSync(path.join(bk, 'files', 'f.txt'))).toBe(false); // apagado: o patch é que guarda
    const patch = read(bk, 'patch.diff');
    expect(patch).toContain('diff --git a/a.txt b/a.txt');
    expect(patch).toContain('deleted file mode');
    const meta = JSON.parse(read(bk, 'meta.json')) as { head: string; target: string; targetCommit: string; files: { path: string; kind: string }[] };
    expect(meta).toMatchObject({ head, target: 'v0.2.0', targetCommit: git(app, 'rev-parse', 'refs/tags/v0.2.0^{commit}') });
    expect(meta.files.map((f) => f.path)).toEqual(['a.txt', 'b.txt', 'f.txt']);
    if (POSIX) {
      expect(fs.statSync(bk).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(bk, 'patch.diff')).mode & 0o777).toBe(0o600);
    }

    // O log traz os arquivos e o caminho da cópia.
    expect(logs).toHaveLength(1);
    for (const piece of ['a.txt', 'b.txt', 'f.txt', 'v0.2.0', bk]) expect(logs[0]).toContain(piece);

    // O código está na versão (e só nela); o que não é rastreado ou está ignorado ficou como estava.
    expect(git(app, 'rev-parse', 'HEAD')).toBe(git(app, 'rev-parse', 'refs/tags/v0.2.0^{commit}'));
    expect(read(app, 'a.txt')).toBe(lines(10, { 2: 'A2' }));
    expect(fs.existsSync(path.join(app, 'f.txt'))).toBe(false);
    expect(status(app)).toBe('');
    expect(read(app, 'solto.txt')).toBe('não rastreado\n');
    expect(read(app, 'cache.local')).toBe('ignorado\n');
    expect(fs.existsSync(path.join(app, 'depois.txt'))).toBe(false);
  });

  it('com mudança própria: recusa sozinho, devolve a lista classificada e não mexe em nada (nem cria cópia)', async () => {
    edits.a();
    edits.c();
    edits.d();
    const head = git(app, 'rev-parse', 'HEAD');
    const err = await applyUpdate(app, noInstall, { backupRoot: backups, log }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdateBlockedError);
    const blocked = err as UpdateBlockedError;
    expect(blocked.message).toMatch(/2 arquivo\(s\) mudado\(s\) à mão que a v0\.2\.0 não tem \(c\.txt, d\.txt\)/);
    expect(blocked.changes).toMatchObject({ target: 'v0.2.0', allIntegrated: false, backupRoot: backups });
    expect(blocked.changes.files.map((f) => [f.path, f.kind, f.why])).toEqual([
      ['a.txt', 'integrated', 'history'],
      ['c.txt', 'own', 'conflict'],
      ['d.txt', 'own', 'differs'],
    ]);
    expect(JSON.stringify(blocked.changes)).not.toContain('"blob"');
    expect(git(app, 'rev-parse', 'HEAD')).toBe(head);
    expect(read(app, 'a.txt')).toBe(lines(10, { 2: 'A1' }));
    expect(read(app, 'c.txt')).toBe(lines(10, { 5: 'local' }));
    expect(fs.existsSync(backups)).toBe(false);
    expect(logs).toEqual([]);
  });

  it('a cópia de segurança falhou: nada é descartado e o motivo vem na mensagem', async () => {
    edits.a();
    edits.b();
    const head = git(app, 'rev-parse', 'HEAD');
    // O "backupRoot" é um arquivo comum: a pasta da cópia não pode ser criada.
    const notADir = path.join(dir, 'arquivo');
    fs.writeFileSync(notADir, 'x');
    const err = await applyUpdate(app, noInstall, { backupRoot: notADir, log }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdateError);
    expect((err as Error).message).toMatch(/a cópia de segurança falhou \(.+\): não descartei nada/);
    expect(git(app, 'rev-parse', 'HEAD')).toBe(head);
    expect(read(app, 'a.txt')).toBe(lines(10, { 2: 'A1' }));
    expect(read(app, 'b.txt')).toBe(lines(12, { 11: 'B11' }));
    expect(logs).toEqual([]);
  });

  it('um arquivo que sumiria da cópia no meio (mudou depois de classificar): nada é descartado', async () => {
    edits.a();
    const c = await classifyLocalChanges(app, 'v0.2.0');
    const bk = await backupLocalChanges(app, c, c.files, backups);
    write(app, 'a.txt', lines(10, { 2: 'mexi de novo' })); // depois da cópia, antes do descarte
    await expect(discardLocalChanges(app, c, c.files, bk)).rejects.toThrow(/a\.txt mudou depois da cópia de segurança: não descartei nada/);
    expect(read(app, 'a.txt')).toBe(lines(10, { 2: 'mexi de novo' }));
    // E o HEAD que andou também barra.
    const c2 = await classifyLocalChanges(app, 'v0.2.0');
    commitInApp('outro');
    await expect(discardLocalChanges(app, c2, c2.files, bk)).rejects.toThrow(/o código mudou durante o Atualizar/);
  });

  it('arquivo não rastreado nunca é apagado: se a versão traria um arquivo com o mesmo nome, o git recusa e o arquivo fica', async () => {
    write(dev, 'novo.txt', 'da versão\n');
    commit(dev, 'novo');
    release('v0.3.0');
    git(app, 'fetch', '-q', '--tags');
    edits.a();
    write(app, 'novo.txt', 'meu, não rastreado\n');
    const err = await applyUpdate(app, noInstall, { backupRoot: backups, log }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdateError);
    expect((err as Error).message).toMatch(/não conseguiu avançar/);
    expect((err as Error).message).toContain('cópia de segurança em');
    expect(read(app, 'novo.txt')).toBe('meu, não rastreado\n');
    // Os descartados (só os rastreados da lista) seguem salvos na cópia.
    const [bk] = fs.readdirSync(backups);
    expect(read(path.join(backups, bk!), 'files/a.txt')).toBe(lines(10, { 2: 'A1' }));
  });
});

describe('"descartar e atualizar" (só a tela do dono)', () => {
  const logs: string[] = [];
  const log = (l: string) => void logs.push(l);
  let updater: SelfUpdater;
  beforeEach(() => {
    logs.length = 0;
    updater = new SelfUpdater(app, 60_000, { backupRoot: backups, log });
  });
  const seen = (...f: string[]) => f.sort();

  it('a lista classificada vem de `changes()`: com a pasta das cópias e se tudo já está na versão', async () => {
    expect(await updater.changes()).toMatchObject({ files: [], allIntegrated: false, backupRoot: backups });
    edits.a();
    expect(await updater.changes()).toMatchObject({ target: 'v0.2.0', allIntegrated: true, files: [{ path: 'a.txt', kind: 'integrated' }] });
    edits.c();
    const c = await updater.changes();
    expect(c.allIntegrated).toBe(false);
    expect(c.head).toBe(git(app, 'rev-parse', '--short=7', 'HEAD'));
    expect(c.files.map((f) => f.path)).toEqual(['a.txt', 'c.txt']);
  });

  it('chamada que não é da tela do dono é recusada, sem descartar nada', async () => {
    edits.c();
    await expect(updater.discardAndApply(false, ['c.txt'])).rejects.toThrow('só pelo Claudio’s Club');
    expect(read(app, 'c.txt')).toBe(lines(10, { 5: 'local' }));
    expect(fs.existsSync(backups)).toBe(false);
    expect(git(app, 'rev-parse', 'HEAD')).not.toBe(git(app, 'rev-parse', 'refs/tags/v0.2.0^{commit}'));
  });

  it('pelo HTTP: o gate do servidor só entrega `fromBrowser` à tela pareada; funcionário (x-myco, sem cookie) é recusado', async () => {
    edits.c();
    const pairing = new Pairing(path.join(dir, 'secrets', 'pairing.key'));
    const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', 'claudio.localhost']);
    const srv = http.createServer((req, res) => {
      const g = gate(req, res, { pairing, tokens: new SessionTokens(), localHostnames: LOCAL, isLocalOrigin: (o) => !o || LOCAL.has(new URL(o).hostname), log: () => {} });
      if (!g) return;
      updater.discardAndApply(g.fromBrowser, ['c.txt']).then(
        (r) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(r));
        },
        (e: Error) => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        },
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const post = (headers: Record<string, string>): Promise<{ status: number; body: { error?: string; discarded?: unknown } }> =>
      new Promise((resolve, reject) => {
        const req = http.request(`${base}/api/update/discard`, { method: 'POST', headers }, (res) => {
          let text = '';
          res.setEncoding('utf8').on('data', (d: string) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || '{}') }));
        });
        req.on('error', reject);
        req.end('{}');
      });
    try {
      expect(await post({ 'x-myco': '1' })).toEqual({ status: 400, body: { error: 'só pelo Claudio’s Club' } });
      expect((await post({ 'x-myco': '1', origin: 'http://localhost:4848' })).status).toBe(403); // Origin forjado, sem o cookie do pareamento
      expect((await post({})).status).toBe(403);
      expect(read(app, 'c.txt')).toBe(lines(10, { 5: 'local' }));
      const tela = await post({ 'x-myco': '1', origin: 'http://localhost:4848', cookie: pairing.setCookieHeader().split(';')[0]! });
      expect(tela.status).toBe(200);
      expect(read(app, 'c.txt')).toBe(lines(10, { 5: 'destino' }));
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('o código da rota: POST só da tela, corpo validado com a confirmação, 409 com a lista', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
    const route = /\/\^\\\/api\\\/update\\\/discard\$\/,([\s\S]*?)\n  \],/.exec(src)![1]!;
    expect(src).toMatch(/'POST',\s*\/\^\\\/api\\\/update\\\/discard\$\//);
    expect(route).toContain("if (!fromBrowser) throw new BadRequest('só pelo Claudio’s Club')");
    expect(route).toContain('parse(UpdateDiscardBody, body)');
    expect(route).toContain('updater.discardAndApply(fromBrowser, paths)');
    expect(src).toContain('confirm: z.literal(true)');
    expect(src).toContain("if (err instanceof UpdateBlockedError) return send(res, 409, { error: err.message, code: 'local-changes', changes: err.changes });");
    // O Atualizar comum também é só da tela.
    expect(/\/\^\\\/api\\\/update\$\/,\s*async \(\{ fromBrowser, userAgent \}\) => \{\s*if \(!fromBrowser\) throw new BadRequest/.test(src)).toBe(true);
  });

  it('a lista mudou desde que o dono a viu: nada é descartado e volta a lista nova', async () => {
    edits.c();
    edits.d();
    const err = await updater.discardAndApply(true, seen('c.txt')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdateBlockedError);
    expect((err as Error).message).toMatch(/mudou desde que você a viu/);
    expect((err as UpdateBlockedError).changes.files.map((f) => f.path)).toEqual(['c.txt', 'd.txt']);
    expect(read(app, 'd.txt')).toBe(lines(10, { 3: 'meu' }));
    expect(fs.existsSync(backups)).toBe(false);
  });

  it('tipo de mudança que não sabe descartar (arquivo novo no índice) barra o descarte inteiro, com o motivo', async () => {
    edits.c();
    write(app, 'novo.txt', 'novo\n');
    git(app, 'add', 'novo.txt');
    const err = await updater.discardAndApply(true, seen('c.txt', 'novo.txt')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdateBlockedError);
    expect((err as Error).message).toMatch(/não descarta novo\.txt \(arquivo novo/);
    expect(read(app, 'c.txt')).toBe(lines(10, { 5: 'local' }));
    expect(fs.existsSync(backups)).toBe(false);
  });

  it('descarta também a mudança própria, com a cópia de segurança, e atualiza', async () => {
    edits.a();
    edits.c();
    edits.d();
    edits.g();
    const r = await updater.discardAndApply(true, seen('a.txt', 'c.txt', 'd.txt', 'g.txt'));
    expect(r).toMatchObject({ to: 'v0.2.0' });
    expect(r.discarded).toMatchObject({ files: ['a.txt', 'c.txt', 'd.txt', 'g.txt'], own: ['c.txt', 'd.txt', 'g.txt'] });
    const bk = r.discarded!.backup;
    expect(read(bk, 'files/c.txt')).toBe(lines(10, { 5: 'local' }));
    expect(read(bk, 'files/d.txt')).toBe(lines(10, { 3: 'meu' }));
    expect(read(bk, 'patch.diff')).toContain('diff --git a/d.txt b/d.txt');
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/descartei 1 arquivo\(s\) que já estão na v0\.2\.0: a\.txt/);
    expect(logs[1]).toMatch(/por pedido do dono 3 arquivo\(s\) de mudança própria.*c\.txt, d\.txt, g\.txt.*cópia de segurança em /);
    expect(logs[1]).toContain(bk);
    expect(status(app)).toBe('');
    expect(read(app, 'c.txt')).toBe(lines(10, { 5: 'destino' }));
    expect(read(app, 'd.txt')).toBe(lines(10));
  });
});

describe('caminho com link simbólico ou fora do repositório', () => {
  let outside: string;
  beforeEach(() => {
    outside = path.join(dir, 'fora');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'segredo.txt'), 'segredo\n');
    fs.writeFileSync(path.join(outside, 'x.txt'), 'de fora\n');
  });
  const link = (target: string, at: string) => {
    try {
      fs.symlinkSync(target, at, 'dir');
    } catch {
      return false; // Windows sem permissão de link
    }
    return true;
  };

  it('unsafePathReason: `..`, absoluto, .git, barra invertida, quebra de linha e link no meio do caminho são recusados; arquivo apagado é seguro', async () => {
    const root = fs.realpathSync(app);
    for (const bad of ['../x.txt', 'a/../../x', '/etc/passwd', 'C:/x', '.git/config', 'sub/.GIT/x', 'a\\b', 'a\nb', '', './a.txt', 'a//b']) {
      expect(await unsafePathReason(root, bad), bad).not.toBeNull();
    }
    expect(await unsafePathReason(root, 'a.txt')).toBeNull();
    expect(await unsafePathReason(root, 'sub/x.txt')).toBeNull();
    expect(await unsafePathReason(root, 'nao/existe.txt')).toBeNull();
    expect(await unsafePathReason(root, 'sub')).toBe('não é um arquivo comum');
    if (link(outside, path.join(app, 'elo'))) {
      expect(await unsafePathReason(root, 'elo/x.txt')).toMatch(/link simbólico/);
      expect(await unsafePathReason(root, 'elo')).toMatch(/link simbólico/);
    }
  });

  it('pasta tracked trocada por link: os arquivos dela viram "unsupported" (não são lidos nem copiados) e o Atualizar para, mesmo no descarte do dono', async () => {
    fs.renameSync(path.join(app, 'sub'), path.join(dir, 'sub-guardada'));
    if (!link(outside, path.join(app, 'sub'))) return;
    edits.c();
    const c = await classifyLocalChanges(app, 'v0.2.0');
    expect(byPath(c.files)['sub/x.txt']).toMatchObject({ kind: 'own', why: 'unsupported' });
    expect(byPath(c.files)['sub/x.txt']!.reason).toMatch(/link simbólico/);

    const updater = new SelfUpdater(app, 60_000, { backupRoot: backups, log: () => {} });
    await expect(updater.apply()).rejects.toBeInstanceOf(UpdateBlockedError);
    const err = await updater.discardAndApply(true, ['c.txt', 'sub/x.txt']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdateBlockedError);
    expect((err as Error).message).toMatch(/não descarta sub\/x\.txt/);
    expect(fs.existsSync(backups)).toBe(false);
    expect(read(outside, 'x.txt')).toBe('de fora\n');
    expect(read(app, 'c.txt')).toBe(lines(10, { 5: 'local' }));
  });

  it('arquivo rastreado trocado por link para fora: tipo trocado, "unsupported"; o alvo nunca é lido', async () => {
    fs.rmSync(path.join(app, 'd.txt'));
    fs.symlinkSync(path.join(outside, 'segredo.txt'), path.join(app, 'd.txt'));
    const c = await classifyLocalChanges(app, 'v0.2.0');
    expect(c.files).toEqual([expect.objectContaining({ path: 'd.txt', kind: 'own', why: 'unsupported', blob: null })]);
    expect(JSON.stringify(c)).not.toContain('segredo');
  });

  it('a cópia e o descarte conferem o caminho de novo: um caminho por link, mesmo vindo de uma lista, não é copiado nem tocado', async () => {
    if (!link(outside, path.join(app, 'elo'))) return;
    const c: Classification = await classifyLocalChanges(app, 'v0.2.0');
    const forged: ClassifiedChange = { path: 'elo/segredo.txt', state: 'modified', kind: 'own', why: 'differs', reason: 'forjado', touched: false, blob: 'f'.repeat(40) };
    await expect(backupLocalChanges(app, c, [forged], backups)).rejects.toThrow(/link simbólico.*não descartei nada/);
    // A pasta da cópia que chegou a ser criada é apagada.
    expect(fs.readdirSync(backups)).toEqual([]);
    await expect(discardLocalChanges(app, c, [forged], backups)).rejects.toThrow(/link simbólico/);
    for (const bad of ['../fora/segredo.txt', '/etc/passwd']) {
      await expect(backupLocalChanges(app, c, [{ ...forged, path: bad }], backups)).rejects.toThrow(/foge do padrão|sai da pasta/);
      await expect(discardLocalChanges(app, c, [{ ...forged, path: bad }], backups)).rejects.toThrow(/foge do padrão|sai da pasta/);
    }
    expect(read(outside, 'segredo.txt')).toBe('segredo\n');
  });

  it('nome com glob não leva outros arquivos junto (pathspec literal)', async () => {
    if (!POSIX) return; // `*` não vale em nome de arquivo no Windows
    write(dev, 'w1.js', 'um\n');
    write(dev, 'w2.js', 'dois\n');
    write(dev, '*.js', 'coringa\n');
    commit(dev, 'coringa');
    release('v0.3.0');
    git(app, 'pull', '-q', 'origin', 'main');
    git(app, 'fetch', '-q', '--tags');
    // `*.js` mudado aqui (igual à v0.4.0 que vem depois); os outros dois ficam como estão.
    write(dev, '*.js', 'coringa 2\n');
    commit(dev, 'coringa 2');
    release('v0.4.0');
    git(app, 'fetch', '-q', '--tags');
    write(app, '*.js', 'coringa 2\n');
    write(app, 'w1.js', 'mexido aqui\n');
    const c = await classifyLocalChanges(app, 'v0.4.0');
    expect(byPath(c.files)['*.js']).toMatchObject({ kind: 'integrated', why: 'history' });
    expect(byPath(c.files)['w1.js']).toMatchObject({ kind: 'own' });
    const bk = await backupLocalChanges(app, c, [byPath(c.files)['*.js']!], backups);
    await discardLocalChanges(app, c, [byPath(c.files)['*.js']!], bk);
    expect(read(app, 'w1.js')).toBe('mexido aqui\n');
    expect(read(app, '*.js')).toBe('coringa\n');
  });
});

describe('pasta das cópias de segurança', () => {
  it('é criada no boot com modo 0700 (e corrige uma que já existia aberta demais); repetir não muda nada', () => {
    const home = path.join(dir, 'casa');
    const b = ensureBackupsDir(home);
    expect(b).toBe(path.join(home, 'backups'));
    expect(fs.statSync(b).isDirectory()).toBe(true);
    if (POSIX) {
      expect(fs.statSync(b).mode & 0o777).toBe(0o700);
      fs.chmodSync(b, 0o755);
      ensureBackupsDir(home);
      expect(fs.statSync(b).mode & 0o777).toBe(0o700);
    }
    fs.writeFileSync(path.join(b, 'ficou.txt'), 'x');
    ensureBackupsDir(home);
    expect(fs.existsSync(path.join(b, 'ficou.txt'))).toBe(true);
  });

  it('o código da subida cria a pasta antes de qualquer conversa', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
    const listen = src.slice(src.indexOf('server.listen(PORT, HOST, () => {'));
    expect(listen.indexOf('ensureBackupsDir(MYCO_HOME)')).toBeGreaterThan(0);
    expect(listen.indexOf('ensureBackupsDir(MYCO_HOME)')).toBeLessThan(listen.indexOf('chats.cleanOrphans()'));
    expect(listen.indexOf('ensureBackupsDir(MYCO_HOME)')).toBeLessThan(listen.indexOf('restoreDirectFallbacks'));
  });

  it('fica onde a conversa de funcionário não lê nem grava: o Claude nega a pasta e o Codex também (existindo na partida)', async () => {
    // O padrão do Atualizar é <MYCO_HOME>/backups/atualizar, dentro da pasta negada.
    const rel = path.relative(path.join(MYCO_HOME, 'backups'), defaultBackupRoot());
    expect(rel).toBe('atualizar');

    const rules = secretDenyRules({ id: 'ana-1', projectId: 'p', name: 'Ana', engine: 'claude', servers: [], browser: false, sessions: [] } as never);
    const backupsRule = peopleRuleDir().replace(/people$/, 'backups');
    for (const tool of ['Read', 'Edit', 'Write']) expect(rules).toContain(`${tool}(${backupsRule}/**)`);

    const home = path.join(dir, 'home');
    const mycoHome = path.join(home, '.myco');
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(proj);
    // Sem a pasta na partida o Codex não a nega; com ela criada no boot, nega.
    expect(codexDenyPaths({ cwd: proj, projectPath: proj, home, mycoHome })).toEqual([]);
    ensureBackupsDir(mycoHome);
    expect(codexDenyPaths({ cwd: proj, projectPath: proj, home, mycoHome })).toEqual([path.join(mycoHome, 'backups')]);
  });
});

function commitInApp(msg: string) {
  write(app, 'extra.txt', `${msg}\n`);
  commit(app, msg);
}
