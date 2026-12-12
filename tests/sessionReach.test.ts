import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  mayUseSession,
  REPLY_LIMIT,
  REPLY_TTL_MS,
  ReplyLedger,
  type ReachCaller,
  type ReachSource,
  type ReachTarget,
  type ReachTask,
  SESSION_ROUTES,
  type SessionRoute,
} from '../server/chat/reach';

// O token de uma conversa só age nela; o resto vem de uma relação provada pelos registros do servidor (ficha, tarefa, carimbo entregue).

const PROJECT = 'p1';
const ROUTES = Object.keys(SESSION_ROUTES) as SessionRoute[];
const OWN_ROUTES = ROUTES.filter((r) => SESSION_ROUTES[r] === 'own');

const staff = [
  { id: 'gil-1', reportsTo: [], sessions: ['s-gil'] }, // gestor
  { id: 'ada-1', reportsTo: ['gil-1'], sessions: ['s-ada', 's-ada-tarefa'] }, // subordinada do gil
  { id: 'cris-1', reportsTo: [], sessions: ['s-cris'] }, // colega sem hierarquia
  { id: 'bob-1', reportsTo: [], sessions: ['s-bob', 's-bob-tarefa'] }, // terceiro: sem relação com a ada nem com a cris, salvo a tarefa abaixo
];

// gil pediu a tarefa à ada (a conversa de trabalho é s-ada-tarefa); cris pediu a tarefa ao bob (sem linha direta entre eles).
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

const tasks: ReachTask[] = [
  { requestedBy: 'gil-1', requestedSession: 's-gil', staffId: 'ada-1', sessionId: 's-ada-tarefa', status: 'doing', updatedAt: daysAgo(1) },
  { requestedBy: 'cris-1', requestedSession: 's-cris', staffId: 'bob-1', sessionId: 's-bob-tarefa', status: 'doing', updatedAt: daysAgo(1) },
];

const source: ReachSource = { staff: async () => staff, tasks: async () => tasks };
const nothingRead: ReachSource = {
  staff: async () => {
    throw new Error('a rota própria não devia ler a ficha');
  },
  tasks: async () => {
    throw new Error('a rota própria não devia ler as tarefas');
  },
};

const who = (sessionId: string, staffId: string | null): ReachCaller => ({ sessionId, staffId });
const aim = (sessionId: string | null, staffId: string | null = null): ReachTarget => ({ sessionId, staffId });
const run = (route: SessionRoute, caller: ReachCaller, target: ReachTarget, replies = new ReplyLedger(), src: ReachSource = source) =>
  mayUseSession(route, caller, target, PROJECT, replies, src);

describe('rotas por sessão: a tabela', () => {
  it('são seis rotas com token, e só o envio usa a relação (as outras são só da própria conversa)', () => {
    expect([...ROUTES].sort()).toEqual(['chat/changes', 'chat/get', 'chat/mcp', 'chat/send', 'chat/wake', 'chat/wake/cancel']);
    expect(ROUTES.filter((r) => SESSION_ROUTES[r] === 'reach')).toEqual(['chat/send']);
  });
});

describe('cada rota por sessão recusa token de conversa sem relação', () => {
  it.each(ROUTES)('%s: colega sem relação (sem carimbo) → recusa', async (route) => {
    expect(await run(route, who('s-cris', 'cris-1'), aim('s-ada', 'ada-1'))).toBe(false);
  });

  it.each(ROUTES)('%s: conversa sem ficha → recusa outra conversa', async (route) => {
    expect(await run(route, who('s-sem-ficha', null), aim('s-ada', 'ada-1'))).toBe(false);
  });

  it.each(OWN_ROUTES)('%s: gestor não age na conversa do subordinado (só a própria)', async (route) => {
    expect(await run(route, who('s-gil', 'gil-1'), aim('s-ada', 'ada-1'))).toBe(false);
  });

  it.each(ROUTES)('%s: a própria conversa passa, sem ler ficha nem tarefa', async (route) => {
    expect(await run(route, who('s-ada', 'ada-1'), aim('s-ada'), new ReplyLedger(), nothingRead)).toBe(true);
  });
});

