import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplyWhenFree, NewWorkGate, type ApplyWhenFreeDeps } from '../server/applyWhenFree';
import { SelfUpdater, UpdateBlockedError } from '../server/selfUpdate';
import { removeTempSync } from './support/tmp';

// "Quando todos ficarem livres" (manual e automático) sobre o Atualizar de verdade (SelfUpdater e git em repositórios de mentira): mudança própria do dono NUNCA é descartada por esse caminho
// (`UpdateBlockedError` vira aviso, sem tocar em nada), e a mudança que a versão já traz continua sendo descartada com a cópia de segurança. Mais a ligação das duas rotas de Atualizar
// (POST /api/update e POST /api/update/discard) com a espera: recusam durante a aplicação e abandonam a espera.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let dir: string;
let dev: string;
let app: string;
let backups: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString().trim();
const write = (cwd: string, file: string, text: string) => fs.writeFileSync(path.join(cwd, file), text);
const read = (cwd: string, file: string) => fs.readFileSync(path.join(cwd, file), 'utf8');
const commit = (cwd: string, msg: string) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', msg);
};
const release = (tag: string) => {
  git(dev, 'tag', '-a', tag, '-m', `versão ${tag}`);
  git(dev, 'push', '-q', 'origin', 'main', tag);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error('não chegou a tempo');
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-wfupd-'));
  backups = path.join(dir, 'home', 'backups', 'atualizar');
  const remote = path.join(dir, 'remote.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  dev = path.join(dir, 'dev');
  git(dir, 'clone', '-q', remote, dev);
  git(dev, 'checkout', '-q', '-b', 'main');
  write(dev, 'a.txt', 'a1\n');
  write(dev, 'c.txt', 'c1\n');
  commit(dev, 'inicial');
  release('v0.1.0');
  app = path.join(dir, 'app');
  git(dir, 'clone', '-q', remote, app);
  write(dev, 'a.txt', 'a2\n');
  write(dev, 'c.txt', 'c2\n');
  commit(dev, 'v0.2.0');
  release('v0.2.0');
  git(app, 'fetch', '-q', '--tags');
});

afterEach(() => removeTempSync(dir));

/** A espera de verdade (`ApplyWhenFree`) sobre o `SelfUpdater` de verdade, igual à ligação de server/index.ts: `apply: () => updater.apply()`, sem `discardOwn`. */
function wired(opts: { auto?: boolean } = {}) {
  const updater = new SelfUpdater(app, 60_000, { backupRoot: backups, log: () => {} });
  const calls: string[] = [];
  const gate = new NewWorkGate();
  const deps: ApplyWhenFreeDeps = {
    daemon: true,
    file: path.join(dir, 'update-notice.json'),
    chats: () => [],
    inFlight: () => 0,
    operations: () => [],
    gate,
    close: () => void calls.push('close'),
    reopen: () => void calls.push('reopen'),
    leaving: () => false,
    localStatus: () => updater.check(false),
    fetchStatus: () => updater.check(true),
    apply: () => {
      calls.push('apply');
      return updater.apply();
    },
    restart: async (why) => void calls.push(`restart:${why}`),
    autoEnabled: async () => opts.auto ?? false,
    pollMs: 5,
    settleMs: 0,
    log: () => {},
  };
  return { ctl: new ApplyWhenFree(deps), updater, calls, gate };
}

const applies = (calls: string[]) => calls.filter((c) => c === 'apply').length;
const restarted = (calls: string[]) => calls.some((c) => c.startsWith('restart'));
const headBefore = () => git(app, 'rev-parse', 'HEAD');

