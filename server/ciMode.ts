import type { CiMode } from '../shared/ci';
import { isProtectedBranch } from './staff/gitSafe';

// Onde ficam os testes pesados de cada projeto (SPEC "Desempenho" 9): no CI do GitHub ou na máquina. Por padrão, o projeto com origin no GitHub e workflow em `.github/workflows`
// usa o CI: a entrega roda só os testes do tema do card (sem o tsc do projeto inteiro) e a mescla não roda nada na máquina; depois da mescla o Club empurra o lote e acompanha o CI
// (server/ciPush.ts). Testa na máquina, como antes, nesta ordem: `testarLocal` gravado pelo dono (server/githubCiSetting.ts), sem origin no GitHub, sem workflow, branch atual protegido
// (o Club nunca empurra em main, master ou no padrão do origin, então o CI nunca rodaria) e o estado temporário de quando o CI não pôde rodar (cota, GitHub fora, run sem resultado no
// prazo; ver `CiPusher.temporary`). Só a entrega e a mescla perguntam (nada por tick), e nada aqui lança: o que não dá para ler vale como "testa local".

export interface CiModeDeps {
  testarLocal: (projectId: string) => Promise<boolean>;
  projectPath: (projectId: string) => Promise<string | null>;
  /** O `owner/repo` do origin do projeto (só GitHub); null = sem origin no GitHub. */
  repoOf: (projectId: string) => Promise<{ owner: string; repo: string } | null>;
  /** O projeto tem `.github/workflows/*.yml|yaml`? */
  hasWorkflow: (dir: string) => Promise<boolean>;
  /** O branch atual do projeto; null = HEAD destacado ou sem git. */
  currentBranch: (dir: string) => Promise<string | null>;
  /** O branch padrão do origin; null = não sei. */
  defaultBranch: (projectId: string) => Promise<string | null>;
  /** O CI não pôde rodar há pouco: testes locais temporários (ver `CiPusher.temporary`). */
  temporary: (projectId: string) => Promise<{ reason: string; since: string } | null>;
}

const local = (why: Exclude<CiMode, { mode: 'ci' }>['why'], reason: string, since?: string): CiMode => ({ mode: 'local', why, reason, ...(since && { since }) });

/**
 * O Club pode empurrar o branch deste projeto (ver server/ciPush.ts)? As mesmas condições do modo CI, menos o temporário: no temporário o push continua (um por janela), e o primeiro resultado
 * do CI tira o projeto dele. Nunca lança.
 */
export async function pushAllowed(projectId: string, deps: CiModeDeps): Promise<boolean> {
  return (await resolveCiMode(projectId, { ...deps, temporary: async () => null })).mode === 'ci';
}

/** O modo de teste do projeto agora. Nunca lança. */
export async function resolveCiMode(projectId: string, deps: CiModeDeps): Promise<CiMode> {
  try {
    if (await deps.testarLocal(projectId)) return local('testarLocal', 'o projeto está com testarLocal: os testes rodam na máquina');
    if (!(await deps.repoOf(projectId).catch(() => null))) return local('sem-github', 'o projeto não tem origin no GitHub: os testes rodam na máquina');
    const dir = await deps.projectPath(projectId).catch(() => null);
    if (!dir || !(await deps.hasWorkflow(dir).catch(() => false))) return local('sem-workflow', 'o projeto não tem workflow em .github/workflows: os testes rodam na máquina');
    const branch = await deps.currentBranch(dir).catch(() => null);
    if (!branch) return local('branch-protegido', 'o projeto está com o HEAD destacado: sem branch para empurrar, os testes rodam na máquina');
    // Sem saber o padrão do origin (sem `origin/HEAD`, comum em repositório criado com `git init` + `remote add`), o branch atual pode ser ele: falha fechada.
    const def = await deps.defaultBranch(projectId).catch(() => null);
    if (!def) return local('branch-protegido', 'não sei o branch padrão do origin (rode `git remote set-head origin --auto` no projeto): sem ele o Club não empurra, os testes rodam na máquina');
    if (isProtectedBranch(branch, def)) {
      return local('branch-protegido', `o branch atual (${branch}) é protegido e o Club nunca empurra nele: o CI não rodaria, os testes rodam na máquina`);
    }
    const temp = await deps.temporary(projectId).catch(() => null);
    if (temp) return local('temporario', `testes locais temporários: ${temp.reason}`, temp.since);
    return { mode: 'ci' };
  } catch {
    // Não deveria acontecer (cada leitura acima já não lança): na dúvida, testa na máquina e não empurra.
    return local('sem-workflow', 'não deu para decidir o modo de teste agora: os testes rodam na máquina');
  }
}
