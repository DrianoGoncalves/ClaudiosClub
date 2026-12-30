import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_GH_CONFIG_DIR, agentGitEnv } from '../server/auth';

// f-a6adc1: o terminal do agente nasce sem a credencial do dono. A prova é o `git credential fill` contra um helper FALSO (um script que devolve uma senha
// de mentira): sem o ambiente do agente o helper responde; com ele, não. Nenhum token real entra no teste, e o git não toca a rede.

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'agent-env-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Um repo com um helper de credencial falso na config local (o helper responde `password=` ao `get`). */
function repoWithFakeHelper(): string {
  const dir = tmp();
  const helper = path.join(dir, 'helper.mjs').replace(/\\/g, '/');
  writeFileSync(helper, "if (process.argv[2] === 'get') process.stdout.write('username=dono\\npassword=SENHA-DE-MENTIRA\\n');\n");
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'config', 'credential.helper', `!node "${helper}"`]);
  return dir;
}

// Só booleanos saem daqui: se o helper do sistema responder, a senha do dono NÃO pode ir para o log do teste (é o que o `expect` imprimiria).
const fill = (dir: string, env: NodeJS.ProcessEnv) => {
  const r = spawnSync('git', ['credential', 'fill'], { cwd: dir, env, input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', timeout: 30_000 });
  return { senha: /^password=/m.test(r.stdout ?? ''), falhou: r.status !== 0 };
};

describe('ambiente do agente: sem a credencial do dono (f-a6adc1)', () => {
  it('a prova: o helper responde no ambiente isolado e não responde no do agente', () => {
    const repo = repoWithFakeHelper();
    // Isolado: sem a config do sistema nem a global, então o único helper é o falso.
    const nulo = path.join(tmp(), 'vazio.gitconfig');
    writeFileSync(nulo, '');
    const isolado = fill(repo, { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nulo, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
    expect(isolado.senha).toBe(true);
    // O do agente: o helper do sistema (Git Credential Manager) também é zerado pelo `credential.helper=` vazio.
    const agent = fill(repo, agentGitEnv({ ...process.env }));
    expect(agent.senha).toBe(false);
    expect(agent.falhou).toBe(true);
  });

  it('tira os tokens e o que troca a credencial ou o SSH; o resto do ambiente segue', () => {
    const out = agentGitEnv({
      PATH: '/bin',
      GH_TOKEN: 'x',
      GITHUB_TOKEN: 'x',
      GIT_SSH_COMMAND: 'x',
      GIT_ASKPASS: 'x',
      GCM_X: 'x',
      GIT_CONFIG_COUNT: '9',
      MYCO_PROJECT: 'p',
    });
    expect(out.PATH).toBe('/bin');
    expect(out.MYCO_PROJECT).toBe('p');
    expect(out.GH_TOKEN).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.GIT_SSH_COMMAND).toBeUndefined();
    expect(out.GIT_ASKPASS).toBeUndefined();
    expect(out.GCM_X).toBeUndefined();
    expect(out.GIT_CONFIG_COUNT).toBe('3');
  });

  it('aponta o gh para uma pasta de config que não existe (sem o login do dono)', () => {
    const out = agentGitEnv({ GH_CONFIG_DIR: '/do/dono' });
    expect(out.GH_CONFIG_DIR).toBe(AGENT_GH_CONFIG_DIR);
    expect(AGENT_GH_CONFIG_DIR).not.toBe('/do/dono');
  });

  it('com a chave de publicar (t-f0c4af): a credencial fica (token, helper, login do gh, SSH) e os prompts seguem desligados; sem a chave, como antes', () => {
    const env = { PATH: '/bin', GH_TOKEN: 'x', GITHUB_TOKEN: 'y', GH_CONFIG_DIR: '/do/dono', GIT_SSH_COMMAND: 'ssh -i k', GIT_ASKPASS: 'a', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: 'manager' };
    const out = agentGitEnv(env, { publish: true });
    expect(out).toMatchObject({ PATH: '/bin', GH_TOKEN: 'x', GITHUB_TOKEN: 'y', GH_CONFIG_DIR: '/do/dono', GIT_SSH_COMMAND: 'ssh -i k', GIT_ASKPASS: 'a', GIT_CONFIG_COUNT: '1', GIT_CONFIG_VALUE_0: 'manager' });
    expect(out).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' });
    // O positivo: sem a chave (ou `publish: false`) o mesmo ambiente perde tudo isso.
    for (const o of [undefined, { publish: false }]) {
      const sem = agentGitEnv(env, o);
      expect(sem.GH_TOKEN).toBeUndefined();
      expect(sem.GH_CONFIG_DIR).toBe(AGENT_GH_CONFIG_DIR);
      expect(sem.GIT_CONFIG_COUNT).toBe('3');
    }
  });

  it('com a chave, o helper de credencial do dono responde (a prova do primeiro teste, ao contrário)', () => {
    const repo = repoWithFakeHelper();
    const nulo = path.join(tmp(), 'vazio.gitconfig');
    writeFileSync(nulo, '');
    const base = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nulo };
    expect(fill(repo, agentGitEnv(base, { publish: true })).senha).toBe(true);
    expect(fill(repo, agentGitEnv(base)).senha).toBe(false);
  });

  it('o SSH do GitHub vira HTTPS (insteadOf): o git não usa a chave do dono nesse remoto', () => {
    const cwd = tmp();
    const env = agentGitEnv({ ...process.env });
    const scp = execFileSync('git', ['ls-remote', '--get-url', 'git@github.com:o/r.git'], { cwd, env, encoding: 'utf8' }).trim();
    expect(scp).toBe('https://github.com/o/r.git');
    const url = execFileSync('git', ['ls-remote', '--get-url', 'ssh://git@github.com/o/r.git'], { cwd, env, encoding: 'utf8' }).trim();
    expect(url).toBe('https://github.com/o/r.git');
  });
});