describe('mudança própria no "quando todos ficarem livres": o dono decide, nunca o servidor', () => {
  it('manual: aviso "mudanças locais" que manda ao Atualizar, sem descartar nada (nem o que já está na versão), sem reiniciar e com o servidor aberto', async () => {
    const h = wired();
    write(app, 'c.txt', 'meu c\n'); // mudança própria: a v0.2.0 tem outro c
    write(app, 'a.txt', 'a2\n'); // já está na v0.2.0 (poderia ser descartada sozinha, mas a lista tem mudança própria: nada sai)
    const head = headBefore();

    await h.ctl.request({ action: 'update' });
    await until(() => h.ctl.state().failure !== null);

    expect(h.calls).toEqual(['close', 'apply', 'reopen']);
    expect(h.gate.holding()).toBe(false);
    expect(h.ctl.state()).toMatchObject({
      waiting: null,
      failure: {
        mode: 'manual',
        action: 'update',
        target: 'v0.2.0',
        kind: 'local-changes',
        changedCode: false,
        error: expect.stringMatching(/mudado\(s\) à mão.*c\.txt.*descartar e atualizar/s),
        hint: expect.stringMatching(/Nada foi descartado.*não foi reiniciado.*Abra Atualizar: ele mostra a lista/s),
      },
      done: null,
    });
    expect(h.ctl.state().failure!.hint).not.toMatch(/automática/);
    // Nada tocado: os dois arquivos como estavam, o HEAD no mesmo lugar, nenhuma cópia de segurança.
    expect(read(app, 'c.txt')).toBe('meu c\n');
    expect(read(app, 'a.txt')).toBe('a2\n');
    expect(headBefore()).toBe(head);
    expect(fs.existsSync(backups)).toBe(false);
    expect(restarted(h.calls)).toBe(false);
  });

  it('automático: vira aviso visível, não repete a mesma versão (nem a cada busca) e uma versão mais nova arma de novo', async () => {
    const h = wired({ auto: true });
    write(app, 'c.txt', 'meu c\n');
    const head = headBefore();

    await h.ctl.evaluateAuto(await h.updater.check(true));
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', target: 'v0.2.0' });
    await until(() => h.ctl.state().failure !== null);

    expect(h.ctl.state()).toMatchObject({
      waiting: null,
      failure: { mode: 'auto', target: 'v0.2.0', kind: 'local-changes', hint: expect.stringMatching(/Abra Atualizar.*não tenta esta versão de novo/s) },
    });
    expect(h.calls).toEqual(['close', 'apply', 'reopen']);
    expect(read(app, 'c.txt')).toBe('meu c\n');
    expect(headBefore()).toBe(head);
    expect(fs.existsSync(backups)).toBe(false);

    // As buscas seguintes (a cada 6 h) acham a mesma versão: nada de laço, nem fechar o servidor de novo.
    for (let i = 0; i < 3; i++) await h.ctl.evaluateAuto(await h.updater.check(true));
    expect(h.ctl.state().waiting).toBeNull();
    await sleep(60);
    expect(applies(h.calls)).toBe(1);
    expect(h.calls).toEqual(['close', 'apply', 'reopen']);

    // Saiu uma versão mais nova: o automático tenta (e a mudança própria ainda barra, com o aviso novo).
    write(dev, 'c.txt', 'c3\n');
    commit(dev, 'v0.3.0');
    release('v0.3.0');
    // Outro `SelfUpdater`: o do teste guarda a busca por 1 min (a busca "agora" repetida devolve a de antes).
    await h.ctl.evaluateAuto(await new SelfUpdater(app, 60_000, { backupRoot: backups, log: () => {} }).check(true));
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', target: 'v0.3.0' });
    await until(() => applies(h.calls) === 2);
    await until(() => h.ctl.state().waiting === null);
    expect(h.ctl.state().failure).toMatchObject({ kind: 'local-changes', target: 'v0.3.0' });
    expect(read(app, 'c.txt')).toBe('meu c\n');
    expect(restarted(h.calls)).toBe(false);
  });

  it('só o que a versão já traz: segue descartando sozinho, com a cópia de segurança, e atualiza e reinicia (o comportamento do Atualizar)', async () => {
    const h = wired({ auto: true });
    write(app, 'a.txt', 'a2\n'); // igual ao da v0.2.0
    await h.ctl.evaluateAuto(await h.updater.check(true));
    await until(() => restarted(h.calls));

    expect(h.calls).toEqual(['close', 'apply', 'restart:atualização quando todos ficaram livres']);
    expect(h.ctl.state()).toMatchObject({ failure: null, done: { to: 'v0.2.0', mode: 'auto' } });
    expect(read(app, 'a.txt')).toBe('a2\n');
    expect(read(app, 'c.txt')).toBe('c2\n');
    // A cópia do que saiu ficou na pasta de backups.
    expect(fs.readdirSync(backups)).toHaveLength(1);
  });

  it('o erro que o `apply` lança é o `UpdateBlockedError` com a lista (o que o Atualizar manual mostra), e a espera não o descarta por conta própria', async () => {
    const updater = new SelfUpdater(app, 60_000, { backupRoot: backups, log: () => {} });
    write(app, 'c.txt', 'meu c\n');
    const err = await updater.apply().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdateBlockedError);
    expect((err as UpdateBlockedError).changes.files.map((f) => f.path)).toEqual(['c.txt']);
    expect(read(app, 'c.txt')).toBe('meu c\n');
  });
});

