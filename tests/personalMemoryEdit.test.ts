import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTemp } from './support/tmp';

// O config e o cofre leem MYCO_HOME ao carregar: a pasta temporária vai antes dos imports.
const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-people-edit-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

const { PersonMemoryConflict, PERSON_MEMORY_MAX_BYTES, PERSON_MEMORY_MAX_LINES, editPersonMemory, personMemoryRevision, readPersonMemory, readPersonMemoryVersion, savePersonMemory } =
  await import('../server/staff/personalMemory');
const { StaffError } = await import('../server/staff/store');

// Um token no formato da chave AWS (o detector de segredos o acha); o teste confere que o erro não o mostra.
const KEY = 'AKIAK3J8ZQ7XW2PLM4RT';

beforeAll(async () => {
  await fs.mkdir(home, { recursive: true });
});

afterAll(async () => {
  await removeTemp(home);
});

describe('edição da memória pessoal pela conversa', () => {
  it('anexa ao fim e lê a versão nova', async () => {
    const id = randomUUID();
    await savePersonMemory(id, { text: 'Prefiro respostas curtas.' }, true);
    const after = await editPersonMemory(id, { op: 'append', text: 'Revisar antes de commitar.' });
    expect(after.status).toBe('ok');
    expect(after.text).toBe('Prefiro respostas curtas.\nRevisar antes de commitar.\n');
    expect((await readPersonMemory(id)).text).toBe(after.text);
  });

  it('inclusões concorrentes se somam sem perder nenhuma', async () => {
    const id = randomUUID();
    await Promise.all(Array.from({ length: 8 }, (_, i) => editPersonMemory(id, { op: 'append', text: `item ${i}` })));
    const { text } = await readPersonMemory(id);
    for (let i = 0; i < 8; i++) expect(text).toContain(`item ${i}\n`);
    expect(text.split('\n').filter(Boolean)).toHaveLength(8);
  });

  it('substituição com a revisão lida grava; com revisão antiga é recusada e nada muda', async () => {
    const id = randomUUID();
    await savePersonMemory(id, { text: 'versão A' }, true);
    const first = await readPersonMemoryVersion(id);
    // Outra gravação mexe no meio: a revisão lida antes já não é a atual.
    await editPersonMemory(id, { op: 'append', text: 'versão B' });
    await expect(editPersonMemory(id, { op: 'replace', text: 'só C', revision: first.revision })).rejects.toBeInstanceOf(PersonMemoryConflict);
    expect((await readPersonMemory(id)).text).toBe('versão A\nversão B\n');

    const now = await readPersonMemoryVersion(id);
    const replaced = await editPersonMemory(id, { op: 'replace', text: 'só C', revision: now.revision });
    expect(replaced.text).toBe('só C\n');
    expect(replaced.revision).toBe(personMemoryRevision('só C\n'));
  });

  it('aplica o limite de linhas na gravação e mantém a versão atual', async () => {
    const id = randomUUID();
    await savePersonMemory(id, { text: 'base' }, true);
    const many = Array.from({ length: PERSON_MEMORY_MAX_LINES }, (_, i) => `linha ${i}`).join('\n');
    await expect(editPersonMemory(id, { op: 'append', text: many })).rejects.toBeInstanceOf(StaffError);
    expect((await readPersonMemory(id)).text).toBe('base\n');
  });

  it('aplica o limite de bytes na substituição', async () => {
    const id = randomUUID();
    const now = await readPersonMemoryVersion(id);
    const big = 'é'.repeat(Math.ceil(PERSON_MEMORY_MAX_BYTES / 2) + 10);
    await expect(editPersonMemory(id, { op: 'replace', text: big, revision: now.revision })).rejects.toBeInstanceOf(StaffError);
  });

  it('recusa credencial no texto sem mostrar o valor', async () => {
    const id = randomUUID();
    const err = await editPersonMemory(id, { op: 'append', text: `use a chave ${KEY} no deploy` }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StaffError);
    expect((err as Error).message).not.toContain(KEY);
    expect((await readPersonMemory(id)).status).toBe('empty');
  });

  it('recusa operação desconhecida e texto vazio', async () => {
    const id = randomUUID();
    await expect(editPersonMemory(id, { op: 'apagar', text: 'x' } as never)).rejects.toBeInstanceOf(StaffError);
    await expect(editPersonMemory(id, { op: 'append', text: '   ' })).rejects.toBeInstanceOf(StaffError);
  });

  it('não grava sobre memória com assinatura inválida (editada por fora)', async () => {
    const id = randomUUID();
    await savePersonMemory(id, { text: 'original' }, true);
    await fs.writeFile(path.join(home, 'people', `${id}.memory.md`), 'mexido por fora\n', 'utf8');
    const seen = await readPersonMemory(id);
    expect(seen.status).toBe('tampered');
    await expect(editPersonMemory(id, { op: 'append', text: 'novo' })).rejects.toBeInstanceOf(StaffError);
    expect(await fs.readFile(path.join(home, 'people', `${id}.memory.md`), 'utf8')).toBe('mexido por fora\n');
  });

  it('a edição de uma pessoa não toca a memória de outra', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await savePersonMemory(b, { text: 'da outra pessoa' }, true);
    await editPersonMemory(a, { op: 'append', text: 'só da A' });
    expect((await readPersonMemory(b)).text).toBe('da outra pessoa\n');
  });

  it('recusa personId inválido', async () => {
    await expect(editPersonMemory('../x', { op: 'append', text: 'oi' })).rejects.toBeInstanceOf(StaffError);
  });
});
