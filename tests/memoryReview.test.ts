import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// O config e o cofre leem MYCO_HOME ao carregar: a pasta temporária vai antes dos imports.
const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-memory-review-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

const { citedPaths, closedAtOf, memoryReviewAccessError, memoryReviewOf, refsOf, reviewMemory } = await import('../server/staff/memoryReview');
const { savePersonMemory } = await import('../server/staff/personalMemory');

// Um token no formato da chave AWS (o detector de segredos o acha); o teste confere que nenhuma sugestão o mostra.
const KEY = 'AKIAK3J8ZQ7XW2PLM4RT';
const NOW = new Date('2026-12-08T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const ctx = (over: Partial<{ refs: Map<string, string | null>; arquivos: Set<string> }> = {}) => ({
  agora: NOW,
  refs: over.refs ?? new Map<string, string | null>(),
  arquivos: over.arquivos ?? new Set<string>(),
  staffId: 'ada-215f',
});
const indice = (texto: string) => ({ origem: 'indice' as const, arquivo: '.myco/staff/ada-215f.memory.md', texto, maxLinhas: 60, maxBytes: 8192, teto: '60 linhas e 8 KB' });
const detalhe = (nome: string, texto: string) => ({
  origem: 'detalhe' as const,
  arquivo: `.myco/staff/ada-215f.memory/${nome}`,
  nome,
  texto,
  maxLinhas: Infinity,
  maxBytes: 16384,
  teto: '16 KB',
});
const pessoal = (texto: string) => ({ origem: 'pessoal' as const, arquivo: 'memória pessoal', texto, maxLinhas: 40, maxBytes: 4096, teto: '40 linhas e 4 KB' });

beforeAll(async () => {
  await fs.mkdir(home, { recursive: true });
});

afterAll(async () => {
  await removeTemp(home);
});

describe('sinal 1: teto', () => {
  it('índice acima de 60 linhas: limite, gravidade média, arquivo inteiro', () => {
    const r = reviewMemory([indice('linha\n'.repeat(61))], ctx());
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ arquivo: '.myco/staff/ada-215f.memory.md', linha: null, tipo: 'limite', gravidade: 'media' });
  });

  it('índice perto do teto (50 linhas): limite, gravidade baixa', () => {
    const r = reviewMemory([indice('linha\n'.repeat(50))], ctx());
    expect(r).toEqual([expect.objectContaining({ tipo: 'limite', gravidade: 'baixa', linha: null })]);
  });

  it('detalhe acima de 16 KB (em bytes): limite', () => {
    const r = reviewMemory([indice('Ver o detalhe.\n'), detalhe('grande.md', 'x'.repeat(17 * 1024))], ctx());
    expect(r.filter((s) => s.tipo === 'limite')).toEqual([expect.objectContaining({ arquivo: '.myco/staff/ada-215f.memory/grande.md', gravidade: 'media' })]);
  });
});

