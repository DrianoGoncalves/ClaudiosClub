import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EditLedger, hashBefore } from '../server/discard/ledger';
import { rawBlobSha } from '../server/discard/safe';
import { tempDirs } from './support/tmp';

// O registro de autoria do descarte (server/discard/ledger.ts): feito pelo servidor a partir do fluxo das ferramentas; o que prova e o que não prova.

const tmp = tempDirs();
const sha = (text: string) => rawBlobSha(Buffer.from(text));

async function setup() {
  const base = await tmp('myco-ledger-');
  const root = path.join(base, 'proj');
  const home = path.join(base, 'home');
  await fs.mkdir(root, { recursive: true });
  const clock = { now: Date.parse('2026-12-21T12:00:00Z') };
  const ledger = new EditLedger(home, () => clock.now, () => {});
  const put = (rel: string, text: string) => fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true }).then(() => fs.writeFile(path.join(root, rel), text));
  const edit = (rel: string, from: string, to: string) => ({ file: path.join(root, rel), tool: 'Edit', input: { file_path: path.join(root, rel), old_string: from, new_string: to } });
  const write = (rel: string, content: string) => ({ file: path.join(root, rel), tool: 'Write', input: { content } });
  return { base, root, home, clock, ledger, put, edit, write };
}

describe('hashBefore: desfazer a edição no conteúdo de agora', () => {
  it('Edit e MultiEdit: o "antes" sai do conteúdo atual', () => {
    expect(hashBefore('Edit', { old_string: 'a', new_string: 'a\nb' }, Buffer.from('a\nb\n'))).toBe(sha('a\n'));
    const multi = { edits: [{ old_string: 'um', new_string: 'UM' }, { old_string: 'dois', new_string: 'DOIS' }] };
    expect(hashBefore('MultiEdit', multi, Buffer.from('UM e DOIS'))).toBe(sha('um e dois'));
  });

  it('o que não dá para provar não sai: new_string repetido, replace_all, apagar trecho, ferramenta que não edita, não é UTF-8', () => {
    expect(hashBefore('Edit', { old_string: 'x', new_string: 'y' }, Buffer.from('y y'))).toBeUndefined();
    expect(hashBefore('Edit', { old_string: 'x', new_string: 'y', replace_all: true }, Buffer.from('y'))).toBeUndefined();
    expect(hashBefore('Edit', { old_string: 'trecho', new_string: '' }, Buffer.from('sobrou'))).toBeUndefined();
    expect(hashBefore('Write', { content: 'x' }, Buffer.from('x'))).toBeUndefined();
    expect(hashBefore('Edit', { old_string: 'a', new_string: 'b' }, Buffer.from([0xff, 0xfe, 0x62]))).toBeUndefined();
    expect(hashBefore('Edit', undefined, Buffer.from('x'))).toBeUndefined();
  });
});

