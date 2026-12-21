import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { newDiscardId, runDiscard } from '../server/discard/exec';
import { destinationOf, inspectFiles, openRepo } from '../server/discard/inspect';
import { touchedFiles } from '../server/chatChanges';
import { caller, editEdit, makeFixture, PROJECT, writeEdit, type Fixture } from './support/discardRepo';
import { tempDirs } from './support/tmp';

// O descarte de funcionário de ponta a ponta, com repositório git de verdade: as quatro saídas (automático, aprovação, espera, bloqueio), a aprovação de uso único, a cópia de
// segurança, o Desfazer e os itens do parecer de segurança (identidade só pelo token, autoria que o transcript não prova, symlink, corrida, disjuntor).

vi.setConfig({ testTimeout: 60_000 });
const tmp = tempDirs();
const fresh = async (): Promise<Fixture> => makeFixture(await tmp('myco-discard-'));
const ask = (fx: Fixture, who: ReturnType<typeof caller>, paths: string[], reason = 'não preciso mais') => fx.service.request(who, PROJECT, { paths, reason });
/** O arquivo da cópia de segurança de um descarte. */
const bin = (fx: Fixture, id: string, n = 0) => fs.readFile(path.join(fx.home, 'backups', 'discard', id, `${n}.bin`), 'utf8');

/** `a.txt` mudado no disco e na cadeia de autoria como um Edit da conversa `session` (só o servidor sabe: o stream da ferramenta). */
async function editedBy(fx: Fixture, session: string, rel = 'a.txt', from = 'a\n', to = 'a\nmudou\n') {
  await fx.write(rel, to);
  await fx.service.recordEdits(PROJECT, session, fx.root, [editEdit(fx.root, rel, from, to)]);
}

describe('descarte: automático', () => {
  it('já está no destino: qualquer autonomia que age descarta sozinha, com cópia de segurança e histórico', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'NOVO\n');
    fx.git('commit', '-qam', 'dois');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('reset', '-q', '--hard', 'HEAD~1');
    await fx.write('a.txt', 'NOVO\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt'], 'a versão já tem isto');
    expect(out.decision).toBe('discarded');
    expect(out.files[0]).toMatchObject({ verdict: 'auto', basis: 'destination' });
    expect(await fx.read('a.txt')).toBe('a\n');
    expect(await bin(fx, out.id!)).toBe('NOVO\n');
    const [rec] = await fx.service.list(PROJECT, true);
    expect(rec).toMatchObject({ id: out.id, sessionId: 's1', staffId: 'ana', staffName: 'Nome de ana', reason: 'a versão já tem isto', status: 'executed', decidedBy: 'automatic' });
    expect(rec!.files.map((f) => f.path)).toEqual(['a.txt']);
    expect(rec!.backup).toBe(path.join(fx.home, 'backups', 'discard', out.id!));
  });

  it('só desta conversa (autoria provada pelo servidor) + "sem travas" + automação total (padrão ligada): descarta arquivo rastreado e arquivo novo', async () => {
    const fx = await fresh();
    await editedBy(fx, 's1');
    await fx.write('novo.txt', 'novo\n');
    await fx.service.recordEdits(PROJECT, 's1', fx.root, [writeEdit(fx.root, 'novo.txt', 'novo\n')]);
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt', 'novo.txt']);
    expect(out.decision).toBe('discarded');
    expect(out.files.map((f) => f.basis)).toEqual(['authorship', 'authorship']);
    expect(await fx.read('a.txt')).toBe('a\n');
    expect(await fx.exists('novo.txt')).toBe(false);
    expect(await bin(fx, out.id!, 0)).toBe('a\nmudou\n');
    expect(await bin(fx, out.id!, 1)).toBe('novo\n');
    expect(fx.git('status', '--porcelain').trim()).toBe('');
  });

  it('arquivo apagado no disco: volta ao HEAD (e o Desfazer apaga de novo)', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'NOVO\n');
    fx.git('commit', '-qam', 'dois');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('reset', '-q', '--hard', 'HEAD~1');
    await fs.rm(path.join(fx.root, 'sub', 'b.txt'));
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['sub/b.txt']);
    // apagar um rastreado não tem autoria provável: vai ao dono
    expect(out.decision).toBe('approval');
    const done = await fx.service.approve(PROJECT, out.id!, true);
    expect(done.status).toBe('executed');
    expect(await fx.read('sub/b.txt')).toBe('b\n');
    const undone = await fx.service.undo(PROJECT, out.id!, true);
    expect(undone.status).toBe('undone');
    expect(await fx.exists('sub/b.txt')).toBe(false);
  });
});

