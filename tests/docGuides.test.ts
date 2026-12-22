import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StaffProfile } from '../shared/model';
import { GuidesPatchSchema, ProjectGuides, guideRoleOf, guidePathError, guidesFor, settingsOf, type GuideSettings } from '../server/docGuides';
import { renderFicha, type FichaContext } from '../server/staff/ficha';
import { StaffInputSchema, createProfile, knownRoleId, profileFile, readProfile, saveProfile } from '../server/staff/store';

// Guias do projeto (ADR, Arquitetura, Design system): caminho, config, quem recebe o guia de cargo e a linha na ficha.
// Tudo numa pasta temporária do projeto e do MYCO_HOME (o arquivo de config é passado ao construtor).

let root: string;
let outside: string;
let home: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-docguides-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-docguides-fora-'));
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-docguides-home-'));
});

afterEach(async () => {
  for (const d of [root, outside, home]) await fs.rm(d, { recursive: true, force: true });
});

/** Cria os arquivos (ou pastas, com `/` no fim) dentro do projeto. */
async function seed(entries: string[]) {
  for (const e of entries) {
    const full = path.join(root, e);
    if (e.endsWith('/')) await fs.mkdir(full, { recursive: true });
    else {
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, '# doc\n');
    }
  }
}

const ALL: GuideSettings = settingsOf({}, 'p');
const ids = (refs: { id: string }[]) => refs.map((r) => r.id);

describe('caminho do guia', () => {
  it.each(['docs/adr', 'docs/arquitetura.md', 'Documentação/ADR v2.md', 'docs/a-b_c.d'])('aceita %s', (p) => {
    expect(guidePathError(p)).toBeNull();
  });

  it.each([
    '',
    'a'.repeat(161),
    '/etc/x',
    'C:/x',
    'C:\\x',
    '\\\\servidor\\x',
    '../x',
    'docs/../x',
    'docs/./x',
    'docs//x',
    'a\nb',
    'a\rb',
    'a`b',
    'a"b',
    "a'b",
    'a<b',
    'a|b',
    'a?b',
    'a*b',
    'a\\b',
    'a:b',
  ])('rejeita %j', (p) => {
    expect(guidePathError(p)).not.toBeNull();
  });
});

describe('guidesFor: cada guia liga, desliga e some sozinho', () => {
  it('com tudo no lugar, ADR (com índice), Arquitetura e Design system (cargo de front-end)', async () => {
    await seed(['SPEC.md', 'docs/adr/README.md', 'docs/arquitetura.md', 'docs/design-system.md']);
    const refs = await guidesFor(ALL, root, 'frontend');
    expect(ids(refs)).toEqual(['adr', 'arquitetura', 'design']);
    expect(refs.find((r) => r.id === 'adr')?.readme).toBe(true);
  });

  it('desligado: some só ele', async () => {
    await seed(['docs/adr/README.md', 'docs/arquitetura.md', 'docs/design-system.md']);
    const s = settingsOf({ p: { design: { on: false } } }, 'p');
    expect(ids(await guidesFor(s, root, 'frontend'))).toEqual(['adr', 'arquitetura']);
  });

  it('ausente: some só ele, os outros seguem', async () => {
    await seed(['docs/adr/README.md', 'docs/design-system.md']);
    expect(ids(await guidesFor(ALL, root, 'frontend'))).toEqual(['adr', 'design']);
  });

  it('pasta de ADR sem README: entra sem o índice', async () => {
    await seed(['docs/adr/', 'docs/arquitetura.md']);
    const refs = await guidesFor(ALL, root, undefined);
    expect(ids(refs)).toEqual(['adr', 'arquitetura']);
    expect(refs[0]?.readme).toBe(false);
  });

  it('caminho que sai da raiz por link não entra', async () => {
    await fs.writeFile(path.join(outside, 'x.md'), '# fora\n');
    await fs.mkdir(path.join(root, 'docs'), { recursive: true });
    await fs.symlink(outside, path.join(root, 'docs', 'fora'), process.platform === 'win32' ? 'junction' : 'dir');
    const s = settingsOf({ p: { adr: { on: true, path: 'docs/fora' }, arquitetura: { on: false }, design: { on: false } } }, 'p');
    expect(await guidesFor(s, root, undefined)).toEqual([]);
  });
});

describe('design system só para cargo de front/design', () => {
  it.each([
    ['frontend', true],
    ['design-system', true],
    ['web-designer', true],
    ['desenvolvedor', false],
    ['infra', false],
    [undefined, false],
  ])('cargo %s recebe o guia: %s', async (role, want) => {
    await seed(['docs/design-system.md']);
    expect(ids(await guidesFor(ALL, root, role)).includes('design')).toBe(want);
  });
});

