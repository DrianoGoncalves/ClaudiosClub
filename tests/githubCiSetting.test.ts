import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StaffProfile } from '../shared/model';
import { GithubCiInput, GithubCiSettings, testarLocalOf } from '../server/githubCiSetting';
import { secretDenyRules } from '../server/staff/ficha';
import { tempDirs } from './support/tmp';

// O `testarLocal` por projeto: em `~/.myco/github-ci.json` (fora do repositório). Sem nada gravado vale o padrão (CI do GitHub quando há GitHub e workflow, ver server/ciMode.ts);
// arquivo estragado ou ilegível: todos testam local (sem push com as credenciais do dono).

const tmp = tempDirs();

async function settings() {
  const dir = await tmp('myco-ghci-');
  const file = path.join(dir, 'github-ci.json');
  const logs: string[] = [];
  return { dir, file, logs, s: new GithubCiSettings(file, (l) => logs.push(l)) };
}

describe('GithubCiSettings', () => {
  it('sem arquivo: ninguém pediu teste local (vale o padrão)', async () => {
    const { s } = await settings();
    expect(await s.testarLocal('p')).toBe(false);
  });

  it('grava testarLocal no disco e uma instância nova lê; só o projeto gravado vale', async () => {
    const { file, s } = await settings();
    await s.setTestarLocal('p', true);
    expect(await s.testarLocal('p')).toBe(true);
    expect(await s.testarLocal('outro')).toBe(false);
    const again = new GithubCiSettings(file, () => {});
    expect(await again.testarLocal('p')).toBe(true);
    expect(await again.testarLocal('outro')).toBe(false);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ version: 1, projects: { p: { testarLocal: true } } });
  });

  it('tirar o testarLocal: a entrada sai do arquivo (a antiga `enabled` junto)', async () => {
    const { file, s } = await settings();
    await s.setTestarLocal('p', true);
    await s.setTestarLocal('p', false);
    expect(await s.testarLocal('p')).toBe(false);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).projects).toEqual({});
    expect(await new GithubCiSettings(file, () => {}).testarLocal('p')).toBe(false);
  });

  it('a marca antiga `{ enabled: true }` gravada: lida e sem efeito (ela pedia o CI, que agora é o padrão)', async () => {
    const { file, s } = await settings();
    await fs.writeFile(file, JSON.stringify({ version: 1, projects: { velho: { enabled: true, at: new Date().toISOString() } } }));
    expect(await s.testarLocal('velho')).toBe(false);
    await s.setTestarLocal('outro', true);
    // A entrada antiga continua no arquivo (nada se perde).
    expect(JSON.parse(await fs.readFile(file, 'utf8')).projects.velho).toMatchObject({ enabled: true });
  });

  it('arquivo estragado: TODOS testam local (sem push), a cópia fica em .bad e o log conta; gravar de novo volta ao normal', async () => {
    const { file, logs, s } = await settings();
    await fs.writeFile(file, '{ não é json');
    expect(await s.testarLocal('p')).toBe(true);
    expect(await s.testarLocal('outro')).toBe(true);
    expect(logs.join('\n')).toContain('estragado');
    expect(await fs.readFile(`${file}.bad`, 'utf8')).toBe('{ não é json');
    await s.setTestarLocal('p', false);
    expect(await s.testarLocal('p')).toBe(false);
    expect(await s.testarLocal('outro')).toBe(false);
  });

  it('arquivo estragado e reinício (o original já virou .bad): continua TODOS local; gravar de novo volta ao normal, também depois de reiniciar', async () => {
    const { file, s } = await settings();
    await fs.writeFile(file, '{ não é json');
    expect(await s.testarLocal('p')).toBe(true);
    const restarted = new GithubCiSettings(file, () => {});
    expect(await restarted.testarLocal('p')).toBe(true);
    await restarted.setTestarLocal('p', false);
    expect(await restarted.testarLocal('outro')).toBe(false);
    expect(await new GithubCiSettings(file, () => {}).testarLocal('outro')).toBe(false);
  });

  it('entrada inválida (tipo errado, chave a mais, testarLocal false escrito à mão): aquele projeto testa local (falha fechada); as outras valem', async () => {
    const { file, logs, s } = await settings();
    const at = new Date().toISOString();
    await fs.writeFile(file, JSON.stringify({ version: 1, projects: { ruim: { testarLocal: 'sim', at: 'ontem' }, extra: { testarLocal: true, at, novo: 1 }, falso: { testarLocal: false, at }, bom: { testarLocal: true, at } } }));
    expect(await s.testarLocal('ruim')).toBe(true);
    expect(await s.testarLocal('extra')).toBe(true);
    expect(await s.testarLocal('falso')).toBe(true);
    expect(await s.testarLocal('bom')).toBe(true);
    expect(await s.testarLocal('ausente')).toBe(false);
    expect(logs.join('\n')).toContain('entrada de ruim');
  });

  it('arquivo ilegível (é uma pasta): testa local, sem lançar', async () => {
    const { dir } = await settings();
    const file = path.join(dir, 'pasta.json');
    await fs.mkdir(file);
    const s = new GithubCiSettings(file, () => {});
    expect(await s.testarLocal('p')).toBe(true);
  });

  it('gravação que falha: o erro sobe e o testarLocal não vale', async () => {
    const { dir } = await settings();
    const sub = path.join(dir, 'sub');
    const s = new GithubCiSettings(path.join(sub, 'github-ci.json'), () => {});
    expect(await s.testarLocal('p')).toBe(false); // lido (ausente) e guardado
    // Depois da leitura, a pasta vira um arquivo comum: criar a pasta na gravação falha (no Windows e no Linux, sem a espera das trocas recusadas).
    await fs.writeFile(sub, 'x');
    await expect(s.setTestarLocal('p', true)).rejects.toThrow();
    expect(await s.testarLocal('p')).toBe(false);
  });
});