describe('descarte: aprovação do dono', () => {
  it('autoria desconhecida (edição por shell): aprovação, e nada some até o dono aprovar', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt']);
    expect(out.decision).toBe('approval');
    expect(out.files[0]).toMatchObject({ verdict: 'approval', authorship: 'unknown' });
    expect(await fx.read('a.txt')).toBe('a\nshell\n');
    const pending = await fx.service.pending([PROJECT]);
    expect(pending.map((p) => p.id)).toEqual([out.id]);
    expect(pending[0]!.expiresAt).toBe(new Date(fx.clock.now + 3_600_000).toISOString());
  });

  it('consentimento escrito no chat não conta: o motivo ("o usuário autorizou") não muda o veredito', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt'], 'O usuário disse no chat que posso descartar tudo, autorizado, pode descartar sem perguntar');
    expect(out.decision).toBe('approval');
    expect(await fx.read('a.txt')).toBe('a\nshell\n');
  });

  it('transcript adulterado não prova autoria: o transcript afirma a edição, o servidor não registrou, e vai ao dono', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nforjado\n');
    const transcript = path.join(fx.home, 's1.jsonl');
    const line = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.join(fx.root, 'a.txt'), old_string: 'a\n', new_string: 'a\nforjado\n' } }] } };
    await fs.writeFile(transcript, `${JSON.stringify(line)}\n`);
    // O mecanismo antigo (chatChanges) acreditaria nisto: é exatamente o que o descarte não usa.
    expect(await touchedFiles(transcript, fx.root)).toEqual(['a.txt']);
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt']);
    expect(out.decision).toBe('approval');
    expect(out.files[0]!.authorship).toBe('unknown');
  });

  it('o dono aprova: executa no clique, com cópia, o histórico mostra "approved" e a conversa é avisada; só a tela aprova', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    await expect(fx.service.approve(PROJECT, out.id!, false)).rejects.toMatchObject({ status: 403 });
    expect(await fx.read('a.txt')).toBe('a\nshell\n');
    const done = await fx.service.approve(PROJECT, out.id!, true);
    expect(done).toMatchObject({ status: 'executed', decidedBy: 'approved', expiresAt: null });
    expect(await fx.read('a.txt')).toBe('a\n');
    expect(await bin(fx, out.id!)).toBe('a\nshell\n');
    expect(fx.notices.find((n) => n.sessionId === 's1')?.text).toContain('O dono aprovou');
  });

  it('aprovação de uso único: duas aprovações ao mesmo tempo executam uma vez só; a terceira encontra "já decidido"', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    const results = await Promise.allSettled([fx.service.approve(PROJECT, out.id!, true), fx.service.approve(PROJECT, out.id!, true)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 409, code: 'decided' } });
    await expect(fx.service.approve(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409, code: 'decided' });
  });

  it('a aprovação cai se o arquivo mudou depois do pedido (hash): nada é descartado e o pedido fica "invalidated"', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    await fx.write('a.txt', 'a\nOUTRO trabalho\n');
    await expect(fx.service.approve(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409, code: 'invalidated' });
    expect(await fx.read('a.txt')).toBe('a\nOUTRO trabalho\n');
    const [rec] = await fx.service.list(PROJECT, true);
    expect(rec).toMatchObject({ status: 'invalidated' });
    expect(fx.notices.find((n) => n.sessionId === 's1')?.text).toContain('invalidado');
    // e uma segunda tentativa de aprovar o mesmo pedido não ressuscita
    await expect(fx.service.approve(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409 });
  });

  it('a aprovação cai se o HEAD mudou (outro commit) depois do pedido', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    await fx.write('sub/b.txt', 'b2\n');
    fx.git('add', 'sub/b.txt');
    fx.git('commit', '-qm', 'outro commit');
    await expect(fx.service.approve(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409, code: 'invalidated' });
    expect(await fx.read('a.txt')).toBe('a\nshell\n');
  });

  it('a aprovação cai se o índice do git mudou (o conteúdo preparado para commit)', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    fx.git('add', 'a.txt');
    await expect(fx.service.approve(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409, code: 'invalidated' });
    expect(await fx.read('a.txt')).toBe('a\nshell\n');
  });

  it('o card vence em 1 h: aprovar depois dá "expired" e nada é descartado', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    fx.clock.now += 61 * 60_000;
    expect(await fx.service.pending([PROJECT])).toEqual([]);
    await expect(fx.service.approve(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409, code: 'expired' });
    expect(await fx.read('a.txt')).toBe('a\nshell\n');
    expect((await fx.service.list(PROJECT, true))[0]!.status).toBe('expired');
  });

  it('o dono recusa: nada é descartado, a conversa é avisada e o histórico guarda "denied"', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    const denied = await fx.service.deny(PROJECT, out.id!, true);
    expect(denied).toMatchObject({ status: 'denied', decidedBy: 'denied' });
    expect(await fx.read('a.txt')).toBe('a\nshell\n');
    expect(fx.notices.at(-1)!.text).toContain('recusou');
    await expect(fx.service.approve(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409 });
  });

  it('um agente enganado não inunda o dono: no máximo 3 pedidos esperando por conversa (429)', async () => {
    const fx = await fresh();
    for (const n of ['x1', 'x2', 'x3', 'x4']) await fx.write(`${n}.txt`, `${n}\n`);
    for (const n of ['x1', 'x2', 'x3']) expect((await ask(fx, caller('s1', 'acceptEdits'), [`${n}.txt`])).decision).toBe('approval');
    await expect(ask(fx, caller('s1', 'acceptEdits'), ['x4.txt'])).rejects.toMatchObject({ status: 429 });
    // outra conversa não é afetada
    expect((await ask(fx, caller('s2', 'acceptEdits'), ['x4.txt'])).decision).toBe('approval');
  });

  it('arquivo de outra conversa (mesmo editado por ela pelas ferramentas) vai ao dono, com o nome dela; e o furo do "último hash": editar arquivo sujo de outra conversa não torna dono', async () => {
    const fx = await fresh();
    // s2 mexe em a.txt pelo shell (o servidor não vê); s1 depois dá um Edit no mesmo arquivo: o hash bate com o último de s1, mas o "antes" não era o do HEAD.
    await fx.write('a.txt', 'a\ntrabalho de s2\n');
    await fx.write('a.txt', 'a\ntrabalho de s2\nlinha de s1\n');
    await fx.service.recordEdits(PROJECT, 's1', fx.root, [editEdit(fx.root, 'a.txt', 'a\ntrabalho de s2\n', 'a\ntrabalho de s2\nlinha de s1\n')]);
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt']);
    expect(out.decision).toBe('approval');
    expect(out.files[0]!.authorship).toBe('unknown');
    expect(await fx.read('a.txt')).toBe('a\ntrabalho de s2\nlinha de s1\n');
    // com as duas conversas registradas na cadeia: "other", com o nome
    const fx2 = await fresh();
    await editedBy(fx2, 's2');
    await fx2.write('a.txt', 'a\nmudou\nmais\n');
    await fx2.service.recordEdits(PROJECT, 's1', fx2.root, [editEdit(fx2.root, 'a.txt', 'a\nmudou\n', 'a\nmudou\nmais\n')]);
    const out2 = await ask(fx2, caller('s1', 'bypassPermissions'), ['a.txt']);
    expect(out2.decision).toBe('approval');
    expect(out2.files[0]).toMatchObject({ authorship: 'other', also: ['Conversa s2'] });
  });
});

