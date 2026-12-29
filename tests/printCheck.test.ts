import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Engine, StaffProfile, Task } from '../shared/model';
import { checkDeliveryPrints, checkPrints, citedPrints, claimedTime, printBlock, stamp, touchesScreen } from '../server/printCheck';
import { readTasks, TaskService } from '../server/tasks';
import { removeTemp } from './support/tmp';

// Print citado na entrega, conferido no disco (t-7e8c79): caminho do texto, hora do arquivo; print velho só por edição da PRÓPRIA tarefa; prova no lugar certo (a cópia do código da tarefa).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-prints-'));
});
afterAll(() => removeTemp(root));
afterEach(() => vi.useRealTimers());

const T0 = new Date(2026, 10, 24, 14, 0, 0).getTime();
const at = (seconds: number) => T0 + seconds * 1000;
/** Cria o arquivo (e as pastas) com a hora `ms` de modificação. */
async function touch(file: string, ms: number): Promise<string> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'x');
  await fs.utimes(file, new Date(ms), new Date(ms));
  return file;
}

describe('o que o texto da entrega cita', () => {
  it('caminho entre crases (com espaço), solto, relativo, uma vez só; endereço web e ponto final de frase ficam certos', () => {
    const text = [
      'Prints: `C:\\Users\\Ana\\My Docs\\a.png` 15:22 e C:\\www\\shots\\b.png (15:30).',
      'Veja também shots/c.jpg. E https://exemplo.com/d.png não é arquivo. De novo `C:\\Users\\Ana\\My Docs\\a.png`.',
    ].join('\n');
    expect(citedPrints(text, at(0)).map((c) => c.path)).toEqual(['C:\\Users\\Ana\\My Docs\\a.png', 'C:\\www\\shots\\b.png', 'shots/c.jpg']);
    expect(citedPrints('sem imagem, só `src/a.ts` e foto.pngx')).toEqual([]);
  });

  it('a hora da mesma linha: com data, dia/mês, ou só hora (o dia é o da entrega; hora que cairia depois dela é do dia anterior)', () => {
    const ref = new Date(2026, 10, 24, 16, 0, 0).getTime();
    expect(claimedTime('2026-11-24 15:22:07', ref)).toBe(new Date(2026, 10, 24, 15, 22, 7).getTime());
    expect(claimedTime('gravado em 24/11 15:22', ref)).toBe(new Date(2026, 10, 24, 15, 22, 0).getTime());
    expect(claimedTime('23/11/2026 às 9h05', ref)).toBe(new Date(2026, 10, 23, 9, 5, 0).getTime());
    expect(claimedTime('às 15:22', ref)).toBe(new Date(2026, 10, 24, 15, 22, 0).getTime());
    expect(claimedTime('às 23:50', ref)).toBe(new Date(2026, 10, 23, 23, 50, 0).getTime());
    expect(claimedTime('sem hora, 3 prints', ref)).toBeNull();
    expect(claimedTime('25:99', ref)).toBeNull();
    expect(citedPrints('`a.png` 15:22', ref)[0]!.claimedMs).toBe(new Date(2026, 10, 24, 15, 22, 0).getTime());
  });

  it('teste, doc e texto não mudam a tela', () => {
    expect(touchesScreen('client/src/styles.css')).toBe(true);
    expect(touchesScreen('server/tasks.ts')).toBe(true);
    expect(touchesScreen('tests/printCheck.test.ts')).toBe(false);
    expect(touchesScreen('client/src/Botao.test.tsx')).toBe(false);
    expect(touchesScreen('docs\\uso\\04-tarefas.md')).toBe(false);
    expect(touchesScreen('README.md')).toBe(false);
  });
});

