import { describe, expect, it } from 'vitest';
import type { StaffProfile } from '../shared/model';
import type { FichaContext } from '../server/staff/ficha';
import { renderFicha, secretDenyRules, systemPrompt } from '../server/staff/ficha';
import { GUARD_HOOK_FILES, staffSettings } from '../server/staff/launch';
import { LOCAL_EXEC_FILE } from '../server/localExecPolicy';

// A política de execução local na ficha e no terminal: o --disallowedTools (Claude), o prompt (os dois motores), o hook registrado só com a
// política ligada, e a ssh fixa sempre. A ficha .md (renderFicha) não leva a política: ela muda sem ser da ficha e não deve sujar o git.

const profile = { id: 'ada', name: 'Ada', role: 'Dev back-end', projectId: 'proj-learnote', servers: [], agents: [], skills: [], knowledge: [], rules: [] } as unknown as StaffProfile;
const ctx = {
  company: 'Claudio’s Club',
  projectName: 'learnote',
  projectPath: '/proj/learnote',
  managerNames: [],
  fichaPath: '.myco/staff/ada.md',
  memoryPath: '.myco/staff/ada.memory.md',
  mycoUrl: 'http://127.0.0.1:4848',
} as unknown as FichaContext;

describe('--disallowedTools (Claude)', () => {
  it('com a política ligada: os programas de contêiner entram nos dois shells, com o prefixo', () => {
    const rules = secretDenyRules(profile, [], [], false, ['docker', 'podman']);
    expect(rules).toEqual(expect.arrayContaining(['Bash(docker:*)', 'PowerShell(docker:*)', 'Bash(podman:*)', 'PowerShell(podman:*)']));
  });

  it('desligada (sem lista): nenhum contêiner negado pela política', () => {
    const rules = secretDenyRules(profile, [], [], false, []);
    expect(rules.some((r) => /^(Bash|PowerShell)\((docker|podman):\*\)$/.test(r))).toBe(false);
  });

  it('sem servidor e com servidor, a política vale do mesmo jeito', () => {
    const withServers = { ...profile, servers: ['vps'] } as unknown as StaffProfile;
    expect(secretDenyRules(withServers, [], [], false, ['docker'])).toContain('Bash(docker:*)');
  });

  it('ssh continua negado, com ou sem a política', () => {
    for (const list of [[], ['docker']]) {
      const rules = secretDenyRules(profile, [], [], false, list);
      expect(rules).toEqual(expect.arrayContaining(['Bash(ssh:*)', 'PowerShell(ssh:*)']));
    }
  });

  it('o arquivo da política é negado para escrita sempre (o funcionário não a desliga)', () => {
    const rules = secretDenyRules(profile);
    expect(rules.some((r) => r.startsWith('Edit(') && r.endsWith('local-exec-policies.json)'))).toBe(true);
    expect(rules.some((r) => r.startsWith('Write(') && r.endsWith('local-exec-policies.json)'))).toBe(true);
    expect(LOCAL_EXEC_FILE.endsWith('local-exec-policies.json')).toBe(true);
  });
});

describe('prompt (os dois motores leem systemPrompt)', () => {
  it('com a política: a linha com a lista vai ao prompt', () => {
    const prompt = systemPrompt(profile, { ...ctx, localExec: { commands: ['docker', 'podman'] } }, 'FICHA');
    expect(prompt).toContain('não rode localmente `docker`, `podman`');
    expect(prompt).toContain('mcp__myco-ssh__ssh_*');
  });

  it('sem a política: nenhuma linha da regra', () => {
    expect(systemPrompt(profile, ctx, 'FICHA')).not.toContain('staging remoto');
  });

  it('a ficha .md (renderFicha) não leva a política, mesmo ligada', () => {
    expect(renderFicha(profile, { ...ctx, localExec: { commands: ['docker'] } })).not.toContain('staging remoto');
  });
});

describe('hook de terminal (Claude)', () => {
  const localHook = (s: ReturnType<typeof staffSettings>) => (s.hooks.PreToolUse as Array<{ hooks: Array<{ args?: string[] }> }>).some((g) => g.hooks.some((h) => h.args?.some((a) => a.endsWith('local-exec-guard.mjs'))));
  const remoteHook = (s: ReturnType<typeof staffSettings>) => (s.hooks.PreToolUse as Array<{ hooks: Array<{ args?: string[] }> }>).some((g) => g.hooks.some((h) => h.args?.some((a) => a.endsWith('remote-guard.mjs'))));

  it('ligada: o hook de execução local entra com o arquivo da política e o id do projeto', () => {
    const s = staffSettings(undefined, undefined, { localExec: { file: '/x/local-exec-policies.json', projectId: 'proj-learnote' } });
    const group = (s.hooks.PreToolUse as Array<{ matcher: string; hooks: Array<{ args?: string[]; onFailure?: string }> }>).find((g) => g.hooks.some((h) => h.args?.some((a) => a.endsWith('local-exec-guard.mjs'))));
    expect(group?.matcher).toBe('Bash|PowerShell');
    expect(group?.hooks[0]?.args?.slice(1)).toEqual(['/x/local-exec-policies.json', 'proj-learnote']);
    expect(group?.hooks[0]?.onFailure).toBe('block');
  });

  it('desligada: sem o hook de execução local; o de ssh segue', () => {
    const s = staffSettings(undefined, undefined, {});
    expect(localHook(s)).toBe(false);
    expect(remoteHook(s)).toBe(true);
  });

  it('o hook de execução local vai para a pasta da conversa (a sandbox não edita)', () => {
    expect(GUARD_HOOK_FILES).toContain('local-exec-guard.mjs');
  });
});