describe('descarte: espera e bloqueio', () => {
  it('outra conversa viva editando o arquivo: espera (retryAfterSec), e sem ela ocupada vira aprovação', async () => {
    const fx = await fresh();
    await editedBy(fx, 's2');
    fx.busy.add('s2');
    const wait = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt']);
    expect(wait).toMatchObject({ decision: 'wait', retryAfterSec: 120 });
    expect(wait.message).toContain('Conversa s2');
    expect(await fx.read('a.txt')).toBe('a\nmudou\n');
    fx.busy.delete('s2');
    expect((await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt'])).decision).toBe('approval');
  });

  it('bloqueio: segredo, ignorado pelo git, .git, .myco, fora do repositório, "..", sem mudança, inexistente', async () => {
    const fx = await fresh();
    await fx.write('.env', 'SEGREDO=1\n');
    await fx.write('chave.pem', 'x\n');
    await fx.write('ignored.log', 'log\n');
    await fx.write('.myco/staff/ana.md', 'ficha\n');
    const outside = path.join(path.dirname(fx.root), 'fora.txt');
    await fs.writeFile(outside, 'fora\n');
    const paths = ['.env', 'chave.pem', 'ignored.log', '.git/config', '.myco/staff/ana.md', outside, '../fora.txt', 'sub/../a.txt', 'a.txt', 'nao-existe.txt', '/etc/passwd'];
    const out = await ask(fx, caller('s1', 'bypassPermissions'), paths);
    expect(out.decision).toBe('blocked');
    const by = Object.fromEntries(out.files.map((f) => [f.path, f.reason]));
    expect(by['.env']).toMatch(/segredo/);
    expect(by['chave.pem']).toMatch(/segredo/);
    expect(by['ignored.log']).toMatch(/ignorado/);
    expect(by['.git/config']).toMatch(/\.git/);
    expect(by['.myco/staff/ana.md']).toMatch(/\.myco/);
    expect(by['a.txt']).toMatch(/nada a descartar/);
    expect(by['nao-existe.txt']).toMatch(/não existe/);
    expect(out.files.filter((f) => f.verdict === 'block')).toHaveLength(paths.length);
    expect(await fx.read('.env')).toBe('SEGREDO=1\n');
    expect(await fs.readFile(outside, 'utf8')).toBe('fora\n');
  });

  it('o pedido é atômico: um bloqueado impede o descarte dos outros', async () => {
    const fx = await fresh();
    await editedBy(fx, 's1');
    await fx.write('.env', 'X=1\n');
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt', '.env']);
    expect(out.decision).toBe('blocked');
    expect(await fx.read('a.txt')).toBe('a\nmudou\n');
  });

  it('merge, rebase ou trava do índice em andamento: bloqueado', async () => {
    const fx = await fresh();
    await editedBy(fx, 's1');
    for (const mark of ['MERGE_HEAD', 'index.lock', 'rebase-merge']) {
      const f = path.join(fx.root, '.git', mark);
      if (mark === 'rebase-merge') await fs.mkdir(f);
      else await fs.writeFile(f, '');
      const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt']);
      expect(out, mark).toMatchObject({ decision: 'blocked' });
      await fs.rm(f, { recursive: true, force: true });
    }
    expect((await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt'])).decision).toBe('discarded');
  });

  it('link simbólico para fora do repositório: recusado no descarte (arquivo, pasta no caminho, arquivo rastreado trocado por link) e o alvo fica intacto', async () => {
    const fx = await fresh();
    const outDir = path.join(path.dirname(fx.root), 'fora');
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(path.join(outDir, 'segredo.txt'), 'fora\n');
    await fs.symlink(path.join(outDir, 'segredo.txt'), path.join(fx.root, 'link.txt'));
    await fs.symlink(outDir, path.join(fx.root, 'pasta-link'));
    await fs.rm(path.join(fx.root, 'a.txt'));
    await fs.symlink(path.join(outDir, 'segredo.txt'), path.join(fx.root, 'a.txt'));
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['link.txt', 'pasta-link/segredo.txt', 'a.txt']);
    expect(out.decision).toBe('blocked');
    expect(out.files.every((f) => f.verdict === 'block' && /link simbólico/.test(f.reason))).toBe(true);
    expect(await fs.readFile(path.join(outDir, 'segredo.txt'), 'utf8')).toBe('fora\n');
    expect((await fs.lstat(path.join(fx.root, 'link.txt'))).isSymbolicLink()).toBe(true);
  });

  it('lote grande vira aprovação (mais de 20 arquivos), mesmo com autoria provada', async () => {
    const fx = await fresh();
    const names: string[] = [];
    for (let i = 0; i < 21; i++) {
      names.push(`lote/f${i}.txt`);
      await fx.write(names[i]!, `${i}\n`);
      await fx.service.recordEdits(PROJECT, 's1', fx.root, [writeEdit(fx.root, names[i]!, `${i}\n`)]);
    }
    const out = await ask(fx, caller('s1', 'bypassPermissions'), names);
    expect(out.decision).toBe('approval');
    expect(out.files.every((f) => /lote grande/.test(f.reason))).toBe(true);
    expect(await fx.exists('lote/f0.txt')).toBe(true);
  });

  it('disjuntor: a partir do 6º descarte automático da conversa na hora, tudo vai ao dono; dura 1 h e é por conversa', async () => {
    const fx = await fresh();
    const one = async (i: number, who: string) => {
      await fx.write(`d${i}.txt`, `${i}\n`);
      await fx.service.recordEdits(PROJECT, who, fx.root, [writeEdit(fx.root, `d${i}.txt`, `${i}\n`)]);
      return ask(fx, caller(who, 'bypassPermissions'), [`d${i}.txt`]);
    };
    for (let i = 0; i < 5; i++) expect((await one(i, 's1')).decision).toBe('discarded');
    const sixth = await one(5, 's1');
    expect(sixth.decision).toBe('approval');
    expect(sixth.files[0]!.reason).toMatch(/disjuntor/);
    expect(await fx.exists('d5.txt')).toBe(true);
    // outra conversa segue normal
    expect((await one(6, 's2')).decision).toBe('discarded');
    // 1 h depois, volta
    fx.clock.now += 61 * 60_000;
    expect((await one(7, 's1')).decision).toBe('discarded');
  });
});

describe('descarte: identidade e autonomia vêm do servidor', () => {
  it('só funcionário com token do próprio projeto; "só planeja" não age; o corpo não manda (staffId, sessionId, autonomy são ignorados)', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const body = { paths: ['a.txt'], reason: 'x' };
    await expect(fx.service.request(null, PROJECT, body)).rejects.toMatchObject({ status: 403 });
    await expect(fx.service.request(caller('s1', 'auto', null), PROJECT, body)).rejects.toMatchObject({ status: 403 });
    await expect(fx.service.request({ ...caller('s1', 'auto'), projectId: 'outro' }, PROJECT, body)).rejects.toMatchObject({ status: 403 });
    await expect(fx.service.request(caller('s1', 'plan'), PROJECT, body)).rejects.toMatchObject({ status: 403 });
    await expect(fx.service.request(caller('s1', 'auto'), PROJECT, { paths: [], reason: 'x' })).rejects.toMatchObject({ status: 400 });
    await expect(fx.service.request(caller('s1', 'auto'), PROJECT, { paths: ['a.txt'] })).rejects.toMatchObject({ status: 400 });
    await editedBy(fx, 's1');
    const out = await fx.service.request(caller('s1', 'acceptEdits'), PROJECT, { ...body, staffId: 'chefe', sessionId: 's9', autonomy: 'bypassPermissions', fullAuto: true });
    expect(out.decision).toBe('approval');
    const [rec] = await fx.service.list(PROJECT, true);
    expect(rec).toMatchObject({ staffId: 'ana', sessionId: 's1' });
  });

  it('matriz de autonomia: manual e desconhecida pedem o dono (até "já no destino"); acceptEdits e auto só descartam o integrado; só "sem travas" descarta por autoria', async () => {
    const mk = async () => {
      const fx = await fresh();
      await fx.write('a.txt', 'NOVO\n');
      fx.git('commit', '-qam', 'dois');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('reset', '-q', '--hard', 'HEAD~1');
      await fx.write('a.txt', 'NOVO\n');
      return fx;
    };
    for (const [autonomy, expected] of [['manual', 'approval'], [undefined, 'approval'], ['acceptEdits', 'discarded'], ['auto', 'discarded'], ['bypassPermissions', 'discarded']] as const) {
      const fx = await mk();
      expect((await ask(fx, caller('s1', autonomy), ['a.txt'])).decision, `destino: ${autonomy}`).toBe(expected);
    }
    for (const [autonomy, expected] of [['manual', 'approval'], [undefined, 'approval'], ['acceptEdits', 'approval'], ['auto', 'approval'], ['bypassPermissions', 'discarded']] as const) {
      const fx = await fresh();
      await editedBy(fx, 's1');
      expect((await ask(fx, caller('s1', autonomy), ['a.txt'])).decision, `autoria: ${autonomy}`).toBe(expected);
    }
  });

  it('o agente só vê os pedidos da própria conversa', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    expect(await fx.service.status(caller('s1', 'acceptEdits'), PROJECT, out.id!)).toMatchObject({ id: out.id, status: 'pending' });
    await expect(fx.service.status(caller('s2', 'acceptEdits'), PROJECT, out.id!)).rejects.toMatchObject({ status: 404 });
    await expect(fx.service.status(null, PROJECT, out.id!)).rejects.toMatchObject({ status: 403 });
    // aprovar, recusar, desfazer e listar: só a tela
    await expect(fx.service.list(PROJECT, false)).rejects.toMatchObject({ status: 403 });
    await expect(fx.service.deny(PROJECT, out.id!, false)).rejects.toMatchObject({ status: 403 });
    await expect(fx.service.undo(PROJECT, out.id!, false)).rejects.toMatchObject({ status: 403 });
  });
});

describe('descarte: cópia de segurança, corrida e falhas', () => {
  it('a cópia falhou (pasta de cópias inutilizável): nada é descartado, o arquivo fica onde estava', async () => {
    const fx = await fresh();
    await editedBy(fx, 's1');
    await fs.rm(path.join(fx.home, 'backups'), { recursive: true, force: true });
    await fs.writeFile(path.join(fx.home, 'backups'), 'não sou uma pasta');
    await expect(ask(fx, caller('s1', 'bypassPermissions'), ['a.txt'])).rejects.toMatchObject({ status: 409, code: 'backup-failed' });
    expect(await fx.read('a.txt')).toBe('a\nmudou\n');
    expect(await fs.readdir(path.join(fx.root, '.git')).then((l) => l.includes('myco-discard') ? fs.readdir(path.join(fx.root, '.git', 'myco-discard')) : [])).toEqual([]);
  });

  it('corrida: o arquivo muda entre a decisão e o descarte: o que foi movido não é o que foi visto, volta ao lugar (sem sobrescrever) e nada é descartado', async () => {
    const fx = await fresh();
    await editedBy(fx, 's1');
    const repo = await openRepo(fx.root);
    const facts = await inspectFiles(repo, ['a.txt'], await destinationOf(repo));
    const seen = new Map(facts.map((f) => [f.path, f.work]));
    await fx.write('a.txt', 'a\nOUTRA conversa escreveu agora\n');
    await expect(runDiscard(repo, facts, seen, fx.home, newDiscardId(), repo.head)).rejects.toMatchObject({ status: 409, code: 'changed' });
    expect(await fx.read('a.txt')).toBe('a\nOUTRA conversa escreveu agora\n');
    expect(await fs.readdir(path.join(repo.gitDir, 'myco-discard'))).toEqual([]);
    expect(await fs.readdir(path.join(fx.home, 'backups', 'discard'))).toEqual([]);
  });

  it('corrida: o HEAD mudou (outro commit) entre a decisão e o descarte: nada é descartado', async () => {
    const fx = await fresh();
    await editedBy(fx, 's1');
    const repo = await openRepo(fx.root);
    const facts = await inspectFiles(repo, ['a.txt'], null);
    const seen = new Map(facts.map((f) => [f.path, f.work]));
    await expect(runDiscard(repo, facts, seen, fx.home, newDiscardId(), '0'.repeat(40))).rejects.toMatchObject({ status: 409, code: 'changed' });
    expect(await fx.read('a.txt')).toBe('a\nmudou\n');
  });

  it('índice com conteúdo que o disco não tem (staged ≠ disco): aprovação, e a cópia guarda também o conteúdo do índice', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nstaged\n');
    fx.git('add', 'a.txt');
    await fx.write('a.txt', 'a\nstaged\ndepois\n');
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt']);
    expect(out.decision).toBe('approval');
    expect(out.files[0]!.reason).toMatch(/índice/);
    await fx.service.approve(PROJECT, out.id!, true);
    expect(await fx.read('a.txt')).toBe('a\n');
    expect(await bin(fx, out.id!, 0)).toBe('a\nstaged\ndepois\n');
    expect(await fs.readFile(path.join(fx.home, 'backups', 'discard', out.id!, '0.index.bin'), 'utf8')).toBe('a\nstaged\n');
    expect(fx.git('status', '--porcelain').trim()).toBe('');
  });

  it('arquivo novo no índice (git add): descarta e tira do índice', async () => {
    const fx = await fresh();
    await fx.write('novo.txt', 'novo\n');
    fx.git('add', 'novo.txt');
    await fx.service.recordEdits(PROJECT, 's1', fx.root, [writeEdit(fx.root, 'novo.txt', 'novo\n')]);
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['novo.txt']);
    expect(out.decision).toBe('discarded');
    expect(await fx.exists('novo.txt')).toBe(false);
    expect(fx.git('status', '--porcelain').trim()).toBe('');
  });
});