describe('guideRoleOf: o cargo do guia', () => {
  const p = (over: Partial<Pick<StaffProfile, 'roleId' | 'role'>>) => ({ role: 'Dev', ...over });

  it('roleId gravado ganha, mesmo com o texto do cargo renomeado', () => {
    expect(guideRoleOf(p({ roleId: 'frontend', role: 'Quem mexe em telas' }))).toBe('frontend');
  });

  it('roleId vence o texto que casaria com outro cargo', () => {
    expect(guideRoleOf(p({ roleId: 'desenvolvedor', role: 'Front-end' }))).toBe('desenvolvedor');
  });

  it('ficha antiga sem roleId casa o texto exato (cargo ou rótulo)', () => {
    expect(guideRoleOf(p({ role: 'Desenvolvedor(a) front-end' }))).toBe('frontend');
    expect(guideRoleOf(p({ role: 'Front-end' }))).toBe('frontend');
  });

  it('texto que não é exato não casa', () => {
    expect(guideRoleOf(p({ role: 'Desenvolvedor(a) front-end ' }))).toBeUndefined();
    expect(guideRoleOf(p({ role: 'Quem mexe em telas' }))).toBeUndefined();
  });

  it('back-end casa o próprio cargo, que não é de design: não recebe o guia', async () => {
    await seed(['docs/design-system.md']);
    const role = guideRoleOf(p({ role: 'Desenvolvedor(a) back-end' }));
    expect(role).toBe('desenvolvedor');
    expect(ids(await guidesFor(ALL, root, role))).not.toContain('design');
  });
});

describe('ProjectGuides: config por projeto', () => {
  it('sem arquivo: tudo ligado, no caminho padrão', async () => {
    const g = new ProjectGuides(path.join(home, 'project-guides.json'));
    expect(await g.settings('p')).toEqual(ALL);
  });

  it('gravar um guia não mexe nos outros nem nos de outro projeto', async () => {
    const g = new ProjectGuides(path.join(home, 'project-guides.json'));
    await g.update('p', { arquitetura: { on: false } });
    await g.update('p', { adr: { path: 'docs/decisoes' } });
    const s = await g.settings('p');
    expect(s.arquitetura.on).toBe(false);
    expect(s.adr).toEqual({ on: true, path: 'docs/decisoes' });
    expect(s.design).toEqual({ on: true, path: 'docs/design-system.md' });
    expect(await g.settings('outro')).toEqual(ALL);
  });

  it('path null volta ao padrão', async () => {
    const g = new ProjectGuides(path.join(home, 'project-guides.json'));
    await g.update('p', { design: { path: 'docs/ds.md' } });
    const s = await g.update('p', { design: { path: null } });
    expect(s.design.path).toBe('docs/design-system.md');
  });

  it('pedidos ao mesmo tempo não perdem nenhuma gravação', async () => {
    const g = new ProjectGuides(path.join(home, 'project-guides.json'));
    await Promise.all([g.update('p', { adr: { on: false } }), g.update('p', { design: { on: false } })]);
    const s = await g.settings('p');
    expect([s.adr.on, s.design.on]).toEqual([false, false]);
  });

  it('arquivo estragado vale como sem config (padrão), sem derrubar', async () => {
    const file = path.join(home, 'project-guides.json');
    await fs.writeFile(file, '{ quebrado');
    expect(await new ProjectGuides(file).settings('p')).toEqual(ALL);
  });

  it('caminho inválido gravado à mão cai no padrão', () => {
    const s = settingsOf({ p: { adr: { path: '../fora' } } } as never, 'p');
    expect(s.adr.path).toBe('docs/adr');
  });
});

describe('GuidesPatchSchema: o corpo da rota', () => {
  it('normaliza a barra do fim e aceita só o que existe', () => {
    const ok = GuidesPatchSchema.safeParse({ adr: { path: 'docs/x/', on: true } });
    expect(ok.success && ok.data.adr?.path).toBe('docs/x');
    expect(GuidesPatchSchema.safeParse({ outro: { on: true } }).success).toBe(false);
    expect(GuidesPatchSchema.safeParse({ adr: { path: '../x' } }).success).toBe(false);
    expect(GuidesPatchSchema.safeParse({ adr: { path: 'a\nb' } }).success).toBe(false);
  });
});

