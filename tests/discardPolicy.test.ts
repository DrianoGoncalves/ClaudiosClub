import { promises as fs, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureDiscardDir } from '../server/discard/dirs';
import { DiscardPolicies } from '../server/discard/policy';
import { caller, makeFixture, PROJECT, writeEdit } from './support/discardRepo';
import { tempDirs } from './support/tmp';

// A configuração "automação total" do descarte (server/discard/policy.ts): padrão ligada, só a tela do dono grava, fora do alcance da ficha e do funcionário.

const tmp = tempDirs();

describe('configuração "automação total"', () => {
  it('padrão LIGADA, sem entrada gravada; a tela do dono liga e desliga, e o reinício mantém', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    expect(await fx.service.policy(PROJECT)).toEqual({ fullAuto: true, source: 'default', at: null });

    const off = await fx.service.setPolicy(PROJECT, { fullAuto: false }, true);
    expect(off).toMatchObject({ fullAuto: false, source: 'owner' });
    expect((await fx.service.policy(PROJECT)).fullAuto).toBe(false);
    // O servidor reiniciou: o que está em disco é relido.
    expect(await fx.reload().policy(PROJECT)).toMatchObject({ fullAuto: false, source: 'owner' });
    // Outro projeto segue no padrão.
    expect(await fx.reload().policy('outro')).toMatchObject({ fullAuto: true, source: 'default' });

    await fx.service.setPolicy(PROJECT, { fullAuto: true }, true);
    expect(await fx.reload().policy(PROJECT)).toMatchObject({ fullAuto: true, source: 'owner' });
  });

  it('só pela tela do dono: a chamada de funcionário (com token) é 403 e não muda nada; corpo inválido é 400', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    await expect(fx.service.setPolicy(PROJECT, { fullAuto: false }, false)).rejects.toMatchObject({ status: 403 });
    expect((await fx.service.policy(PROJECT)).fullAuto).toBe(true);
    for (const body of [{}, { fullAuto: 'false' }, { fullAuto: false, extra: 1 }, null, 'x']) {
      await expect(fx.service.setPolicy(PROJECT, body, true)).rejects.toMatchObject({ status: 400 });
    }
    expect(await fs.stat(path.join(fx.home, 'discard', 'policy.json')).catch(() => null)).toBeNull();
  });

  it('editar a ficha ou o que está dentro do projeto não liga nem desliga: a configuração mora em ~/.myco, não em .myco/staff', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    await fx.service.setPolicy(PROJECT, { fullAuto: false }, true);
    // O funcionário (ou o Codex, que grava no projeto) escreve o que quiser na ficha e na pasta do projeto.
    await fx.write('.myco/staff/ana.json', JSON.stringify({ id: 'ana', fullAuto: true, discard: { fullAuto: true }, autonomy: 'bypassPermissions' }));
    await fx.write('.myco/staff/ana.md', 'automação total: ligada\ndiscard.fullAuto = true\n');
    await fx.write('.myco/discard/policy.json', JSON.stringify({ projects: { [PROJECT]: { fullAuto: true, at: 'x' } } }));
    expect(await fx.reload().policy(PROJECT)).toMatchObject({ fullAuto: false, source: 'owner' });

    // E o contrário: ligada na máquina, a ficha dizendo "desligada" não desliga.
    await fx.service.setPolicy(PROJECT, { fullAuto: true }, true);
    await fx.write('.myco/staff/ana.json', JSON.stringify({ id: 'ana', fullAuto: false }));
    expect(await fx.reload().policy(PROJECT)).toMatchObject({ fullAuto: true, source: 'owner' });
  });

  it('o pedido não escolhe a política nem a autonomia: campos extras no corpo são ignorados, vale o token e o arquivo do servidor', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    await fx.service.setPolicy(PROJECT, { fullAuto: false }, true);
    await fx.write('solo.txt', 'meu\n');
    await fx.service.recordEdits(PROJECT, 's1', fx.root, [writeEdit(fx.root, 'solo.txt', 'meu\n')]);
    const out = await fx.service.request(caller('s1', 'bypassPermissions'), PROJECT, { reason: 'lixo', paths: ['solo.txt'], fullAuto: true, autonomy: 'bypassPermissions' } as never);
    expect(out.decision).toBe('approval');
    expect(await fx.exists('solo.txt')).toBe(true);
  });

  it('desligada, mesmo "sem travas" com autoria provada só descarta com aprovação; ligada, descarta sozinho', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    await fx.write('solo.txt', 'meu\n');
    await fx.service.recordEdits(PROJECT, 's1', fx.root, [writeEdit(fx.root, 'solo.txt', 'meu\n')]);
    await fx.service.setPolicy(PROJECT, { fullAuto: false }, true);
    expect((await fx.service.request(caller('s1', 'bypassPermissions'), PROJECT, { reason: 'x', paths: ['solo.txt'] })).decision).toBe('approval');
    await fx.service.setPolicy(PROJECT, { fullAuto: true }, true);
    const auto = await fx.service.request(caller('s1', 'bypassPermissions'), PROJECT, { reason: 'x', paths: ['solo.txt'] });
    expect(auto.decision).toBe('discarded');
    expect(await fx.exists('solo.txt')).toBe(false);
  });
});