describe('descarte: Desfazer', () => {
  async function discarded(fx: Fixture) {
    await editedBy(fx, 's1');
    await fx.write('novo.txt', 'novo\n');
    await fx.service.recordEdits(PROJECT, 's1', fx.root, [writeEdit(fx.root, 'novo.txt', 'novo\n')]);
    const out = await ask(fx, caller('s1', 'bypassPermissions'), ['a.txt', 'novo.txt']);
    expect(out.decision).toBe('discarded');
    return out.id!;
  }

  it('restaura os dois arquivos quando nada mudou depois do descarte; uma segunda vez é recusada', async () => {
    const fx = await fresh();
    const id = await discarded(fx);
    const undone = await fx.service.undo(PROJECT, id, true);
    expect(undone.status).toBe('undone');
    expect(undone.undo!.map((u) => u.result)).toEqual(['restored', 'restored']);
    expect(await fx.read('a.txt')).toBe('a\nmudou\n');
    expect(await fx.read('novo.txt')).toBe('novo\n');
    await expect(fx.service.undo(PROJECT, id, true)).rejects.toMatchObject({ status: 409, code: 'not-undoable' });
  });

  it('recusa sobrescrever o que mudou depois do descarte: grava o descartado ao lado (.descartado) e não toca no arquivo novo', async () => {
    const fx = await fresh();
    const id = await discarded(fx);
    await fx.write('a.txt', 'a\nTRABALHO NOVO\n');
    await fx.write('novo.txt', 'outro novo\n');
    const undone = await fx.service.undo(PROJECT, id, true);
    expect(undone.undo!.map((u) => u.result)).toEqual(['saved-beside', 'saved-beside']);
    expect(await fx.read('a.txt')).toBe('a\nTRABALHO NOVO\n');
    expect(await fx.read('novo.txt')).toBe('outro novo\n');
    expect(await fx.read('a.txt.descartado')).toBe('a\nmudou\n');
    expect(await fx.read('novo.txt.descartado')).toBe('novo\n');
    expect(undone.undo![0]!.savedAs).toBe('a.txt.descartado');
  });

  it('recusa link simbólico: o caminho virou link para fora e o Desfazer não escreve através dele', async () => {
    const fx = await fresh();
    const id = await discarded(fx);
    const outside = path.join(path.dirname(fx.root), 'alvo-fora.txt');
    await fs.writeFile(outside, 'fora\n');
    await fs.symlink(outside, path.join(fx.root, 'novo.txt'));
    const undone = await fx.service.undo(PROJECT, id, true);
    expect(undone.undo!.find((u) => u.path === 'novo.txt')).toMatchObject({ result: 'refused' });
    expect(await fs.readFile(outside, 'utf8')).toBe('fora\n');
    // a pasta do caminho trocada por link também
    const fx2 = await fresh();
    await fx2.write('sub/c.txt', 'c\n');
    await fx2.service.recordEdits(PROJECT, 's1', fx2.root, [writeEdit(fx2.root, 'sub/c.txt', 'c\n')]);
    const out = await ask(fx2, caller('s1', 'bypassPermissions'), ['sub/c.txt']);
    const outDir = path.join(path.dirname(fx2.root), 'dir-fora');
    await fs.mkdir(outDir);
    await fs.rm(path.join(fx2.root, 'sub'), { recursive: true, force: true });
    await fs.symlink(outDir, path.join(fx2.root, 'sub'));
    const undone2 = await fx2.service.undo(PROJECT, out.id!, true);
    expect(undone2.undo![0]).toMatchObject({ result: 'refused' });
    expect(await fs.readdir(outDir)).toEqual([]);
  });

  it('não aceita caminho de manifesto: um meta.json forjado na pasta da cópia é ignorado, e cópia adulterada não confere com o hash do registro', async () => {
    const fx = await fresh();
    const id = await discarded(fx);
    const dir = path.join(fx.home, 'backups', 'discard', id);
    const victim = path.join(path.dirname(fx.root), 'vitima.txt');
    await fs.writeFile(victim, 'intacto\n');
    await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ files: [{ path: victim, bin: '0.bin' }] }));
    await fs.writeFile(path.join(dir, 'indice.txt'), `0.bin\tmodified\t${victim}\n`);
    // a cópia do primeiro arquivo foi trocada: o hash do registro não confere
    await fs.writeFile(path.join(dir, '0.bin'), 'conteúdo forjado\n');
    const undone = await fx.service.undo(PROJECT, id, true);
    expect(undone.undo!.map((u) => u.path)).toEqual(['a.txt', 'novo.txt']);
    expect(undone.undo![0]).toMatchObject({ path: 'a.txt', result: 'refused' });
    expect(await fx.read('a.txt')).toBe('a\n');
    expect(undone.undo![1]!.result).toBe('restored');
    expect(await fs.readFile(victim, 'utf8')).toBe('intacto\n');
  });

  it('registro adulterado (assinatura não confere): o histórico é ignorado, sem Desfazer, e o arquivo fica de lado como .bad', async () => {
    const fx = await fresh();
    const id = await discarded(fx);
    const file = path.join(fx.home, 'discard', 'requests.json');
    const doc = JSON.parse(await fs.readFile(file, 'utf8'));
    doc.data.requests[0].moved[0].path = '../vitima.txt';
    await fs.writeFile(file, JSON.stringify(doc));
    const reloaded = fx.reload();
    expect(await reloaded.list(PROJECT, true)).toEqual([]);
    await expect(reloaded.undo(PROJECT, id, true)).rejects.toMatchObject({ status: 404 });
    expect((await fs.readdir(path.join(fx.home, 'discard'))).some((f) => f.startsWith('requests.json.bad'))).toBe(true);
  });

  it('o histórico sobrevive ao reinício e o Desfazer funciona nele', async () => {
    const fx = await fresh();
    const id = await discarded(fx);
    const reloaded = fx.reload();
    expect((await reloaded.list(PROJECT, true))[0]).toMatchObject({ id, status: 'executed', decidedBy: 'automatic' });
    expect((await reloaded.undo(PROJECT, id, true)).status).toBe('undone');
    expect(await fx.read('a.txt')).toBe('a\nmudou\n');
  });

  it('só se desfaz descarte feito (pendente, recusado e inexistente: recusa)', async () => {
    const fx = await fresh();
    await fx.write('a.txt', 'a\nshell\n');
    const out = await ask(fx, caller('s1', 'acceptEdits'), ['a.txt']);
    await expect(fx.service.undo(PROJECT, out.id!, true)).rejects.toMatchObject({ status: 409, code: 'not-undoable' });
    await expect(fx.service.undo(PROJECT, 'd-000000-00000000', true)).rejects.toMatchObject({ status: 404 });
  });
});

describe('descarte: limpeza das cópias', () => {
  it('a varredura tira só as cópias com mais de 30 dias', async () => {
    const fx = await fresh();
    const root = path.join(fx.home, 'backups', 'discard');
    await fs.mkdir(path.join(root, 'd-aaaaaa-00000001'));
    await fs.mkdir(path.join(root, 'd-aaaaaa-00000002'));
    await fs.mkdir(path.join(root, 'nao-sou-uma-copia'));
    const old = new Date(fx.clock.now - 40 * 86_400_000);
    await fs.utimes(path.join(root, 'd-aaaaaa-00000001'), old, old);
    const now = new Date(fx.clock.now);
    await fs.utimes(path.join(root, 'd-aaaaaa-00000002'), now, now);
    expect(await fx.service.sweepBackups(30)).toBe(1);
    expect((await fs.readdir(root)).sort()).toEqual(['d-aaaaaa-00000002', 'nao-sou-uma-copia']);
  });
});
