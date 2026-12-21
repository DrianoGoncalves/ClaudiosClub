import type { RestartChat, RestartInterruptions, RestartTask, RestartTaskRole, StaffProfile, Task } from '../shared/model';
import { liveReview } from './tasks';

// O aviso de Reiniciar/Atualizar mostra QUEM será cortado: nomes, projeto e tarefa. Aqui só se junta o que já existe (as conversas abertas, que vêm da memória do
// ChatManager, e o quadro e as fichas, lidos uma vez por projeto): nada de caminho, token nem conteúdo de conversa sai daqui. Chamado só quando o aviso abre
// (`GET /api/server/interruptions`), nunca em polling: o `/api/server` de 30 s continua só com as contagens.

/** Uma conversa aberta em turno ou com segundo plano (`ChatManager.interruptible`). */
export interface LiveChat {
  sessionId: string;
  projectId: string | null;
  staffId: string | null;
  busy: boolean;
  background: boolean;
  /** Só esperando você (permissão ou pergunta), sem segundo plano (ver `ChatManager.interruptible`). */
  waiting?: boolean;
}

export interface RestartImpactDeps {
  /** As conversas em turno ou com segundo plano (`ChatManager.interruptible`). */
  chats: () => LiveChat[];
  /** Os projetos do quadro, para o nome. */
  projects: () => Promise<Array<{ id: string; name: string }>>;
  /** Os ids dos projetos do quadro (onde procurar tarefa em "Fazendo" e revisão). */
  projectIds: () => Promise<string[]>;
  /** Este servidor manda no projeto (ver server/projectOwner.ts)? O de outra instância não é cortado por este reinício. */
  owns: (projectId: string) => Promise<boolean>;
  /** O quadro inteiro do projeto (`readTasks`): para achar a tarefa de uma conversa, aberta ou já fechada. Vazio se o projeto não existe. */
  allTasks: (projectId: string) => Promise<readonly Task[]>;
  /** Só as tarefas abertas (`readActiveTasks`): o que se procura sem id de fora, "Fazendo" e revisão. */
  openTasks: (projectId: string) => Promise<readonly Task[]>;
  /** A ficha do funcionário; null se não existe. */
  profile: (projectId: string, staffId: string) => Promise<Pick<StaffProfile, 'name'> | null>;
}

/** Nome ou título de outro funcionário numa linha curta: o aviso mostra uma lista, não um texto. */
const NAME_MAX = 120;
const clip = (text: string): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > NAME_MAX ? `${one.slice(0, NAME_MAX - 1).trimEnd()}…` : one;
};

/**
 * A conversa é de uma tarefa? Trabalho, revisão, deploy, dúvida, plano ou contestação; a conversa de card automático é direta (ver `TaskService.isTaskSession`) e não entra.
 * `current`: só as ligações de agora do card; sem ele, também as conversas que já foram dele (a troca de motor e a reprovação as deixam para trás, ainda abertas).
 */
function roleOf(t: Task, sessionId: string, current: boolean): RestartTaskRole | null {
  if (t.sessionId === sessionId) return t.autoCreated ? null : 'work';
  if (t.review?.sessionId === sessionId) return 'review';
  if (t.deploy?.sessionId === sessionId) return 'deploy';
  if (t.question?.managerSession === sessionId) return 'question';
  if (t.planWait?.ai?.sessionId === sessionId) return 'plan';
  if (t.contest?.sessionId === sessionId) return 'contest';
  const was = current ? undefined : t.sessions?.find((s) => s.id === sessionId);
  return was && !(was.role === 'work' && t.autoCreated) ? was.role : null;
}

/** A tarefa da conversa: a ligação de agora de qualquer card, antes do histórico de conversas de um card (a mesma conversa pode ter sido de um card antigo e ser de outro hoje). */
function taskOf(board: readonly Task[], sessionId: string): { task: Task; role: RestartTaskRole } | null {
  for (const current of [true, false]) {
    for (const task of board) {
      const role = roleOf(task, sessionId, current);
      if (role) return { task, role };
    }
  }
  return null;
}