describe('fluxos legítimos continuam passando', () => {
  it('gestor → subordinado, com a conversa dela', async () => {
    expect(await run('chat/send', who('s-gil', 'gil-1'), aim('s-ada', 'ada-1'))).toBe(true);
  });

  it('gestor → subordinado só com a pessoa (sem conversa, o envio cai na atual dela)', async () => {
    expect(await run('chat/send', who('s-gil', 'gil-1'), aim(null, 'ada-1'))).toBe(true);
  });

  it('subordinada → gestor (a resposta do carimbo sobe a linha)', async () => {
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-gil', 'gil-1'))).toBe(true);
  });

  it('gestor → conversa de tarefa do subordinado (retomar)', async () => {
    expect(await run('chat/send', who('s-gil', 'gil-1'), aim('s-ada-tarefa', 'ada-1'))).toBe(true);
  });

  it('solicitante → conversa da tarefa, mesmo sem linha direta com quem faz', async () => {
    expect(await run('chat/send', who('s-cris', 'cris-1'), aim('s-bob-tarefa', 'bob-1'))).toBe(true);
  });

  it('quem faz a tarefa → conversa de quem pediu (a dúvida ao solicitante)', async () => {
    expect(await run('chat/send', who('s-bob-tarefa', 'bob-1'), aim('s-cris', 'cris-1'))).toBe(true);
  });

  it('a tarefa não abre a conversa de outro: gestor → conversa de tarefa do bob recusa', async () => {
    expect(await run('chat/send', who('s-gil', 'gil-1'), aim('s-bob-tarefa', 'bob-1'))).toBe(false);
  });

  it('a tarefa não abre a conversa de outro: colega → conversa de tarefa da ada recusa', async () => {
    expect(await run('chat/send', who('s-cris', 'cris-1'), aim('s-ada-tarefa', 'ada-1'))).toBe(false);
  });
});

describe('resposta a quem mandou com carimbo', () => {
  it('colega sem relação: a entrega grava o carimbo, e o destinatário responde ao colega (passa)', async () => {
    const replies = new ReplyLedger();
    // O envio do colega, pelo token dele e sem relação, segue recusado. A rota grava o carimbo depois de entregar por outro caminho autorizado; aqui o registro é simulado.
    expect(await run('chat/send', who('s-cris', 'cris-1'), aim('s-ada', 'ada-1'), replies)).toBe(false);
    replies.remember(PROJECT, 's-ada', 's-cris', 'cris-1');
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-cris', 'cris-1'), replies)).toBe(true);
  });

  it('a resposta sem a ficha do remetente também passa', async () => {
    const replies = new ReplyLedger();
    replies.remember(PROJECT, 's-ada', 's-cris', 'cris-1');
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-cris', null), replies)).toBe(true);
  });

  it('terceiro sem carimbo tenta mandar à conversa do destinatário: recusa', async () => {
    const replies = new ReplyLedger();
    replies.remember(PROJECT, 's-ada', 's-cris', 'cris-1');
    expect(await run('chat/send', who('s-bob', 'bob-1'), aim('s-ada', 'ada-1'), replies)).toBe(false);
  });

  it('quem recebeu não responde a quem nunca lhe mandou: recusa', async () => {
    const replies = new ReplyLedger();
    replies.remember(PROJECT, 's-ada', 's-cris', 'cris-1');
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-bob', 'bob-1'), replies)).toBe(false);
  });

  it('o carimbo vale só para a ficha que mandou: outra ficha na mesma conversa recusa', async () => {
    const replies = new ReplyLedger();
    replies.remember(PROJECT, 's-ada', 's-cris', 'cris-1');
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-cris', 'bob-1'), replies)).toBe(false);
  });

  it('o carimbo de outro projeto não vale aqui', async () => {
    const replies = new ReplyLedger();
    replies.remember('p2', 's-ada', 's-cris', 'cris-1');
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-cris', 'cris-1'), replies)).toBe(false);
  });

  it('o carimbo expira depois do prazo', async () => {
    let now = 1_000;
    const replies = new ReplyLedger(() => now);
    replies.remember(PROJECT, 's-ada', 's-cris', 'cris-1');
    now += REPLY_TTL_MS;
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-cris', 'cris-1'), replies)).toBe(true);
    now += 1;
    expect(await run('chat/send', who('s-ada', 'ada-1'), aim('s-cris', 'cris-1'), replies)).toBe(false);
  });

  it('guarda só os remetentes mais recentes por conversa', () => {
    const replies = new ReplyLedger();
    for (let i = 0; i <= REPLY_LIMIT; i++) replies.remember(PROJECT, 's-ada', `s-x${i}`, 'x-1');
    expect(replies.allows(PROJECT, 's-ada', 's-x0', null)).toBe(false);
    expect(replies.allows(PROJECT, 's-ada', `s-x${REPLY_LIMIT}`, null)).toBe(true);
  });
});