describe('a checagem no disco: a hora é a do arquivo', () => {
  const base = (dir: string, summary: string, lastEdit: { at: string; file: string } | null) => ({ summary, skip: [], deliveredAt: new Date(at(600)).toISOString(), home: dir, other: null, lastEdit });
  const edit = (seconds: number) => ({ at: new Date(at(seconds)).toISOString(), file: 'client/src/styles.css' });

  it('print anterior à última edição da tarefa: aviso com o arquivo; posterior: só a linha com a hora', async () => {
    const dir = path.join(root, 'velho');
    const old = await touch(path.join(dir, 'shots', 'old.png'), at(60));
    const fresh = await touch(path.join(dir, 'shots', 'new.png'), at(400));
    const check = await checkPrints(base(dir, `Prints: \`${old}\` e \`${fresh}\``, edit(300)));
    expect(check.lines).toEqual([`\`${old}\`: arquivo de ${stamp(at(60))}`, `\`${fresh}\`: arquivo de ${stamp(at(400))}`]);
    expect(check.warnings).toEqual([`print anterior à última edição da tarefa em client/src/styles.css (${stamp(at(300))}): \`${old}\` é de ${stamp(at(60))}`]);
  });

  it('a hora escrita no texto NÃO vale quando o arquivo existe: vale a do arquivo', async () => {
    const dir = path.join(root, 'fato');
    const shot = await touch(path.join(dir, 'a.png'), at(400)); // o arquivo é posterior à edição, embora o texto diga que é antigo
    const check = await checkPrints(base(dir, `\`${shot}\` 2026-11-24 13:00`, edit(300)));
    expect(check.warnings).toEqual([]);
  });

  it('arquivo que não existe: avisa o caminho; a hora do texto só entra aí, dita como não conferida; sem hora no texto, não há o que comparar', async () => {
    const dir = path.join(root, 'sumiu');
    await fs.mkdir(dir, { recursive: true });
    const gone = path.join(dir, 'gone.png');
    const withHour = await checkPrints(base(dir, `\`${gone}\` 2026-11-24 14:01:00`, edit(300)));
    expect(withHour.lines).toEqual([]);
    expect(withHour.warnings).toEqual([
      `\`${gone}\`: o caminho citado não existe na cópia do código da tarefa (\`${dir}\`)`,
      `print anterior à última edição da tarefa em client/src/styles.css (${stamp(at(300))}): \`${gone}\` é de ${stamp(at(60))}; é a hora do texto da entrega, não conferida (o arquivo não existe mais)`,
    ]);
    const noHour = await checkPrints(base(dir, `Print: \`${gone}\``, edit(300)));
    expect(noHour.warnings).toEqual([`\`${gone}\`: o caminho citado não existe na cópia do código da tarefa (\`${dir}\`)`]); // sem hora conhecida, sem aviso de print velho e sem erro
  });

  it('sem edição conhecida da tarefa (ou sem print citado), nada de print velho e nada falha', async () => {
    const dir = path.join(root, 'sem-edicao');
    const shot = await touch(path.join(dir, 'a.png'), at(1));
    expect((await checkPrints(base(dir, `\`${shot}\``, null))).warnings).toEqual([]);
    expect(await checkPrints(base(dir, 'Entrega sem print.', edit(300)))).toEqual({ lines: [], warnings: [] });
    expect(printBlock(await checkPrints(base(dir, 'Entrega sem print.', edit(300))))).toBe('');
  });

  it('imagem que a tarefa mudou (lista de arquivos da entrega) é código, não print', async () => {
    const dir = path.join(root, 'ativo');
    await touch(path.join(dir, 'client', 'public', 'icon.png'), at(1));
    const check = await checkPrints({ ...base(dir, '- `client/public/icon.png`: ícone novo', edit(300)), skip: ['client/public/icon.png'] });
    expect(check).toEqual({ lines: [], warnings: [] });
  });
});

