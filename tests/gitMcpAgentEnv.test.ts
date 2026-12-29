import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentGitEnv } from '../server/auth';
import { createSafeTools, safeEnv } from '../server/staff/gitSafe';

// f-a6adc1: o MCP de git (myco-git) é a única porta de push e roda com o ambiente do agente como pai. O ambiente do agente sem a credencial não pode
// quebrar o push do MCP: o MCP monta o dele pela lista de permitidos (gitSafe.ts), que não traz GIT_* nem GH_*. A prova é um push de verdade para um
// remoto local (sem rede, sem credencial real) feito com o ambiente restrito do agente como pai.

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'mcp-agent-env-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=teste', '-c', 'user.email=teste@teste', ...args], { cwd, encoding: 'utf8' }).trim();

describe('MCP de git com o ambiente restrito do agente como pai (f-a6adc1)', () => {
  it('o push do MCP segue: o ambiente dele sai sem o reset do agente e o commit chega ao remoto', async () => {
    const base = tmp();
    const remote = path.join(base, 'remoto.git');
    const work = path.join(base, 'trabalho');
    const hooks = tmp();
    git(base, ['init', '-q', '--bare', remote]);
    git(base, ['init', '-q', work]);
    writeFileSync(path.join(work, 'a.txt'), 'x\n');
    git(work, ['add', 'a.txt']);
    git(work, ['commit', '-q', '-m', 'inicial']);
    git(work, ['remote', 'add', 'origin', remote]);

    const agentParent = agentGitEnv({ ...process.env, GH_TOKEN: 'nao-e-token' });
    const mcpEnv = safeEnv({ parentEnv: agentParent, allowProtocols: 'file' });
    expect(mcpEnv.GIT_CONFIG_COUNT).toBeUndefined();
    expect(mcpEnv.GH_TOKEN).toBeUndefined();

    const t = createSafeTools({ hooksDir: hooks, parentEnv: agentParent, allowProtocols: 'file' });
    await t.git(work, ['push', 'origin', 'HEAD:refs/heads/feature/mcp-ok']);
    const head = git(work, ['rev-parse', 'HEAD']);
    expect(git(remote, ['rev-parse', 'refs/heads/feature/mcp-ok'])).toBe(head);
  });
});