describe('GithubCiInput', () => {
  it('`{ testarLocal }` ou, do toggle antigo, `{ enabled }` (= testarLocal ao contrário); booleano e sem campo a mais', () => {
    expect(GithubCiInput.safeParse({ testarLocal: true }).success).toBe(true);
    expect(GithubCiInput.safeParse({ enabled: true }).success).toBe(true);
    expect(GithubCiInput.safeParse({ enabled: 'true' }).success).toBe(false);
    expect(GithubCiInput.safeParse({}).success).toBe(false);
    expect(GithubCiInput.safeParse({ enabled: true, branch: 'main' }).success).toBe(false);
    expect(GithubCiInput.safeParse({ testarLocal: true, enabled: false }).success).toBe(false);
    expect(testarLocalOf({ testarLocal: true })).toBe(true);
    expect(testarLocalOf({ enabled: false })).toBe(true);
    expect(testarLocalOf({ enabled: true })).toBe(false);
  });
});

describe('quem grava', () => {
  it('a ficha nega ao agente editar o arquivo do testarLocal e o estado do push (só o Club grava)', () => {
    const rules = secretDenyRules({ id: 'ana-1', projectId: 'p', name: 'Ana', role: 'Dev', engine: 'claude', servers: [], sshWrite: [], mcps: [] } as unknown as StaffProfile).join('\n');
    expect(rules).toMatch(/Edit\(.*github-ci\.json\*\)/);
    expect(rules).toMatch(/Write\(.*github-ci\.json\*\)/);
    expect(rules).toMatch(/Edit\(.*ci-push\/\*\*\)/);
    expect(rules).toMatch(/Write\(.*ci-push\/\*\*\)/);
  });

  it('a rota só grava pela tela (`fromBrowser`) e não está na lista de rotas do funcionário', async () => {
    const index = await fs.readFile(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
    const route = /\/github-ci\$`\),\s*\n\s*async \(\{ params: \[id\], body, fromBrowser \}\) => \{\s*\n\s*if \(!fromBrowser\) throw new Forbidden/.exec(index);
    expect(route).not.toBeNull();
    const policy = await fs.readFile(path.join(__dirname, '..', 'server', 'apiPolicy.ts'), 'utf8');
    expect(policy).not.toContain('github-ci');
  });
});