/**
 * Quem o reinício interrompe agora: cada conversa em turno ou com agents em segundo plano (com o funcionário, o projeto e a tarefa dela, se for de uma), e as tarefas do
 * quadro em "Fazendo" e com revisão sem veredito. Uma leitura do quadro e uma ficha por projeto e funcionário; sem as dos projetos que nenhuma conversa nem tarefa toca.
 * Qualquer leitura que falha deixa só aquele nome ou tarefa de fora (o aviso aparece mesmo assim, com o que deu para saber).
 */
export async function restartInterruptions(d: RestartImpactDeps): Promise<RestartInterruptions> {
  const live = d.chats();
  const names = new Map((await d.projects().catch(() => [])).map((p) => [p.id, p.name]));
  const profiles = new Map<string, Promise<string | null>>();
  const nameOf = (projectId: string, staffId: string): Promise<string | null> => {
    const key = `${projectId}\0${staffId}`;
    let got = profiles.get(key);
    if (!got) {
      got = d.profile(projectId, staffId).then(
        (p) => p?.name ?? null,
        () => null,
      );
      profiles.set(key, got);
    }
    return got;
  };
  const staffOf = async (projectId: string | null, staffId: string | null): Promise<{ id: string; name: string } | null> =>
    staffId ? { id: staffId, name: clip((projectId ? await nameOf(projectId, staffId) : null) ?? staffId) } : null;
  const projectOf = (projectId: string): { id: string; name: string } => ({ id: projectId, name: clip(names.get(projectId) ?? projectId) });

  // O quadro de cada projeto, lido uma vez: o inteiro nos projetos das conversas (a tarefa de uma conversa pode estar fechada), só o ativo nos outros.
  const chatProjects = new Set(live.flatMap((c) => (c.projectId ? [c.projectId] : [])));
  const boards = new Map<string, Promise<readonly Task[]>>();
  const boardOf = (projectId: string): Promise<readonly Task[]> => {
    let got = boards.get(projectId);
    if (!got) {
      got = (chatProjects.has(projectId) ? d.allTasks(projectId) : d.openTasks(projectId)).catch((): readonly Task[] => []);
      boards.set(projectId, got);
    }
    return got;
  };

  const liveIds = new Set(live.map((c) => c.sessionId));
  const chats: RestartChat[] = await Promise.all(
    live.map(async (c): Promise<RestartChat> => {
      const found = c.projectId ? taskOf(await boardOf(c.projectId), c.sessionId) : null;
      const task: RestartChat['task'] = found && { id: found.task.id, title: clip(found.task.title), role: found.role };
      return { sessionId: c.sessionId, staff: await staffOf(c.projectId, c.staffId), project: c.projectId ? projectOf(c.projectId) : null, task, busy: c.busy, background: c.background, ...(c.waiting && { waitingOwner: true }) };
    }),
  );
  // Em turno primeiro (é o que se perde no meio); dentro de cada grupo, por projeto e funcionário, para a lista não pular de um lado a outro.
  const byWho = (a: RestartChat, b: RestartChat) => (a.project?.name ?? '').localeCompare(b.project?.name ?? '') || (a.staff?.name ?? '').localeCompare(b.staff?.name ?? '');
  chats.sort((a, b) => Number(b.busy) - Number(a.busy) || byWho(a, b));

  const tasks: RestartTask[] = [];
  for (const projectId of await d.projectIds().catch(() => [])) {
    if (!(await d.owns(projectId).catch(() => false))) continue;
    for (const t of await boardOf(projectId)) {
      if (t.status === 'doing') {
        tasks.push({ id: t.id, title: clip(t.title), project: projectOf(projectId), kind: 'doing', staff: await staffOf(projectId, t.staffId), live: !!t.sessionId && liveIds.has(t.sessionId) });
        continue;
      }
      const r = t.status === 'review' ? liveReview(t) : undefined;
      if (r && !r.verdict) tasks.push({ id: t.id, title: clip(t.title), project: projectOf(projectId), kind: 'review', staff: await staffOf(projectId, r.staffId), live: liveIds.has(r.sessionId) });
    }
  }
  tasks.sort((a, b) => Number(b.live) - Number(a.live) || a.project.name.localeCompare(b.project.name) || a.title.localeCompare(b.title));
  return { chats, tasks };
}