describe('sinal 2: segredo', () => {
  it('aponta arquivo, linha e tipo, e não mostra o valor', () => {
    const r = reviewMemory([indice(`Linha 1\nUsar a chave: ${KEY}\n`)], ctx());
    const seg = r.filter((s) => s.tipo === 'segredo');
    expect(seg).toEqual([expect.objectContaining({ arquivo: '.myco/staff/ada-215f.memory.md', linha: 2, gravidade: 'alta' })]);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe('sinal 3: referência morta', () => {
  it('tarefa e follow-up inexistentes ou fechados há mais de 14 dias; abertos e fechados há pouco não entram', () => {
    const refs = new Map<string, string | null>([
      ['t-aaaaaa', null],
      ['t-bbbbbb', ago(20)],
      ['t-cccccc', ago(2)],
      ['f-eeeeee', ago(30)],
    ]);
    const texto = ['Aberta t-aaaaaa', 'Fechada t-bbbbbb', 'Recente t-cccccc', 'Sumiu t-dddddd', 'Follow-up f-eeeeee'].join('\n');
    const r = reviewMemory([indice(texto)], ctx({ refs }));
    expect(r.map((s) => [s.linha, s.tipo])).toEqual([
      [2, 'referencia'],
      [4, 'referencia'],
      [5, 'referencia'],
    ]);
    expect(r[0]?.motivo).toContain('t-bbbbbb');
    expect(r[1]?.motivo).toContain('não existe');
  });

  it('arquivo citado que não existe no projeto (o que existe não entra)', () => {
    const r = reviewMemory([indice('Ver `server/nao-existe.ts` e `server/tasks.ts`')], ctx({ arquivos: new Set(['server/tasks.ts']) }));
    expect(r).toEqual([expect.objectContaining({ tipo: 'referencia', linha: 1 })]);
    expect(r[0]?.motivo).toContain('server/nao-existe.ts');
  });

  it('detalhe citado pela ficha que não existe; detalhe órfão (que o índice não cita)', () => {
    const indiceTexto = 'Ver ada-215f.memory/sumiu.md\nVer ada-215f.memory/existe.md\n';
    const r = reviewMemory([indice(indiceTexto), detalhe('existe.md', 'ok'), detalhe('orfao.md', 'ninguém cita')], ctx());
    expect(r).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tipo: 'referencia', linha: 1, gravidade: 'media' }),
        expect.objectContaining({ tipo: 'orfao', arquivo: '.myco/staff/ada-215f.memory/orfao.md', linha: null, gravidade: 'baixa' }),
      ]),
    );
    expect(r.filter((s) => s.tipo === 'orfao')).toHaveLength(1);
    expect(r.filter((s) => s.tipo === 'referencia')).toHaveLength(1);
  });
});

describe('sinal 4: coisa que o git já conta', () => {
  it('hash de commit solto: git, gravidade baixa; id de tarefa e número não entram', () => {
    const r = reviewMemory([indice('Commit b01691c; ver t-72b635 e o ano 20261108.')], ctx({ refs: new Map([['t-72b635', null]]) }));
    expect(r).toEqual([expect.objectContaining({ tipo: 'git', gravidade: 'baixa', linha: 1 })]);
    expect(r[0]?.motivo).not.toContain('b01691c');
  });
});

describe('caso limpo', () => {
  it('memória sem problema não gera sugestão', () => {
    const texto = 'Notas curtas.\n- Decisão: feito em `server/tasks.ts`.\n- Ver t-aaaaaa.\n- Detalhe: ada-215f.memory/assunto.md\n';
    const r = reviewMemory(
      [indice(texto), detalhe('assunto.md', 'Sem nada de mais.')],
      ctx({ refs: new Map([['t-aaaaaa', null]]), arquivos: new Set(['server/tasks.ts']) }),
    );
    expect(r).toEqual([]);
  });
});

describe('memória pessoal', () => {
  it('confere teto, segredo e hash; não confere referência de tarefa (vale em outros projetos)', () => {
    const r = reviewMemory([pessoal(`Prefiro curto. t-zzzzzz e server/nao-existe.ts\nChave ${KEY}\n`)], ctx());
    expect(r).toEqual([expect.objectContaining({ tipo: 'segredo', arquivo: 'memória pessoal', linha: 2 })]);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe('R1: valor de segredo em hex não sai na resposta', () => {
  const HEX = '3f9a1c7e5b2d4086';
  const URL_HEX = 'a1b2c3d4e5f6';
  const texto = `Config:\nPASSWORD=${HEX}\nURL: postgres://app:${URL_HEX}@db.interno/app\nPASSWORD=t-dddddd;x\nCommit b01691c\n`;

  it('o segredo segue apontado (tipo e linha), nenhum sinal repete o valor, e o hash fora de segredo ainda sai', () => {
    const r = reviewMemory([indice(texto)], ctx());
    const json = JSON.stringify(r);
    expect(json).not.toContain(HEX);
    expect(json).not.toContain(URL_HEX);
    expect(json).not.toContain('t-dddddd');
    expect(r).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tipo: 'segredo', linha: 2, gravidade: 'alta' }),
        expect.objectContaining({ tipo: 'segredo', linha: 3, gravidade: 'alta' }),
        expect.objectContaining({ tipo: 'segredo', linha: 4, gravidade: 'alta' }),
      ]),
    );
    expect(r.filter((s) => s.tipo === 'git').map((s) => s.linha)).toEqual([5]);
    expect(r.some((s) => s.tipo === 'referencia')).toBe(false);
  });
});