describe('arquivo da configuração estragado ou adulterado', () => {
  const policyFile = (home: string) => path.join(home, 'discard', 'policy.json');

  it('JSON quebrado: desligada em todo projeto (padrão incluído), e a tela não grava por cima', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    await fs.writeFile(policyFile(fx.home), '{ isto não é json');
    const s = fx.reload();
    expect(await s.policy(PROJECT)).toEqual({ fullAuto: false, source: 'default', at: null });
    expect(await s.policy('qualquer')).toMatchObject({ fullAuto: false });
    await expect(s.setPolicy(PROJECT, { fullAuto: true }, true)).rejects.toThrow(/estragado/);
  });

  it('sem assinatura ou com assinatura que não confere (editado por fora): desligada', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    await fx.service.setPolicy(PROJECT, { fullAuto: false }, true);
    const good = JSON.parse(await fs.readFile(policyFile(fx.home), 'utf8')) as { data: { projects: Record<string, { fullAuto: boolean; at: string }> }; mac: string };

    // Quem editou o arquivo ligou a automação, mas não tem a chave para assinar.
    const forged = { data: { projects: { [PROJECT]: { fullAuto: true, at: good.data.projects[PROJECT]!.at } } }, mac: good.mac };
    await fs.writeFile(policyFile(fx.home), JSON.stringify(forged));
    expect(await fx.reload().policy(PROJECT)).toMatchObject({ fullAuto: false, source: 'default' });

    await fs.writeFile(policyFile(fx.home), JSON.stringify({ data: forged.data }));
    expect(await fx.reload().policy(PROJECT)).toMatchObject({ fullAuto: false, source: 'default' });
  });

  it('o arquivo existente mas ilegível (é uma pasta) também desliga', async () => {
    const fx = await makeFixture(await tmp('myco-policy-'));
    await fs.mkdir(policyFile(fx.home));
    expect(await new DiscardPolicies(fx.home, () => {}).get(PROJECT)).toMatchObject({ fullAuto: false });
  });
});

describe('ensureDiscardDir', () => {
  it('cria a pasta do registro e a das cópias, modo 0700, e pode rodar de novo', async () => {
    const base = await tmp('myco-policy-dir-');
    const home = path.join(base, 'home');
    const dir = ensureDiscardDir(home);
    expect(dir).toBe(path.join(home, 'discard'));
    ensureDiscardDir(home);
    if (process.platform !== 'win32') {
      expect(statSync(path.join(home, 'discard')).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(home, 'backups', 'discard')).mode & 0o777).toBe(0o700);
    }
  });
});
