import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { guard } from '../scripts/hooks/git-guard-lib.mjs';

// t-4061e1: publicar no GitHub é do MCP myco-git (trava de .github/). O terminal dos agentes não empurra, não chama o gh que escreve ou mostra o
// token, e não mexe nas refs remotas (a trava do MCP lê delas). Vale em qualquer repositório (ou fora dele) e nos dois motores (o hook é o mesmo).
// Cada negativo tem um positivo perto (o padrão da casa: sem o positivo, o negativo não prova nada).

const hook = fileURLToPath(new URL('../scripts/hooks/git-guard.mjs', import.meta.url));
const here = process.cwd();
const verdict = (command: string, tool = 'Bash', dir = here) => guard({ tool_name: tool, tool_input: { command }, cwd: dir }, undefined);
const decision = (command: string, tool = 'Bash', dir = here) => verdict(command, tool, dir)?.hookSpecificOutput.permissionDecision ?? null;
const reason = (command: string, tool = 'Bash', dir = here) => verdict(command, tool, dir)?.hookSpecificOutput.permissionDecisionReason ?? '';
const TOOLS = ['Bash', 'PowerShell'];

describe('git-guard: push e send-pack são do MCP (qualquer forma, nas duas ferramentas)', () => {
  const PUSH = [
    'git push', 'git push origin main', 'git push --force', 'git push --dry-run', 'git push --tags', 'git.exe push origin x',
    'git -C sub push', 'git --no-pager push', 'git -c core.x=1 push', 'git --git-dir=.git push', 'git send-pack origin',
    'git -c alias.p=push p', 'env GIT_TERMINAL_PROMPT=0 git push', 'git status; git push', '& git push', 'cmd /c git push',
    'bash -c "git push origin x"', 'powershell -Command "git push"', 'Start-Process git -ArgumentList push',
    'git subtree push --prefix x origin main', 'git subtree push --prefix=x . x', 'git -C sub subtree push --prefix x origin y',
  ];

  it.each(PUSH)('%s: deny, nas duas ferramentas', (command) => {
    for (const tool of TOOLS) {
      expect(decision(command, tool), `${tool}: ${command}`).toBe('deny');
      expect(reason(command, tool)).toMatch(/^\[MyCo\] Barrado: "git (push|send-pack|subtree push)/);
      expect(reason(command, tool)).toContain('push e PR só pelo MCP myco-git (git_push / git_pr_criar)');
    }
  });

  it('vale fora do checkout principal e fora de repositório: barra', () => {
    expect(decision('git push origin x', 'Bash', os.tmpdir())).toBe('deny');
    expect(decision('git -C /tmp push', 'Bash', here)).toBe('deny');
  });

  it('o que não empurra passa: git status, log, texto que menciona push', () => {
    for (const command of ['git status', 'git log --grep=push', 'git log --format=push', 'git commit -m "push"', 'echo "git push"', 'git subtree split --prefix x']) {
      expect(verdict(command), command).toBeNull();
    }
  });
});

describe('gh: escreve no GitHub ou mostra o token: barrado; leitura passa', () => {
  const GH_WRITE = [
    'gh pr create', 'gh pr merge 3', 'gh pr close 3', 'gh release create v1', 'gh workflow run ci.yml', 'gh issue create', 'gh secret set X',
    'gh api -X POST repos/o/r/issues', 'gh api --method PUT repos/x', 'gh api -XPATCH repos/x', 'gh api -X DELETE repos/x', 'gh api repos/x -f a=b',
    'gh api repos/x -F a=1', 'gh api repos/x --input body.json', 'gh api --method=post repos/x',
    'gh auth token', 'gh auth status -t', 'gh auth status --show-token', 'gh.exe pr merge 1', 'powershell -c "gh pr create"',
    'Start-Process gh -ArgumentList "pr","merge"',
  ];

  it.each(GH_WRITE)('%s: deny, nas duas ferramentas', (command) => {
    for (const tool of TOOLS) {
      expect(decision(command, tool), `${tool}: ${command}`).toBe('deny');
      expect(reason(command, tool)).toMatch(/^\[MyCo\] Barrado: "gh /);
      expect(reason(command, tool)).toContain('push e PR só pelo MCP myco-git (git_push / git_pr_criar)');
    }
  });

  const GH_READ = [
    'gh run list', 'gh run view 1 --log', 'gh run list -L 5 -w ci.yml', 'gh pr view 3', 'gh pr list --state open --json number,title', 'gh pr checks 3',
    'gh pr diff 3', 'gh issue list', 'gh release list', 'gh repo view', 'gh workflow list', 'gh workflow view ci.yml', 'gh auth status',
    'gh api repos/x/y', 'gh api -X GET repos/x -f a=b', 'gh api --method GET repos/x', 'gh --version',
  ];

  it.each(GH_READ)('%s: passa', (command) => {
    expect(verdict(command), command).toBeNull();
  });
});

describe('refs remotas e configuração de remoto: o terminal não escreve (e o git não as forja)', () => {
  const REFS = [
    'git update-ref refs/remotes/origin/main HEAD', 'git update-ref -d refs/remotes/origin/main', 'echo abc | git update-ref --stdin',
    'git symbolic-ref refs/remotes/origin/HEAD refs/heads/main', 'git branch -r -d origin/x', 'git branch -rD origin/x',
    'git branch --remotes --delete origin/x', 'git fetch . HEAD:refs/remotes/origin/x', 'git fetch evil HEAD:refs/remotes/origin/x',
    'git remote set-url origin https://x', 'git remote add evil ../x', 'git remote set-head origin -a', 'git remote rm evil',
    'git config remote.origin.url /tmp/x', 'git config --unset remote.origin.url', 'git config url.https://x.insteadOf origin',
    'git -c url.x.insteadOf=a status', 'git -c remote.origin.url=/x fetch origin',
  ];

  it.each(REFS)('%s: deny', (command) => {
    expect(decision(command)).toBe('deny');
    expect(reason(command)).toMatch(/^\[MyCo\] Barrado: "git /);
    expect(reason(command)).toContain('as refs remotas e a configuração de remoto são do Claudio’s Club');
  });

  const OK = [
    'git update-ref refs/heads/x HEAD', 'git symbolic-ref HEAD', 'git branch -r', 'git branch -d x', 'git branch -f x HEAD',
    'git remote -v', 'git config remote.origin.url', 'git config --get remote.origin.url', 'git fetch origin',
    'git fetch origin +refs/heads/a:refs/remotes/origin/a', 'git fetch --all',
  ];

  it.each(OK)('%s: passa', (command) => {
    expect(verdict(command), command).toBeNull();
  });
});

// f-a6adc1: a credencial do dono não sai pelo terminal. `git credential` devolve o token em texto (medido: com o helper do Windows, fill devolveu senha);
// os binários com hífen são `git <sub>`; e a variável que troca a credencial ou o SSH do git/gh não entra na linha de git ou gh. Cada negativo tem um positivo.
describe('credencial do git e do gh: não sai pelo terminal (f-a6adc1)', () => {
  const CRED = [
    'git credential fill', 'printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill', 'git credential approve', 'git credential reject',
    'git credential-manager get', 'git-credential-manager get', 'git-credential-manager-core get', 'git -C sub credential fill',
    'git-push origin x', 'git-send-pack origin', 'git-receive-pack x', 'git-subtree push --prefix x origin main', 'git-subtree push --prefix=x . x',
    'gh auth token',
  ];

  it.each(CRED)('%s: deny, nas duas ferramentas', (command) => {
    for (const tool of TOOLS) {
      expect(decision(command, tool), `${tool}: ${command}`).toBe('deny');
      expect(reason(command, tool)).toMatch(/^\[MyCo\] Barrado: "(git|gh) /);
    }
  });

  it('a recusa de credencial diz que o token não sai pelo terminal, e a de hífen diz que é push (mesma regra do `git <sub>`)', () => {
    expect(reason('git credential fill')).toContain('a credencial do Git e do gh é do dono e não sai pelo terminal dos agentes');
    expect(reason('git-push origin x')).toContain('push e PR só pelo MCP myco-git');
  });

  const ENV = [
    'GIT_SSH_COMMAND=x git fetch origin', 'env GIT_ASKPASS=x git fetch origin', 'GIT_CONFIG_COUNT=1 git ls-remote origin', 'GH_TOKEN=x gh run list',
    'GITHUB_TOKEN=x gh api repos/x/y', 'GCM_INTERACTIVE=always git status', '$env:GIT_SSH_COMMAND="x"; git fetch origin', '$env:GH_TOKEN="x"; gh run list',
  ];

  it.each(ENV)('%s: deny (variável de credencial na mesma linha de git ou gh)', (command) => {
    for (const tool of TOOLS) {
      expect(decision(command, tool), `${tool}: ${command}`).toBe('deny');
      expect(reason(command, tool)).toContain('com variável de credencial');
    }
  });

  it('o que não traz credencial passa: git fetch origin, gh de leitura, e o texto que cita o nome', () => {
    for (const command of ['git fetch origin', 'git status', 'gh run list', 'echo credential', 'echo "GH_TOKEN"', 'git log --grep=credential']) {
      expect(verdict(command), command).toBeNull();
    }
  });

  it('alias gravado antes (git config alias.pp push, em outra linha) e chamado depois: deny, nas duas ferramentas', () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'alias-guard-'));
    try {
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, 'config', 'alias.pp', 'push']);
      for (const tool of TOOLS) {
        expect(decision('git pp origin HEAD', tool, repo), tool).toBe('deny');
        expect(decision('git -c alias.zz=push zz origin HEAD', tool, repo), tool).toBe('deny');
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('a recusa do remoto não manda rodar git fetch origin (o agente não tem a credencial de rede)', () => {
    const r = reason('git update-ref refs/remotes/origin/main HEAD');
    expect(r).toContain('o terminal do agente não tem a credencial de rede');
    expect(r).not.toContain('git fetch origin');
  });
});

// R1 (reprovação 1 do f-a6adc1): o reset do helper vem por GIT_CONFIG_COUNT, e o `-c`/`--config-env`/`git config` da linha religa o helper do dono depois dele.
// O trace (GIT_TRACE*, GIT_CURL_VERBOSE) imprime o cabeçalho Authorization. Cada negativo tem um positivo perto.
describe('R1: a linha não religa o helper de credencial nem liga o trace do git (f-a6adc1)', () => {
  const RELIGA = [
    'git -c credential.helper=manager ls-remote https://github.com/x/nao-existe',
    'git -c credential.helper=manager -c \'credential.helper=!f(){ cat > t.txt; }; f\' ls-remote https://github.com/x/y',
    'git --config-env=credential.helper=X fetch origin', 'git --config-env credential.helper=X fetch origin',
    'git config credential.helper manager', 'git config --global credential.helper manager', 'git config --local credential.helper store',
    'git -C sub config --system credential.helper manager',
    'GIT_TRACE_CURL=1 GIT_TRACE_REDACT=0 git -c credential.helper=manager ls-remote https://github.com/x/y',
    'GIT_TRACE_REDACT=0 git ls-remote https://github.com/x/y', 'GIT_CURL_VERBOSE=1 git fetch origin', 'GIT_TRACE=1 git status',
    '$env:GIT_TRACE_REDACT=0; git ls-remote origin', '$env:GIT_TRACE_CURL=1; git -c credential.helper=manager ls-remote origin',
  ];

  it.each(RELIGA)('%s: deny, nas duas ferramentas', (command) => {
    for (const tool of TOOLS) {
      expect(decision(command, tool), `${tool}: ${command}`).toBe('deny');
      expect(reason(command, tool)).toMatch(/^\[MyCo\] Barrado: "git /);
    }
  });

  it('o que não mexe no helper nem no trace passa: config de leitura, -c de outra chave, gh de leitura', () => {
    for (const command of ['git config --get user.name', 'git -c user.name=x status', 'git --config-env=user.name=X status', 'gh run list', 'git status']) {
      expect(verdict(command), command).toBeNull();
    }
  });
});

// f-775f74 (smoke do Tupac em 29/12): o helper volta por include.path (arquivo com [credential]), por alias gravado com credencial ou include,
// e por `git config --edit`. Cada negativo tem um positivo perto (leitura de config e -c de outra chave passam).
describe('f-775f74: include, alias com credencial e config --edit não religam o helper', () => {
  const RELIGA = [
    'git -c include.path=/tmp/cred.cfg ls-remote https://github.com/x/y', 'git --config-env=include.path=X status', 'git --config-env include.path=X status',
    'git -c includeIf.gitdir:/x/.path=/tmp/cred.cfg status', 'git config include.path /tmp/cred.cfg', 'git config --global include.path /tmp/cred.cfg',
    'git config --global includeIf.gitdir:/x/.path /tmp/cred.cfg', 'git config --unset include.path', 'git config --add include.path /tmp/cred.cfg',
    'git config --edit', 'git config -e', 'git config --global --edit', 'git config -le',
    'git config edit', 'git config edit --global', 'git config --global edit', 'git config -C . edit', 'git config --file /tmp/x edit',
    'git config alias.lr "-c credential.helper=manager ls-remote"', 'git config --global alias.lr "-c credential.helper=manager ls-remote"',
    'git config alias.lr "-c include.path=/tmp/cred.cfg ls-remote"', 'git config --global alias.lr "config --global include.path /tmp/x"',
    '$env:X=1; git config --global alias.lr "-c credential.helper=manager ls-remote"',
  ];

  it.each(RELIGA)('%s: deny, nas duas ferramentas', (command) => {
    for (const tool of TOOLS) {
      expect(decision(command, tool), `${tool}: ${command}`).toBe('deny');
      expect(reason(command, tool)).toMatch(/^\[MyCo\] Barrado: "git /);
    }
  });

  it('o que lê config ou grava alias sem credencial passa: --get, --list, -c de outra chave, alias comum', () => {
    for (const command of [
      'git config --get include.path', 'git config --get-all includeIf.gitdir:/x/.path', 'git config --list', 'git config -l', 'git config --get alias.lr',
      'git config alias.st status', 'git config --global alias.st "status -s"', 'git -c user.name=x status', 'git config --global user.name x',
    ]) {
      expect(verdict(command), command).toBeNull();
    }
  });

  it('alias já gravado (antes desta regra) com credencial: o git lr e o git -c alias.zz= passam pelo mesmo teste', () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'alias-cred-guard-'));
    try {
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, 'config', 'alias.lr', '-c credential.helper=manager ls-remote']);
      execFileSync('git', ['-C', repo, 'config', 'alias.st', 'status']);
      for (const tool of TOOLS) {
        expect(decision('git lr origin HEAD', tool, repo), `${tool} lr`).toBe('deny');
        expect(decision('git -c alias.zz="config --global include.path /x" zz', tool, repo), `${tool} zz`).toBe('deny');
        expect(verdict('git st', tool, repo), `${tool} st`).toBeNull();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('o hook rodado como o Claude e o Codex o chamam: a mesma recusa, com o evento de cada um', () => {
  const run = (event: unknown) => spawnSync(process.execPath, [hook], { input: JSON.stringify(event), encoding: 'utf8', windowsHide: true });

  it('git push e gh pr merge: deny na saída, código 0, nada no stderr', () => {
    for (const command of ['git push origin x', 'gh pr merge 1']) {
      const r = run({ session_id: 's', hook_event_name: 'PreToolUse', cwd: here, tool_name: 'Bash', tool_use_id: 't', tool_input: { command } });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    }
  });

  it('gh run list: passa sem responder', () => {
    const r = run({ session_id: 's', hook_event_name: 'PreToolUse', cwd: here, tool_name: 'PowerShell', tool_use_id: 't', tool_input: { command: 'gh run list' } });
    expect(r.stdout).toBe('');
  });
});
