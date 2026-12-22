import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTONOMY_OPTIONS } from '../client/src/staff/templates';
import { RoleInput } from '../server/roles';
import { readSeal, sealViolation, writeSeal } from '../server/staff/seal';
import { createProfile, profileFile, readProfile, StaffInputSchema } from '../server/staff/store';
import { fichaAutonomy } from '../shared/autonomy';
import { BUILTIN_ROLES } from '../shared/roles';

// "Só planeja" saiu da ficha: `plan` vale `manual` ao ler, ao gravar (contratar/editar) e no selo; o cargo pronto Arquiteto(a) nasce com `manual`.

let root: string;
let projectPath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-plan-retired-'));
  projectPath = path.join(root, 'proj');
  await fs.mkdir(projectPath, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const base = { name: 'Ana', role: 'Analista', mission: 'Ler o projeto e sugerir' };

describe('fichaAutonomy', () => {
  it('plan vira manual; os outros níveis seguem iguais', () => {
    expect(fichaAutonomy('plan')).toBe('manual');
    for (const a of ['manual', 'acceptEdits', 'auto', 'bypassPermissions'] as const) expect(fichaAutonomy(a)).toBe(a);
  });
});

describe('pedido de contratar/editar (StaffInputSchema)', () => {
  it('autonomy plan é aceito e gravado como manual', () => {
    const r = StaffInputSchema.safeParse({ ...base, autonomy: 'plan' });
    expect(r.success).toBe(true);
    expect(r.success && r.data.autonomy).toBe('manual');
  });

  it('sem autonomia continua manual, e acceptEdits não muda', () => {
    expect(StaffInputSchema.parse(base).autonomy).toBe('manual');
    expect(StaffInputSchema.parse({ ...base, autonomy: 'acceptEdits' }).autonomy).toBe('acceptEdits');
  });
});

describe('ficha gravada com plan no disco', () => {
  it('carrega como manual', async () => {
    const created = await createProfile(projectPath, 'proj', StaffInputSchema.parse(base));
    const file = profileFile(projectPath, created.id);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...raw, autonomy: 'plan' }));
    expect((await readProfile(projectPath, created.id))?.autonomy).toBe('manual');
  });

  it('selo antigo com plan lê como manual e não aponta violação', async () => {
    const runDir = path.join(root, 'run');
    await writeSeal(runDir, projectPath, { id: 'ana-1', engine: 'codex', autonomy: 'plan' });
    const seal = await readSeal(runDir, projectPath, 'ana-1');
    expect(seal).toMatchObject({ engine: 'codex', autonomy: 'manual' });
    expect(sealViolation({ name: 'Ana', engine: 'codex', autonomy: 'manual' }, seal)).toBeNull();
  });
});

describe('cargos', () => {
  it('o cargo Arquiteto(a) nasce com manual', () => {
    expect(BUILTIN_ROLES.find((r) => r.id === 'planejador')?.autonomy).toBe('manual');
  });

  it('um cargo salvo com plan vale manual', () => {
    const r = RoleInput.parse({ label: 'Leitor', role: 'Leitor', mission: 'Ler', autonomy: 'plan' });
    expect(r.autonomy).toBe('manual');
  });
});

describe('formulário de contratar e editar', () => {
  it('não oferece Só planeja', () => {
    expect(AUTONOMY_OPTIONS.map((o) => o.value)).toEqual(['manual', 'acceptEdits', 'auto', 'bypassPermissions']);
  });
});
