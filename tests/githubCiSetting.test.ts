import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StaffProfile } from '../shared/model';
import { GithubCiInput, GithubCiSettings } from '../server/githubCiSetting';
import { secretDenyRules } from '../server/staff/ficha';
import { tempDirs } from './support/tmp';

// A marca "Usar o CI do GitHub" por projeto: em `~/.myco/github-ci.json` (fora do repositório), desligada por padrão e quando o arquivo não dá para ler.

const tmp = tempDirs();

async function settings() {
  const dir = await tmp('myco-ghci-');
  const file = path.join(dir, 'github-ci.json');
  const logs: string[] = [];
  return { dir, file, logs, s: new GithubCiSettings(file, (l) => logs.push(l)) };
}

describe('GithubCiSettings', () => {
  it('sem arquivo: desligada em todo projeto', async () => {
    const { s } = await settings();
    expect(await s.enabled('p')).toBe(false);
  });

  it('liga, grava no disco e uma instância nova lê a marca; só o projeto ligado vale', async () => {
    const { file, s } = await settings();
    await s.set('p', true);
    expect(await s.enabled('p')).toBe(true);
    expect(await s.enabled('outro')).toBe(false);
    const again = new GithubCiSettings(file, () => {});
    expect(await again.enabled('p')).toBe(true);
    expect(await again.enabled('outro')).toBe(false);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ version: 1, projects: { p: { enabled: true } } });
  });

  it('desliga: a entrada sai do arquivo', async () => {
    const { file, s } = await settings();
    await s.set('p', true);
    await s.set('p', false);
    expect(await s.enabled('p')).toBe(false);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).projects).toEqual({});
    expect(await new GithubCiSettings(file, () => {}).enabled('p')).toBe(false);
  });

  it('arquivo estragado: desligada, a cópia fica em .bad e o log conta; ligar de novo funciona', async () => {
    const { file, logs, s } = await settings();
    await fs.writeFile(file, '{ não é json');
    expect(await s.enabled('p')).toBe(false);
    expect(logs.join('\n')).toContain('estragado');
    expect(await fs.readFile(`${file}.bad`, 'utf8')).toBe('{ não é json');
    await s.set('p', true);
    expect(await s.enabled('p')).toBe(true);
  });

  it('entrada inválida (enabled: false escrito à mão, tipo errado): só ela é descartada, as outras valem', async () => {
    const { file, s } = await settings();
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, projects: { ruim: { enabled: 'sim', at: 'ontem' }, falso: { enabled: false, at: new Date().toISOString() }, bom: { enabled: true, at: new Date().toISOString() } } }),
    );
    expect(await s.enabled('ruim')).toBe(false);
    expect(await s.enabled('falso')).toBe(false);
    expect(await s.enabled('bom')).toBe(true);
  });

  it('arquivo ilegível (é uma pasta): desligada, sem lançar', async () => {
    const { dir } = await settings();
    const file = path.join(dir, 'pasta.json');
    await fs.mkdir(file);
    const s = new GithubCiSettings(file, () => {});
    expect(await s.enabled('p')).toBe(false);
  });

  it('gravação que falha: o erro sobe e a marca não vale', async () => {
    const { dir } = await settings();
    // O pai do arquivo é um arquivo comum: criar a pasta falha.
    const blocker = path.join(dir, 'arquivo');
    await fs.writeFile(blocker, 'x');
    const s = new GithubCiSettings(path.join(blocker, 'github-ci.json'), () => {});
    await expect(s.set('p', true)).rejects.toThrow();
    expect(await s.enabled('p')).toBe(false);
  });
});

describe('GithubCiInput', () => {
  it('só `enabled` booleano, sem campo a mais', () => {
    expect(GithubCiInput.safeParse({ enabled: true }).success).toBe(true);
    expect(GithubCiInput.safeParse({ enabled: 'true' }).success).toBe(false);
    expect(GithubCiInput.safeParse({}).success).toBe(false);
    expect(GithubCiInput.safeParse({ enabled: true, branch: 'main' }).success).toBe(false);
  });
});

describe('quem grava a marca', () => {
  it('a ficha nega ao agente editar o arquivo da marca e o estado do push (só o Club grava)', () => {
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