describe('as rotas de Atualizar e a espera (server/index.ts)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
  /** O corpo da rota: do padrão da URL até o `],` que a fecha. */
  const route = (pattern: string) => {
    const at = src.indexOf(pattern);
    expect(at, pattern).toBeGreaterThan(0);
    return src.slice(at, src.indexOf('\n  ],', at));
  };

  it('POST /api/update e POST /api/update/discard: só a tela, recusam durante a aplicação, abandonam a espera e terminam no `finishUpdate` (o reinício pelo vigia)', () => {
    const update = route("/^\\/api\\/update$/,\n    async ({ fromBrowser, userAgent })");
    const discard = route('/^\\/api\\/update\\/discard$/');
    for (const body of [update, discard]) {
      expect(body).toContain("if (!fromBrowser) throw new BadRequest('só pelo Claudio’s Club')");
      expect(body).toContain('assertNotApplying();');
      expect(body).toContain('whenFree.abandon();');
      expect(body).toContain('finishUpdate(await updater.');
      // Recusar a aplicação em curso vem antes de qualquer coisa que mexa no git; abandonar a espera, antes do `apply`.
      expect(body.indexOf('assertNotApplying();')).toBeLessThan(body.indexOf('whenFree.abandon();'));
      expect(body.indexOf('whenFree.abandon();')).toBeLessThan(body.indexOf('finishUpdate('));
    }
    expect(update).toContain('finishUpdate(await updater.apply(), userAgent)');
    expect(discard).toContain('finishUpdate(await updater.discardAndApply(fromBrowser, paths), userAgent)');
    // O corpo malformado (400) não cancela a espera do dono: a validação vem antes do `abandon`.
    expect(discard.indexOf('parse(UpdateDiscardBody, body)')).toBeLessThan(discard.indexOf('whenFree.abandon();'));
    // `finishUpdate` é quem reinicia pelo vigia.
    const finish = src.slice(src.indexOf('function finishUpdate('), src.indexOf('/** O pedido é de quem não pode (403). */'));
    expect(finish).toContain('if (UNDER_DAEMON) setTimeout(() => void shutdown(false, userAgent), 300);');
  });

  it('`assertNotApplying` responde 409 enquanto a espera aplica; a espera de `apply` é `updater.apply()` puro (sem `discardOwn`: só o dono descarta, pelo /discard)', () => {
    expect(src).toMatch(/function assertNotApplying\(\): void \{\s*if \(whenFree\.applying\(\)\) throw new WhenFreeError\(409,/);
    const deps = src.slice(src.indexOf('const whenFree = new ApplyWhenFree({'), src.indexOf('updater.onChecked('));
    expect(deps).toContain('apply: () => updater.apply(),');
    expect(deps).not.toMatch(/discardOwn|discardAndApply/);
  });
});
