import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigPatch, readConfig, updateConfig } from '../server/config';
import { removeTemp } from './support/tmp';

// Opção autoUpdateWhenFree no config (t-2a3fad): desligada por padrão, porque atualizar o Club é do dono (SPEC, "Nunca sozinho"). Arquivo temporário, nada toca o ~/.myco.
// Quem pode alterar é decidido na rota (`POST /api/config` exige o navegador pareado) e na lista dos funcionários (`tests/apiPolicy.test.ts`, `tests/applyWhenFreeHold.test.ts`).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-autoupdate-'));
});
afterAll(() => removeTemp(root));

const fileWith = async (name: string, body: unknown): Promise<string> => {
  const file = path.join(root, name);
  await fs.writeFile(file, JSON.stringify(body), 'utf8');
  return file;
};

describe('opção autoUpdateWhenFree (config)', () => {
  it('desligada por padrão: sem arquivo, config antigo sem a chave e valor inválido', async () => {
    expect((await readConfig(path.join(root, 'nao-existe.json'))).autoUpdateWhenFree).toBe(false);
    expect((await readConfig(await fileWith('antigo.json', { companyName: 'Acme' }))).autoUpdateWhenFree).toBe(false);
    const cfg = await readConfig(await fileWith('invalido.json', { autoUpdateWhenFree: 'sim', companyName: 'Acme' }));
    expect(cfg.autoUpdateWhenFree).toBe(false);
    expect(cfg.companyName).toBe('Acme');
  });

  it('o dono liga e desliga; o resto do config e as chaves desconhecidas ficam', async () => {
    const file = await fileWith('grava.json', { chaveDesconhecida: { a: 1 }, companyName: 'Acme' });
    expect((await updateConfig({ autoUpdateWhenFree: true }, file)).autoUpdateWhenFree).toBe(true);
    expect((await readConfig(file)).autoUpdateWhenFree).toBe(true);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ autoUpdateWhenFree: true, chaveDesconhecida: { a: 1 }, companyName: 'Acme' });
    expect((await updateConfig({ autoUpdateWhenFree: false }, file)).autoUpdateWhenFree).toBe(false);
    // Outro campo não mexe nela.
    await updateConfig({ autoUpdateWhenFree: true }, file);
    expect((await updateConfig({ aiTitles: false }, file)).autoUpdateWhenFree).toBe(true);
  });

  it('o pedido só aceita booleano', () => {
    expect(ConfigPatch.safeParse({ autoUpdateWhenFree: true }).success).toBe(true);
    expect(ConfigPatch.safeParse({ autoUpdateWhenFree: false }).success).toBe(true);
    expect(ConfigPatch.safeParse({ autoUpdateWhenFree: 'sim' }).success).toBe(false);
    expect(ConfigPatch.safeParse({ autoUpdateWhenFree: 1 }).success).toBe(false);
    expect(ConfigPatch.safeParse({}).success).toBe(true);
  });
});