describe('funções de apoio', () => {
  it('citedPaths: caminho do projeto; sem URL, sem ".." e sem caminho absoluto', () => {
    expect(citedPaths('ver server\\tasks.ts e docs/uso/README.md\nhttps://github.com/a/b.md\n../x/y.md\nC:\\Users\\a\\c.md')).toEqual(['server/tasks.ts', 'docs/uso/README.md']);
  });

  it('closedAtOf: cancelada pelo cancelledAt; pronta pelo último histórico de pronta; aberta é null', () => {
    const base = { updatedAt: ago(1), cancelledAt: undefined, history: [] as Task['history'] };
    expect(closedAtOf({ ...base, status: 'cancelled', cancelledAt: ago(9) })).toBe(ago(9));
    expect(closedAtOf({ ...base, status: 'done', history: [{ at: ago(30), status: 'done', by: 'auto' }, { at: ago(3), status: 'todo', by: 'you' }, { at: ago(5), status: 'done', by: 'auto' }] })).toBe(ago(5));
    expect(closedAtOf({ ...base, status: 'doing' })).toBeNull();
  });

  it('refsOf: tarefas e follow-ups com o dia de fechamento (follow-up aberto é null)', () => {
    const t = {
      id: 't-aaaaaa',
      status: 'done',
      updatedAt: ago(20),
      history: [{ at: ago(20), status: 'done', by: 'auto' }],
      followUps: [
        { id: 'f-bbbbbb', status: 'resolved', resolvedAt: ago(25), at: ago(26) },
        { id: 'f-cccccc', status: 'open', at: ago(3) },
      ],
    } as unknown as Pick<Task, 'id' | 'status' | 'updatedAt' | 'cancelledAt' | 'history' | 'followUps'>;
    const refs = refsOf([t]);
    expect(refs.get('t-aaaaaa')).toBe(ago(20));
    expect(refs.get('f-bbbbbb')).toBe(ago(25));
    expect(refs.get('f-cccccc')).toBeNull();
  });

  it('acesso: só a própria ficha no projeto dela, ou a tela; o resto leva recusa', () => {
    const mine = { staffId: 'ada-215f', projectId: 'p1' };
    expect(memoryReviewAccessError(mine, false, 'p1', 'ada-215f')).toBeNull();
    expect(memoryReviewAccessError(null, true, 'p1', 'ada-215f')).toBeNull();
    expect(memoryReviewAccessError(null, false, 'p1', 'ada-215f')).not.toBeNull();
    expect(memoryReviewAccessError({ staffId: 'bia-0002', projectId: 'p1' }, false, 'p1', 'ada-215f')).not.toBeNull();
    expect(memoryReviewAccessError(mine, false, 'p2', 'ada-215f')).not.toBeNull();
  });
});