describe('ficha: a seção Guias do projeto', () => {
  const profile = (over: Partial<StaffProfile> = {}): StaffProfile =>
    ({
      ...StaffInputSchema.parse({ name: 'Ana', role: 'Desenvolvedor(a) front-end', mission: 'Telas' }),
      id: 'ana-1',
      projectId: 'p',
      portrait: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      sessions: [],
      ...over,
    }) as unknown as StaffProfile;

  const ctx = (over: Partial<FichaContext> = {}): FichaContext => ({
    company: 'Acme',
    projectName: 'painel',
    projectPath: root,
    managerNames: [],
    fichaPath: '.myco/staff/ana-1.md',
    memoryPath: '.myco/staff/ana-1.memory.md',
    mycoUrl: 'http://127.0.0.1:4848',
    ...over,
  });

  const section = (md: string) => md.slice(md.indexOf('## Guias do projeto'), md.indexOf('## Conhecimento'));

  it('cada guia ligado vira uma linha; os fora da lista somem', () => {
    const md = renderFicha(profile(), ctx({ guides: [{ id: 'adr', path: 'docs/adr', readme: true }, { id: 'arquitetura', path: 'docs/arquitetura.md', readme: false }] }));
    const s = section(md);
    expect(s).toContain('`docs/adr`');
    expect(s).toContain('o índice é `docs/adr/README.md`');
    expect(s).toContain('`docs/arquitetura.md`');
    expect(s).not.toContain('design-system.md');
  });

  it('só o design system: sem ADR nem Arquitetura', () => {
    const s = section(renderFicha(profile(), ctx({ guides: [{ id: 'design', path: 'docs/design-system.md', readme: false }] })));
    expect(s).toContain('`docs/design-system.md`');
    expect(s).not.toContain('docs/adr');
    expect(s).not.toContain('Arquitetura:');
  });

  it('SPEC.md continua na seção, sozinho, quando não há guia opcional', () => {
    const md = renderFicha(profile(), ctx({ guide: true }));
    expect(md).toContain('## Guias do projeto');
    expect(section(md)).toContain('`SPEC.md`');
    expect(section(md)).not.toContain('opcionais');
  });

  it('sem SPEC e sem guia opcional: a seção não existe', () => {
    expect(renderFicha(profile(), ctx({ guide: false, guides: [] }))).not.toContain('## Guias do projeto');
  });

  it('os textos dos guias não citam "agent" (Codex sem subagents quebra)', () => {
    const s = section(renderFicha(profile({ engine: 'codex' }), ctx({ guides: [{ id: 'adr', path: 'docs/adr', readme: false }, { id: 'design', path: 'docs/design-system.md', readme: false }] })));
    expect(s).not.toMatch(/agent/i);
  });

  it('a mesma linha no Codex', () => {
    const md = renderFicha(profile({ engine: 'codex' }), ctx({ guides: [{ id: 'arquitetura', path: 'docs/arquitetura.md', readme: false }] }));
    expect(section(md)).toContain('`docs/arquitetura.md`');
  });
});

describe('roleId na ficha: store', () => {
  it('knownRoleId só aceita cargo pronto', () => {
    expect(knownRoleId('frontend')).toBe('frontend');
    expect(knownRoleId('nao-existe')).toBeUndefined();
    expect(knownRoleId(undefined)).toBeUndefined();
    expect(knownRoleId(7)).toBeUndefined();
  });

  it('cargo pronto é gravado; renomear o texto do cargo mantém o roleId', async () => {
    const p = await createProfile(root, 'p', StaffInputSchema.parse({ name: 'Ana', role: 'Desenvolvedor(a) front-end', mission: 'Telas', roleId: 'frontend' }));
    expect((await readProfile(root, p.id))?.roleId).toBe('frontend');
    await saveProfile(root, { ...p, role: 'Quem mexe em telas' });
    const got = await readProfile(root, p.id);
    expect(got?.role).toBe('Quem mexe em telas');
    expect(got?.roleId).toBe('frontend');
    expect(guideRoleOf(got!)).toBe('frontend');
  });

  it('roleId desconhecido não é gravado e a ficha segue', async () => {
    const p = await createProfile(root, 'p', StaffInputSchema.parse({ name: 'Bia', role: 'Dev', mission: 'Ajudar', roleId: 'nao-existe' }));
    const got = await readProfile(root, p.id);
    expect(got).not.toBeNull();
    expect(got?.roleId).toBeUndefined();
  });

  it('roleId inválido já escrito no arquivo é ignorado na leitura', async () => {
    const p = await createProfile(root, 'p', StaffInputSchema.parse({ name: 'Bia', role: 'Dev', mission: 'Ajudar' }));
    const file = profileFile(root, p.id);
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(file, JSON.stringify({ ...raw, roleId: 'outro-valor' }));
    const got = await readProfile(root, p.id);
    expect(got).not.toBeNull();
    expect(got?.roleId).toBeUndefined();
  });
});
