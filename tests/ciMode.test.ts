import { describe, expect, it } from 'vitest';
import { pushAllowed, resolveCiMode, type CiModeDeps } from '../server/ciMode';

// O modo de teste de cada projeto (server/ciMode.ts): CI do GitHub por padrão com origin no GitHub e workflow; local com testarLocal, sem GitHub, sem workflow, branch protegido ou
// no estado temporário de quando o CI não pôde rodar. Tudo com dependências falsas.

function deps(over: Partial<CiModeDeps> & { flags?: Partial<typeof base> } = {}) {
  const flags = { ...base, ...over.flags };
  const d: CiModeDeps = {
    testarLocal: async () => flags.testarLocal,
    projectPath: async () => (flags.dir ? '/proj' : null),
    repoOf: async () => (flags.github ? { owner: 'o', repo: 'r' } : null),
    hasWorkflow: async () => flags.workflow,
    currentBranch: async () => flags.branch,
    defaultBranch: async () => flags.defBranch,
    temporary: async () => flags.temporary,
    ...over,
  };
  return d;
}
const base = {
  testarLocal: false,
  dir: true,
  github: true,
  workflow: true,
  branch: 'release/1.5.0' as string | null,
  defBranch: 'main' as string | null,
  temporary: null as { reason: string; since: string } | null,
};

describe('resolveCiMode', () => {
  it('GitHub + workflow, sem testarLocal, branch comum: CI (o padrão, sem marca nenhuma)', async () => {
    expect(await resolveCiMode('p', deps())).toEqual({ mode: 'ci' });
  });

  it('testarLocal gravado: local, mesmo com CI', async () => {
    expect(await resolveCiMode('p', deps({ flags: { testarLocal: true } }))).toMatchObject({ mode: 'local', why: 'testarLocal' });
  });

  it('sem origin no GitHub, ou sem workflow: local automático, sem o dono marcar nada', async () => {
    expect(await resolveCiMode('p', deps({ flags: { github: false } }))).toMatchObject({ mode: 'local', why: 'sem-github' });
    expect(await resolveCiMode('p', deps({ flags: { workflow: false } }))).toMatchObject({ mode: 'local', why: 'sem-workflow' });
    expect(await resolveCiMode('p', deps({ flags: { dir: false } }))).toMatchObject({ mode: 'local', why: 'sem-workflow' });
  });

  it.each(['main', 'master', 'MAIN', 'develop'])('branch atual protegido (%s, com develop como padrão do origin): local, porque o Club nunca empurra nele', async (branch) => {
    expect(await resolveCiMode('p', deps({ flags: { branch, defBranch: 'develop' } }))).toMatchObject({ mode: 'local', why: 'branch-protegido', reason: expect.stringContaining(branch) });
  });

  it('HEAD destacado: local', async () => {
    expect(await resolveCiMode('p', deps({ flags: { branch: null } }))).toMatchObject({ mode: 'local', why: 'branch-protegido' });
  });

  it('branch padrão do origin desconhecido (sem origin/HEAD): local, porque o branch atual pode ser ele (falha fechada), e o motivo diz como resolver', async () => {
    expect(await resolveCiMode('p', deps({ flags: { branch: 'develop', defBranch: null } }))).toMatchObject({ mode: 'local', why: 'branch-protegido', reason: expect.stringContaining('git remote set-head origin --auto') });
    expect(await pushAllowed('p', deps({ flags: { defBranch: null } }))).toBe(false);
  });

  it('o CI não pôde rodar (temporário): local com o motivo e desde quando; testarLocal tem precedência', async () => {
    const temporary = { reason: 'o CI de x não terminou em 30 minutos', since: '2026-12-11T10:00:00.000Z' };
    expect(await resolveCiMode('p', deps({ flags: { temporary } }))).toEqual({ mode: 'local', why: 'temporario', reason: `testes locais temporários: ${temporary.reason}`, since: temporary.since });
    expect(await resolveCiMode('p', deps({ flags: { temporary, testarLocal: true } }))).toMatchObject({ why: 'testarLocal' });
  });

  it('dependência que lança: local, nunca erro', async () => {
    const boom = async (): Promise<never> => {
      throw new Error('boom');
    };
    expect((await resolveCiMode('p', deps({ repoOf: boom }))).mode).toBe('local');
    expect((await resolveCiMode('p', deps({ hasWorkflow: boom }))).mode).toBe('local');
    expect((await resolveCiMode('p', deps({ testarLocal: boom }))).mode).toBe('local');
  });
});

describe('pushAllowed', () => {
  it('as condições do CI, menos o temporário: no temporário o push continua (o primeiro resultado do CI o tira)', async () => {
    expect(await pushAllowed('p', deps())).toBe(true);
    expect(await pushAllowed('p', deps({ flags: { temporary: { reason: 'x', since: 'y' } } }))).toBe(true);
    expect(await pushAllowed('p', deps({ flags: { testarLocal: true } }))).toBe(false);
    expect(await pushAllowed('p', deps({ flags: { branch: 'main' } }))).toBe(false);
    expect(await pushAllowed('p', deps({ flags: { workflow: false } }))).toBe(false);
  });
});