describe('prova no lugar certo: a cópia do código da tarefa (worktree do card, senão a principal)', () => {
  const task = (summary: string, lastEdit?: { at: string; file: string }): Task => ({ id: 't-1', delivery: { at: new Date(at(600)).toISOString(), summary, ...(lastEdit && { lastEdit }) } }) as Task;
  const place = (wt: string) => ({ where: 'worktree' as const, path: wt, branch: 'myco-card/t-1' });

  async function copies(name: string) {
    const main = path.join(root, name);
    const wt = path.join(main, '.claude', 'worktrees', 'myco-card-t-1');
    await fs.mkdir(wt, { recursive: true });
    return { main, wt };
  }

  it('o caminho da principal vira o da worktree: abre o da worktree (regravado às 15:22) e avisa que a principal tem outra hora (14:26)', async () => {
    const { main, wt } = await copies('duas-copias');
    await touch(path.join(main, 'shots', 'a.png'), new Date(2026, 10, 24, 14, 26, 0).getTime());
    const inWt = await touch(path.join(wt, 'shots', 'a.png'), new Date(2026, 10, 24, 15, 22, 0).getTime());
    const cited = path.join(main, 'shots', 'a.png');
    const check = await checkDeliveryPrints(main, task(`Print: \`${cited}\``), place(wt));
    expect(check.lines).toEqual([`\`${inWt}\`: arquivo de ${stamp(new Date(2026, 10, 24, 15, 22, 0).getTime())}`]);
    expect(check.warnings).toEqual([`\`${cited}\` (o checkout principal) existe com outra hora, ${stamp(new Date(2026, 10, 24, 14, 26, 0).getTime())}: abra o da cópia da tarefa (\`${inWt}\`), de ${stamp(new Date(2026, 10, 24, 15, 22, 0).getTime())}`]);
    expect(printBlock(check)).toContain('Prints citados na entrega, no código desta tarefa');
    expect(printBlock(check)).toContain('Avisos do Claudio’s Club sobre os prints:');
  });

  it('só existe na principal: avisa que o caminho não existe na cópia da tarefa e que o da principal não é o código dela', async () => {
    const { main, wt } = await copies('so-principal');
    const cited = await touch(path.join(main, 'shots', 'b.png'), at(10));
    const check = await checkDeliveryPrints(main, task(`\`${cited}\``), place(wt));
    expect(check.lines).toEqual([]);
    expect(check.warnings).toEqual([`\`${path.join(wt, 'shots', 'b.png')}\`: o caminho citado não existe na cópia do código da tarefa; só existe em \`${cited}\` (o checkout principal), de ${stamp(at(10))}, que não é o código desta tarefa`]);
  });

  it('existe na worktree e o texto cita o da worktree, ou um relativo: sem aviso; não existe em lugar nenhum: aviso', async () => {
    const { main, wt } = await copies('so-worktree');
    const inWt = await touch(path.join(wt, 'shots', 'c.png'), at(10));
    const absolute = await checkDeliveryPrints(main, task(`\`${inWt}\``), place(wt));
    expect(absolute).toEqual({ lines: [`\`${inWt}\`: arquivo de ${stamp(at(10))}`], warnings: [] });
    const relative = await checkDeliveryPrints(main, task('Print: shots/c.png'), place(wt));
    expect(relative).toEqual(absolute);
    const missing = await checkDeliveryPrints(main, task('Print: shots/nao-existe.png'), place(wt));
    expect(missing.warnings).toEqual([`\`shots/nao-existe.png\`: o caminho citado não existe na cópia do código da tarefa (\`${wt}\`)`]);
  });

  it('caminho que sobe para fora da cópia não é lido; fora das duas cópias (temp) existe só ali; sem repositório, a cópia é o projeto', async () => {
    const { main, wt } = await copies('fora');
    const out = await checkDeliveryPrints(main, task('Print: ../../../../fora.png'), place(wt));
    expect(out.lines).toEqual([]);
    expect(out.warnings[0]).toContain('o caminho sai da cópia do código da tarefa');
    const tmp = await touch(path.join(root, 'fora-das-copias', 'd.png'), at(5));
    expect((await checkDeliveryPrints(main, task(`\`${tmp}\``), place(wt))).lines).toEqual([`\`${tmp}\`: arquivo de ${stamp(at(5))}`]);
    const inMain = await touch(path.join(main, 'e.png'), at(7));
    expect((await checkDeliveryPrints(main, task(`\`${inMain}\``), null)).lines).toEqual([`\`${inMain}\`: arquivo de ${stamp(at(7))}`]);
  });
});