// cris e bob não têm linha direta: só a tarefa liga as duas conversas.
const withTasks = (list: ReachTask[]): ReachSource => ({ staff: async () => staff, tasks: async () => list });
const crisTask = (status: ReachTask['status'], updatedAt: string): ReachTask[] => [
  { requestedBy: 'cris-1', requestedSession: 's-cris', staffId: 'bob-1', sessionId: 's-bob-tarefa', status, updatedAt },
];
const viaTask = (list: ReachTask[]) => ({
  askingUp: run('chat/send', who('s-cris', 'cris-1'), aim('s-bob-tarefa', 'bob-1'), new ReplyLedger(), withTasks(list)),
  answering: run('chat/send', who('s-bob-tarefa', 'bob-1'), aim('s-cris', 'cris-1'), new ReplyLedger(), withTasks(list)),
});

describe('a tarefa liga as conversas só enquanto vale (aberta, ou fechada há até 7 dias)', () => {
  it('aberta, mesmo parada há um ano: vale nos dois sentidos', async () => {
    const r = viaTask(crisTask('doing', daysAgo(365)));
    expect(await r.askingUp).toBe(true);
    expect(await r.answering).toBe(true);
  });

  it('pronta há 6 dias: ainda vale', async () => {
    const r = viaTask(crisTask('done', daysAgo(6)));
    expect(await r.askingUp).toBe(true);
    expect(await r.answering).toBe(true);
  });

  it('pronta há 8 dias: não vale mais, nos dois sentidos', async () => {
    const r = viaTask(crisTask('done', daysAgo(8)));
    expect(await r.askingUp).toBe(false);
    expect(await r.answering).toBe(false);
  });

  it('cancelada há 8 dias: não vale', async () => {
    const r = viaTask(crisTask('cancelled', daysAgo(8)));
    expect(await r.askingUp).toBe(false);
    expect(await r.answering).toBe(false);
  });

  it('fechada com data inválida: não vale (não dá para provar que é recente)', async () => {
    const r = viaTask(crisTask('done', 'sem-data'));
    expect(await r.askingUp).toBe(false);
  });

  it('a linha direta não depende da tarefa: gestor → conversa da tarefa da subordinada, pronta há 8 dias, continua', async () => {
    const adaDone: ReachTask[] = [
      { requestedBy: 'gil-1', requestedSession: 's-gil', staffId: 'ada-1', sessionId: 's-ada-tarefa', status: 'done', updatedAt: daysAgo(8) },
    ];
    expect(await run('chat/send', who('s-gil', 'gil-1'), aim('s-ada-tarefa', 'ada-1'), new ReplyLedger(), withTasks(adaDone))).toBe(true);
  });
});

describe('server/index.ts: cada rota por sessão chama checkReach com o próprio rótulo', () => {
  it('o rótulo de cada rota bate com SESSION_ROUTES, e nenhum rótulo fica sem uso', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
    // Cada rota começa no seu caminho; o checkReach dela é o primeiro depois, antes da próxima rota.
    const starts = [...src.matchAll(/new RegExp\(`\^\/api\/projects\/\$\{ID\}\/([^`]*)`\)/g)];
    const labels: Record<string, string> = {};
    starts.forEach((m, i) => {
      const body = src.slice(m.index!, starts[i + 1]?.index ?? src.length);
      const call = /checkReach\(caller, pid!, [^\n]*'([^']+)'\)/.exec(body);
      if (m[1]!.startsWith('chat/') && call) labels[m[1]!] = call[1]!;
    });
    expect(labels).toEqual({
      'chat/${ID}$': 'chat/get',
      'chat/send$': 'chat/send',
      'chat/${ID}/wake$': 'chat/wake',
      'chat/${ID}/wake/cancel$': 'chat/wake/cancel',
      'chat/${ID}/changes$': 'chat/changes',
      'chat/${ID}/mcp$': 'chat/mcp',
    });
    expect(Object.values(labels).sort()).toEqual([...ROUTES].sort());
  });
});