describe('leitura pela ficha (memoryReviewOf), motor Claude e Codex', () => {
  const sha = (file: string) => fs.readFile(file).then((b) => createHash('sha256').update(b).digest('hex'));

  async function projectWith(staffId: string, texto: string) {
    const project = path.join(home, `projeto-${randomUUID()}`);
    const staff = path.join(project, '.myco', 'staff');
    await fs.mkdir(path.join(staff, `${staffId}.memory`), { recursive: true });
    await fs.writeFile(path.join(staff, `${staffId}.memory.md`), texto);
    await fs.writeFile(path.join(staff, `${staffId}.memory`, 'detalhe.md'), 'Sem nada.\n');
    await fs.writeFile(path.join(project, 'AGENTS.md'), '# ok\n');
    return { project, staff };
  }

  // A ficha Claude e a ficha Codex: a memória fica no mesmo lugar para os dois motores, então a mesma leitura vale para as duas.
  for (const [staffId, motor] of [
    ['ada-215f', 'claude'],
    ['bia-0002', 'codex'],
  ] as const) {
    it(`ficha ${motor}: segredo plantado aparece como arquivo, linha e tipo; nada é gravado`, async () => {
      const texto = `Ver AGENTS.md e ${staffId}.memory/detalhe.md\nChave ${KEY}\nAntigo t-dddddd\n`;
      const { project, staff } = await projectWith(staffId, texto);
      const antes = await Promise.all([sha(path.join(staff, `${staffId}.memory.md`)), sha(path.join(staff, `${staffId}.memory`, 'detalhe.md'))]);
      const tasks = [{ id: 't-ca4b40', status: 'done', updatedAt: ago(40), history: [{ at: ago(40), status: 'done', by: 'auto' }] }] as unknown as Task[];
      const r = await memoryReviewOf({ projectPath: project, staffId, tasks, personId: null, agora: NOW });
      expect(r).toEqual(expect.arrayContaining([expect.objectContaining({ tipo: 'segredo', arquivo: `.myco/staff/${staffId}.memory.md`, linha: 2, gravidade: 'alta' })]));
      expect(r.some((s) => s.tipo === 'referencia' && s.motivo.includes('t-dddddd'))).toBe(true);
      expect(JSON.stringify(r)).not.toContain(KEY);
      const depois = await Promise.all([sha(path.join(staff, `${staffId}.memory.md`)), sha(path.join(staff, `${staffId}.memory`, 'detalhe.md'))]);
      expect(depois).toEqual(antes);
      expect(await fs.readFile(path.join(staff, `${staffId}.memory.md`), 'utf8')).toBe(texto);
    });
  }

  it('memória pessoal da pessoa da ficha entra com a própria linha e sem o valor; o arquivo fica igual', async () => {
    const personId = randomUUID();
    await savePersonMemory(personId, { text: `Prefiro respostas curtas.\nChave ${KEY}\n` }, true);
    const file = path.join(home, 'people', `${personId}.memory.md`);
    const antes = await sha(file);
    const { project } = await projectWith('ada-215f', 'Ver ada-215f.memory/detalhe.md\n');
    const r = await memoryReviewOf({ projectPath: project, staffId: 'ada-215f', tasks: [], personId, agora: NOW });
    expect(r).toEqual([expect.objectContaining({ tipo: 'segredo', arquivo: 'memória pessoal', linha: 2 })]);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(await sha(file)).toBe(antes);
  });

  it('R1: senha em hex no arquivo: o segredo aponta a linha, o valor não sai e o arquivo fica igual', async () => {
    const texto = 'Config:\nPASSWORD=3f9a1c7e5b2d4086\nURL: postgres://app:a1b2c3d4e5f6@db.interno/app\n';
    const { project, staff } = await projectWith('ada-215f', texto);
    const file = path.join(staff, 'ada-215f.memory.md');
    const antes = await sha(file);
    const r = await memoryReviewOf({ projectPath: project, staffId: 'ada-215f', tasks: [], personId: null, agora: NOW });
    expect(r).toEqual(expect.arrayContaining([expect.objectContaining({ tipo: 'segredo', linha: 2 }), expect.objectContaining({ tipo: 'segredo', linha: 3 })]));
    const json = JSON.stringify(r);
    expect(json).not.toContain('3f9a1c7e5b2d4086');
    expect(json).not.toContain('a1b2c3d4e5f6');
    expect(r.some((s) => s.tipo === 'git')).toBe(false);
    expect(await sha(file)).toBe(antes);
  });
});