describe.each(['claude', 'codex'] as const)('na entrega e no pedido de revisão, motor %s', (engine: Engine) => {
  const people = (): Record<string, StaffProfile> => ({
    'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false, servers: [], engine } as unknown as StaffProfile,
    'bia-1': { id: 'bia-1', name: 'Bia', role: 'Front-end', autonomy: 'acceptEdits', worktree: false, servers: [], engine } as unknown as StaffProfile,
    'rui-1': { id: 'rui-1', name: 'Rui', role: 'Revisor', autonomy: 'acceptEdits', worktree: false, engine } as unknown as StaffProfile,
  });

  function flow(name: string) {
    const dir = path.join(root, `${name}-${engine}`);
    const texts = new Map<string, string>();
    const sent: string[] = [];
    const notices: Array<{ sessionId: string; text: string }> = [];
    let n = 0;
    const make = () =>
      new TaskService({
        projectPath: async () => dir,
        projectIds: async () => ['p'],
        readProfile: async (_p, id) => people()[id] ?? null,
        send: async (_p, _s, text) => (sent.push(text), `s-${++n}`),
        sendTo: async (_p, session) => session,
        sendNotice: async (_p, sessionId, _s, text) => (notices.push({ sessionId, text }), sessionId),
        branchFor: async () => null,
        isWorking: () => false,
        isSessionWorking: () => false,
        lastText: (sessionId) => texts.get(sessionId) ?? null,
        notify: async () => {},
        hasAsk: () => false,
        answerAsk: () => false,
        awaitingLimit: async () => false,
        apiUrl: 'http://127.0.0.1:4848',
      });
    const state = { svc: make() };
    /** Tarefa começada, com o texto de entrega dela (o print em `shots/<nome>.png`). */
    const doing = async (staffId: string, title: string, reply: (shot: string) => string, shotName = 'a.png') => {
      const t = (await state.svc.create('p', { acceptance: '1. ok', title, description: title, staffId, reviewerId: null }))!;
      const sessionId = (await state.svc.start('p', t.id))!.sessionId!;
      const shot = path.join(dir, 'shots', `${title}-${shotName}`);
      texts.set(sessionId, reply(shot));
      return { id: t.id, sessionId, shot };
    };
    const edit = (sessionId: string, staffId: string, file: string) => state.svc.onCodeEdit({ sessionId, projectId: 'p', staffId, engine, cwd: dir, files: [path.join(dir, file)], request: 'Ajuste' });
    const deliver = async (sessionId: string) => {
      await state.svc.onTurnDone(sessionId);
      await state.svc.overlapNoticesSettled();
    };
    const task = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
    const review = async (id: string) => {
      await state.svc.requestReview('p', id, 'rui-1', true);
      return sent.at(-1)!;
    };
    return { state, dir, notices, doing, edit, deliver, task, review, restart: () => (state.svc = make()), to: (s: string) => notices.filter((x) => x.sessionId === s) };
  }

  const NOTICE = 'print anterior à última edição da tarefa em src/a.ts';

  it('print anterior à última edição da própria tarefa: aviso no pedido de revisão e ao executor, com o arquivo; a hora da edição fica na entrega', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = flow('velho');
    const a = await f.doing('ana-1', 'Tela A', (shot) => `Pronto.\nPrints: \`${shot}\` 14:01`);
    await touch(a.shot, at(60));
    vi.setSystemTime(at(300));
    await f.edit(a.sessionId, 'ana-1', 'src/a.ts');
    vi.setSystemTime(at(420));
    await f.deliver(a.sessionId);

    expect((await f.task(a.id)).delivery!.lastEdit).toEqual({ at: new Date(at(300)).toISOString(), file: 'src/a.ts' });
    const notice = f.to(a.sessionId);
    expect(notice).toHaveLength(1);
    expect(notice[0]!.text).toMatch(/^\[MyCo\] Aviso da plataforma sobre os prints desta entrega/);
    expect(notice[0]!.text).toContain(`- ${NOTICE} (${stamp(at(300))}): \`${a.shot}\` é de ${stamp(at(60))}`);
    const request = await f.review(a.id);
    expect(request).toContain(`- \`${a.shot}\`: arquivo de ${stamp(at(60))}`);
    expect(request).toContain(`- ${NOTICE} (${stamp(at(300))})`);
    expect(request.indexOf('Prints citados na entrega')).toBeLessThan(request.indexOf('Rubrica da revisão'));
  });

  it('edição só de OUTRA tarefa no mesmo arquivo, depois do print: sem aviso, a prova segue valendo', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = flow('outra');
    const a = await f.doing('ana-1', 'Tela A', (shot) => `Pronto.\nPrints: \`${shot}\``);
    const b = await f.doing('bia-1', 'Tela B', () => 'Pronto.');
    vi.setSystemTime(at(0));
    await f.edit(a.sessionId, 'ana-1', 'src/a.ts'); // a última edição da A
    await touch(a.shot, at(60)); // o print da A, depois da edição dela
    vi.setSystemTime(at(120));
    await f.edit(b.sessionId, 'bia-1', 'src/a.ts'); // a B mexe no mesmo arquivo DEPOIS do print: o mtime do arquivo, não a edição da A, mudou
    vi.setSystemTime(at(180));
    await f.deliver(a.sessionId);

    expect((await f.task(a.id)).delivery!.lastEdit!.at).toBe(new Date(at(0)).toISOString());
    expect(f.to(a.sessionId)).toEqual([expect.objectContaining({ text: expect.stringContaining('Arquivo em comum com outra tarefa aberta') })]); // só o aviso de arquivo em comum, que já existia
    const request = await f.review(a.id);
    expect(request).toContain(`- \`${a.shot}\`: arquivo de ${stamp(at(60))}`);
    expect(request).not.toContain('print anterior à última edição da tarefa em');
    expect(request).toContain('arquivo compartilhado com'); // e a lista de arquivos que outra tarefa também alterou segue no pedido, para o revisor não confundir
  });

  it('teste e doc editados depois do print não o deixam velho', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = flow('teste');
    const a = await f.doing('ana-1', 'Tela A', (shot) => `Prints: \`${shot}\``);
    vi.setSystemTime(at(0));
    await f.edit(a.sessionId, 'ana-1', 'src/a.ts');
    await touch(a.shot, at(60));
    vi.setSystemTime(at(120));
    await f.edit(a.sessionId, 'ana-1', 'tests/a.test.ts');
    await f.edit(a.sessionId, 'ana-1', 'docs/uso/a.md');
    await f.deliver(a.sessionId);
    expect((await f.task(a.id)).delivery!.lastEdit).toEqual({ at: new Date(at(0)).toISOString(), file: 'src/a.ts' });
    expect(f.to(a.sessionId)).toEqual([]);
    expect(await f.review(a.id)).not.toContain('print anterior à última edição da tarefa em');
  });

  it('sem hora de edição conhecida (servidor reiniciado no meio do turno) ou sem arquivo de print: não se aplica, sem aviso e sem erro', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = flow('reinicio');
    const a = await f.doing('ana-1', 'Tela A', (shot) => `Prints: \`${shot}\``);
    vi.setSystemTime(at(300));
    await f.edit(a.sessionId, 'ana-1', 'src/a.ts');
    await touch(a.shot, at(60)); // seria velho, mas a hora da edição se perdeu no reinício
    f.restart();
    vi.setSystemTime(at(420));
    await f.deliver(a.sessionId);
    expect((await f.task(a.id)).delivery!.lastEdit).toBeUndefined();
    expect(f.to(a.sessionId)).toEqual([]);
    expect(await f.review(a.id)).toContain(`- \`${a.shot}\`: arquivo de ${stamp(at(60))}`);

    const b = await f.doing('bia-1', 'Tela B', () => 'Pronto. Prints: nenhum.');
    await f.edit(b.sessionId, 'bia-1', 'src/b.ts');
    await f.deliver(b.sessionId);
    const request = await f.review(b.id);
    expect(request).not.toContain('Prints citados');
    expect(request).not.toContain('Avisos do Claudio’s Club sobre os prints');
  });

  it('caminho citado que não existe na cópia da tarefa: aviso no pedido e ao executor (a tarefa sem worktree tem o próprio projeto como cópia)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = flow('inexistente');
    const a = await f.doing('ana-1', 'Tela A', (shot) => `Prints: \`${shot}\``);
    await f.edit(a.sessionId, 'ana-1', 'src/a.ts');
    await f.deliver(a.sessionId);
    const missing = `- \`${a.shot}\`: o caminho citado não existe na cópia do código da tarefa (\`${f.dir}\`)`;
    expect(f.to(a.sessionId)[0]!.text).toContain(missing);
    expect(await f.review(a.id)).toContain(missing);
  });
});