describe('EditLedger.proof', () => {
  it('Edit sobre arquivo limpo (o "antes" é o blob do HEAD): própria; cadeia contínua de edições da mesma conversa também', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'a\n', 'a\nb\n')]);
    expect(await t.ledger.proof('p', 'a.txt', 's1', sha('a\nb\n'), sha('a\n'))).toEqual({ authorship: 'own', others: [] });
    await t.put('a.txt', 'a\nb\nc\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'b\n', 'b\nc\n')]);
    expect(await t.ledger.proof('p', 'a.txt', 's1', sha('a\nb\nc\n'), sha('a\n'))).toEqual({ authorship: 'own', others: [] });
  });

  it('o furo do "último hash": Edit sobre arquivo que já estava sujo (o "antes" não é o do HEAD) não prova nada', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\ntrabalho de outro\nlinha minha\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'trabalho de outro\n', 'trabalho de outro\nlinha minha\n')]);
    expect((await t.ledger.proof('p', 'a.txt', 's1', sha('a\ntrabalho de outro\nlinha minha\n'), sha('a\n'))).authorship).toBe('unknown');
  });

  it('o arquivo mudou depois da última edição registrada (edição por shell): sem prova', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'a\n', 'a\nb\n')]);
    expect((await t.ledger.proof('p', 'a.txt', 's1', sha('a\nb\nshell\n'), sha('a\n'))).authorship).toBe('unknown');
    expect((await t.ledger.proof('p', 'a.txt', 's1', null, sha('a\n'))).authorship).toBe('unknown');
  });

  it('uma edição no meio que não começa onde a anterior terminou (alguém mexeu por shell entre as duas): quebra a cadeia', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'a\n', 'a\nb\n')]);
    await t.put('a.txt', 'a\nb\nSHELL\nc\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'b\nSHELL\n', 'b\nSHELL\nc\n')]);
    expect((await t.ledger.proof('p', 'a.txt', 's1', sha('a\nb\nSHELL\nc\n'), sha('a\n'))).authorship).toBe('unknown');
  });

  it('outra conversa na cadeia: "other", com o id dela; o Write inteiro recomeça a cadeia', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's2', t.root, [t.edit('a.txt', 'a\n', 'a\nb\n')]);
    await t.put('a.txt', 'a\nb\nc\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'b\n', 'b\nc\n')]);
    expect(await t.ledger.proof('p', 'a.txt', 's1', sha('a\nb\nc\n'), sha('a\n'))).toEqual({ authorship: 'other', others: ['s2'] });
    // s1 reescreve o arquivo inteiro: o que havia (de s2) foi sobrescrito, e o conteúdo agora é todo de s1
    await t.put('a.txt', 'novo\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.write('a.txt', 'novo\n')]);
    expect((await t.ledger.proof('p', 'a.txt', 's1', sha('novo\n'), sha('a\n'))).authorship).toBe('own');
    expect((await t.ledger.proof('p', 'a.txt', 's2', sha('novo\n'), sha('a\n'))).authorship).toBe('other');
  });

  it('Edit que não dá para desfazer (trecho repetido): sem prova', async () => {
    const t = await setup();
    await t.put('a.txt', 'x x\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'w', 'x')]);
    expect((await t.ledger.proof('p', 'a.txt', 's1', sha('x x\n'), sha('w x\n'))).authorship).toBe('unknown');
  });

  it('Codex: só `add` (arquivo novo) prova; `update` não prova (o file_change não traz o conteúdo)', async () => {
    const t = await setup();
    await t.put('novo.txt', 'novo\n');
    await t.ledger.record('p', t.root, 's1', t.root, [{ file: 'novo.txt', tool: 'codex', change: 'add' }]);
    expect((await t.ledger.proof('p', 'novo.txt', 's1', sha('novo\n'), null)).authorship).toBe('own');
    // `add` de um arquivo que está no HEAD não prova (alguém o criou antes)
    expect((await t.ledger.proof('p', 'novo.txt', 's1', sha('novo\n'), sha('velho\n'))).authorship).toBe('unknown');
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's1', t.root, [{ file: 'a.txt', tool: 'codex', change: 'update' }]);
    expect((await t.ledger.proof('p', 'a.txt', 's1', sha('a\nb\n'), sha('a\n'))).authorship).toBe('unknown');
  });

  it('o que não é da pasta principal não entra: fora do projeto, .myco, worktree de funcionário, caminho com ..', async () => {
    const t = await setup();
    await t.put('.myco/x.md', 'x');
    await t.put('.claude/worktrees/w/a.txt', 'x');
    await fs.writeFile(path.join(t.base, 'fora.txt'), 'x');
    await t.ledger.record('p', t.root, 's1', t.root, [
      t.write('.myco/x.md', 'x'),
      t.write('.claude/worktrees/w/a.txt', 'x'),
      { file: path.join(t.base, 'fora.txt'), tool: 'Write', input: {} },
      { file: '../fora.txt', tool: 'Write', input: {} },
    ]);
    for (const rel of ['.myco/x.md', '.claude/worktrees/w/a.txt', '../fora.txt']) expect(t.ledger.touchedBy('p', rel, 'outra', 0)).toEqual([]);
    expect((await t.ledger.proof('p', '.myco/x.md', 's1', sha('x'), null)).authorship).toBe('unknown');
  });

  it('touchedBy: outras conversas que editaram o arquivo na janela; forget recomeça a história', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's2', t.root, [t.edit('a.txt', 'a\n', 'a\nb\n')]);
    expect(t.ledger.touchedBy('p', 'a.txt', 's1', t.clock.now - 1000)).toEqual(['s2']);
    expect(t.ledger.touchedBy('p', 'a.txt', 's2', 0)).toEqual([]);
    t.clock.now += 3_600_000;
    expect(t.ledger.touchedBy('p', 'a.txt', 's1', t.clock.now - 1000)).toEqual([]);
    t.ledger.forget('p', ['a.txt']);
    expect(t.ledger.touchedBy('p', 'a.txt', 's1', 0)).toEqual([]);
  });
});

describe('EditLedger: persistência assinada', () => {
  it('sobrevive ao reinício', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'a\n', 'a\nb\n')]);
    await t.ledger.flush();
    const again = new EditLedger(t.home, () => t.clock.now, () => {});
    expect((await again.proof('p', 'a.txt', 's1', sha('a\nb\n'), sha('a\n'))).authorship).toBe('own');
  });

  it('arquivo adulterado (a assinatura não confere): ignorado por inteiro, guardado como .bad, tudo "sem prova"', async () => {
    const t = await setup();
    await t.put('a.txt', 'a\nb\n');
    await t.ledger.record('p', t.root, 's1', t.root, [t.edit('a.txt', 'a\n', 'a\nb\n')]);
    await t.ledger.flush();
    const file = path.join(t.home, 'discard', 'ledger.json');
    const doc = JSON.parse(await fs.readFile(file, 'utf8'));
    // um agente forjando "esta conversa é dona de outro hash"
    doc.data.projects.p['a.txt'][0].post = sha('conteúdo forjado');
    await fs.writeFile(file, JSON.stringify(doc));
    const again = new EditLedger(t.home, () => t.clock.now, () => {});
    expect((await again.proof('p', 'a.txt', 's1', sha('conteúdo forjado'), sha('a\n'))).authorship).toBe('unknown');
    expect((await again.proof('p', 'a.txt', 's1', sha('a\nb\n'), sha('a\n'))).authorship).toBe('unknown');
    expect(await fs.stat(`${file}.bad`).then(() => true, () => false)).toBe(true);
  });

  it('arquivo sem assinatura (escrito à mão, sem o campo mac): ignorado', async () => {
    const t = await setup();
    await fs.mkdir(path.join(t.home, 'discard'), { recursive: true });
    const forged = { data: { version: 1, projects: { p: { 'a.txt': [{ s: 's1', k: 'write', post: sha('x'), at: t.clock.now }] } } } };
    await fs.writeFile(path.join(t.home, 'discard', 'ledger.json'), JSON.stringify(forged));
    expect((await t.ledger.proof('p', 'a.txt', 's1', sha('x'), null)).authorship).toBe('unknown');
  });
});
