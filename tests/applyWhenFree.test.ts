import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApplyWhenFree, holdOr, NewWorkGate, WhenFreeError, type ApplyWhenFreeDeps, type FreeChat } from '../server/applyWhenFree';
import { UpdateError } from '../server/selfUpdate';
import type { UpdateStatus, WhenFreeOperation } from '../shared/model';
import { removeTemp } from './support/tmp';

// Reiniciar ou atualizar quando todos ficarem livres (t-2a3fad): o modo manual (espera, trava de trabalho novo, prazo, "aplicar agora", cancelar), o automático (opção desligada por padrão,
// aplica no primeiro momento livre, "atualização feita", sem laço) e a corrida entre "está livre" e o desligamento. As conversas, o git e o desligamento são simulados; o relógio é uma variável
// (o tique é de 5 ms de verdade): `w.t += 16_000` pula os 15 s de calma sem esperar.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-whenfree-'));
});
afterAll(() => removeTemp(root));

const SEC = 1000;
const MIN = 60_000;
const T0 = Date.parse('2026-12-21T12:00:00.000Z');
const COMMITS = [
  { hash: 'a1', at: '2026-12-20T10:00:00.000Z', subject: 'Cor da sala' },
  { hash: 'b2', at: '2026-12-19T10:00:00.000Z', subject: 'Aviso de reinício' },
];

const status = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({
  supported: true,
  current: 'v1.0.0',
  latest: 'v1.1.0',
  behind: 2,
  diverged: false,
  dirty: false,
  notes: 'Versão 1.1.0\n\nA sala muda de cor.',
  commits: COMMITS,
  checkedAt: '2026-12-21T11:00:00.000Z',
  error: null,
  ...over,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(5);
  }
  throw new Error('não chegou a tempo');
}

let n = 0;
function harness(init: { auto?: boolean; daemon?: boolean; file?: string } = {}) {
  const w = {
    chats: [] as FreeChat[],
    inFlight: 0,
    ops: [] as WhenFreeOperation[],
    leaving: false,
    closed: false,
    auto: init.auto ?? false,
    status: status(),
    t: T0,
    calls: [] as string[],
    /** O que `fetchStatus` faz além de devolver o estado (a mensagem que chega durante a busca, por exemplo). */
    onFetch: (): void => {},
    /** O que acontece no instante de fechar (a mensagem que já passou do `assertOpen` e entra junto com o `closing()`). */
    onClose: (): void => {},
    /** O que `apply` faz (falhar, ou deixar algo entrar durante o npm). */
    onApply: async (): Promise<void> => {},
    applyResult: { from: 'v1.0.0', to: 'v1.1.0', installed: true },
  };
  const gate = new NewWorkGate();
  const file = init.file ?? path.join(root, `aviso-${++n}.json`);
  const deps: ApplyWhenFreeDeps = {
    daemon: init.daemon ?? true,
    file,
    chats: () => w.chats,
    inFlight: () => w.inFlight,
    operations: () => w.ops,
    gate,
    close: () => {
      w.closed = true;
      w.calls.push('close');
      w.onClose();
    },
    reopen: () => {
      w.closed = false;
      w.calls.push('reopen');
    },
    leaving: () => w.leaving,
    localStatus: async () => w.status,
    fetchStatus: async () => {
      w.calls.push('fetch');
      w.onFetch();
      return w.status;
    },
    apply: async () => {
      w.calls.push(`apply${w.closed ? ':fechado' : ':aberto'}`);
      await w.onApply();
      w.status = status({ current: w.applyResult.to, behind: 0, notes: null, commits: [] });
      return w.applyResult;
    },
    restart: async (why) => {
      w.calls.push(`restart:${why}`);
    },
    autoEnabled: async () => w.auto,
    now: () => w.t,
    pollMs: 5,
    log: () => {},
  };
  const ctl = new ApplyWhenFree(deps);
  /** Espera a primeira amostra livre e pula os 15 s de calma. */
  const settle = async () => {
    await until(() => ctl.state().waiting?.freeSince != null);
    w.t += 16 * SEC;
  };
  /** O arquivo de avisos, quando ele já bate com o estado da memória (a gravação roda logo depois de a memória mudar). */
  const notice = async () => {
    type File = { done: Record<string, unknown> | null; failure: Record<string, unknown> | null; autoBlockedTarget: string | null };
    const read = () => fs.readFile(file, 'utf8').then((t) => JSON.parse(t) as File, () => null);
    await until(async () => {
      const f = await read();
      return !!f && JSON.stringify(f.done) === JSON.stringify(ctl.state().done) && JSON.stringify(f.failure) === JSON.stringify(ctl.state().failure);
    });
    return (await read())!;
  };
  return { w, ctl, gate, file, settle, notice };
}

const busyChat = (id = 's1', over: Partial<FreeChat> = {}): FreeChat => ({ sessionId: id, busy: true, background: false, waiting: false, ...over });
const restarted = (w: { calls: string[] }) => w.calls.some((c) => c.startsWith('restart'));

describe('manual: esperar todos ficarem livres', () => {
  it('atualizar: segura trabalho novo, espera quem trabalha, e com tudo livre por 15 s busca, fecha, atualiza e reinicia', async () => {
    const h = harness();
    h.w.chats = [busyChat('s1'), busyChat('s2', { busy: false, background: true })];
    const st = await h.ctl.request({ action: 'update' });
    expect(h.gate.holding()).toBe(true);
    expect(st.waiting).toMatchObject({ mode: 'manual', action: 'update', phase: 'waiting', target: 'v1.1.0', holding: true, deadline: new Date(T0 + 30 * MIN).toISOString() });
    expect(h.ctl.summary()).toEqual({ waiting: true, notice: null });

    // Enquanto há conversa em turno ou com segundo plano, nada acontece, por mais tempo que passe.
    h.w.t += 10 * MIN;
    await sleep(40);
    expect(h.w.calls).toEqual([]);
    expect(h.ctl.state().waiting).toMatchObject({ left: { busy: 1, background: 1, inFlight: 0, operations: [] }, sessionIds: ['s1', 's2'], freeSince: null });

    // Livre, mas ainda sem os 15 s seguidos: espera.
    h.w.chats = [];
    await until(() => h.ctl.state().waiting?.freeSince != null);
    h.w.t += 10 * SEC;
    await sleep(40);
    expect(h.w.calls).toEqual([]);

    h.w.t += 6 * SEC;
    await until(() => restarted(h.w));
    // A ordem aprovada: a busca com o servidor aberto, fechar, e SÓ DEPOIS o merge e o npm (servidor já fechado).
    expect(h.w.calls).toEqual(['fetch', 'close', 'apply:fechado', 'restart:atualização quando todos ficaram livres']);
    expect(h.gate.holding()).toBe(true); // segue segurando até sair
    expect(await h.notice()).toMatchObject({
      done: { from: 'v1.0.0', to: 'v1.1.0', mode: 'manual', installed: true, notes: 'Versão 1.1.0\n\nA sala muda de cor.', commits: COMMITS },
      failure: null,
    });
    expect(h.ctl.summary()).toEqual({ waiting: true, notice: 'done' });
  });

  it('só reiniciar: não busca nem atualiza; fecha e reinicia', async () => {
    const h = harness();
    await h.ctl.request({ action: 'restart', maxMinutes: 5 });
    await h.settle();
    await until(() => restarted(h.w));
    expect(h.w.calls).toEqual(['close', 'restart:reinício quando todos ficaram livres']);
    expect(h.ctl.state().done).toBeNull();
  });

  it('conversa só esperando você (permissão, pergunta) não impede: conta à parte; com segundo plano ou outra coisa rodando, impede', async () => {
    const h = harness();
    h.w.chats = [busyChat('espera', { waiting: true })];
    await h.ctl.request({ action: 'restart' });
    expect(h.ctl.state().waiting).toMatchObject({ left: { busy: 0, background: 0, inFlight: 0, operations: [] }, sessionIds: [], waitingOwner: 1 });
    await h.settle();
    await until(() => restarted(h.w));
  });

  it.each<[string, (w: ReturnType<typeof harness>['w']) => void, Record<string, unknown>]>([
    ['uma mensagem a caminho da conversa', (w) => void (w.inFlight = 1), { inFlight: 1 }],
    ['uma mescla do próprio Club', (w) => void (w.ops = ['merge']), { operations: ['merge'] }],
    ['os testes de uma entrega ou revisão', (w) => void (w.ops = ['tests']), { operations: ['tests'] }],
    ['a fila de commits, a versão ou o despacho de deploy', (w) => void (w.ops = ['queue', 'release', 'deploy']), { operations: ['queue', 'release', 'deploy'] }],
  ])('%s conta como ocupado', async (_label, make, left) => {
    const h = harness();
    make(h.w);
    await h.ctl.request({ action: 'restart' });
    h.w.t += 5 * MIN;
    await sleep(40);
    expect(h.ctl.state().waiting).toMatchObject({ phase: 'waiting', freeSince: null, left: expect.objectContaining(left) });
    expect(h.w.calls).toEqual([]);
  });

  it('o prazo vencido CANCELA: nada é aplicado, a trava solta e o estado diz que o prazo acabou', async () => {
    const h = harness();
    h.w.chats = [busyChat()];
    await h.ctl.request({ action: 'update', maxMinutes: 10 });
    h.w.t += 9 * MIN;
    await sleep(30);
    expect(h.ctl.state().waiting).not.toBeNull();
    h.w.t += 2 * MIN;
    await until(() => h.ctl.state().waiting === null);
    expect(h.ctl.state().ended).toEqual({ kind: 'timeout', mode: 'manual', action: 'update', at: new Date(h.w.t).toISOString() });
    expect(h.gate.holding()).toBe(false);
    expect(h.w.calls).toEqual([]);
  });

  it('cancelar a qualquer momento solta a trava e não aplica nada', async () => {
    const h = harness();
    h.w.chats = [busyChat()];
    await h.ctl.request({ action: 'restart' });
    expect(h.gate.holding()).toBe(true);
    const st = h.ctl.cancel();
    expect(st.waiting).toBeNull();
    expect(st.ended).toMatchObject({ kind: 'cancelled', action: 'restart' });
    expect(h.gate.holding()).toBe(false);
    h.w.chats = [];
    h.w.t += MIN;
    await sleep(40);
    expect(h.w.calls).toEqual([]);
    // Sem espera, cancelar não faz nada.
    expect(h.ctl.cancel().waiting).toBeNull();
  });

  it('aplicar agora: não espera ficar livre (o que roda é cortado, como o Reiniciar de hoje) e responde logo', async () => {
    const h = harness();
    h.w.chats = [busyChat('trabalhando')];
    await h.ctl.request({ action: 'update' });
    const st = h.ctl.applyNow();
    expect(st.waiting).not.toBeNull(); // responde antes de aplicar
    await until(() => restarted(h.w));
    // Sem a busca de rede e sem a conferência de "livre": é o pedido explícito do dono.
    expect(h.w.calls).toEqual(['close', 'apply:fechado', 'restart:atualização quando todos ficaram livres']);
    expect((await h.notice()).done).toMatchObject({ from: 'v1.0.0', to: 'v1.1.0' });
  });

  it('pedido inválido ou impossível é recusado antes de esperar: sem vigia, sem versão nova, divergente, prazo fora da faixa', async () => {
    await expect(harness({ daemon: false }).ctl.request({ action: 'restart' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/segundo plano/) });
    const a = harness();
    a.w.status = status({ behind: 0 });
    await expect(a.ctl.request({ action: 'update' })).rejects.toMatchObject({ status: 409, message: 'já está na versão mais nova' });
    const b = harness();
    b.w.status = status({ diverged: true });
    await expect(b.ctl.request({ action: 'update' })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/commits que a v1.1.0 não tem/) });
    const c = harness();
    await expect(c.ctl.request({ action: 'update', maxMinutes: 0 })).rejects.toBeInstanceOf(WhenFreeError);
    await expect(c.ctl.request({ action: 'update', maxMinutes: 241 })).rejects.toMatchObject({ status: 400 });
    await expect(c.ctl.request({ action: 'reiniciar' })).rejects.toMatchObject({ status: 400 });
    await expect(c.ctl.request({ action: 'restart', extra: 1 })).rejects.toMatchObject({ status: 400 });
    for (const x of [a, b, c]) expect(x.gate.holding()).toBe(false);
  });

  it('um Reiniciar ou Parar imediato que já está saindo: a espera solta a trava e não manda mais nada', async () => {
    const h = harness();
    h.w.chats = [busyChat()];
    await h.ctl.request({ action: 'restart' });
    h.w.leaving = true;
    await until(() => h.ctl.state().waiting === null);
    expect(h.gate.holding()).toBe(false);
    h.w.chats = [];
    h.w.t += MIN;
    await sleep(30);
    expect(h.w.calls).toEqual([]);
  });

  it('`abandon` (o Reiniciar imediato assumiu) solta a espera sem aviso; já aplicando, não mexe', async () => {
    const h = harness();
    await h.ctl.request({ action: 'restart', maxMinutes: 5 });
    h.ctl.abandon();
    expect(h.ctl.state()).toMatchObject({ waiting: null, ended: null });
    expect(h.gate.holding()).toBe(false);

    const g = harness();
    let release!: () => void;
    g.w.onApply = () => new Promise<void>((r) => void (release = r));
    await g.ctl.request({ action: 'update' });
    await g.settle();
    await until(() => g.ctl.applying());
    expect(g.ctl.state().waiting?.phase).toBe('applying');
    g.ctl.abandon();
    expect(g.ctl.applying()).toBe(true);
    expect(() => g.ctl.cancel()).toThrow(/já está aplicando/);
    expect(() => g.ctl.applyNow()).toThrow(/já está aplicando/);
    await expect(g.ctl.request({ action: 'restart' })).rejects.toMatchObject({ status: 409 });
    release();
    await until(() => restarted(g.w));
  });
});

describe('a corrida entre "está livre" e o desligamento', () => {
  it('mensagem que chega entre a última amostra e o fechamento: reabre, não aplica, e segue esperando', async () => {
    const h = harness();
    await h.ctl.request({ action: 'update' });
    // A última amostra viu tudo livre; durante a busca da versão (rede) uma mensagem entra e ainda não está em turno: só `inFlight`.
    h.w.onFetch = () => {
      h.w.inFlight = 1;
      h.w.onFetch = () => {};
    };
    await h.settle();
    await until(() => h.w.calls.includes('reopen'));
    expect(h.w.calls).toEqual(['fetch', 'close', 'reopen']);
    expect(h.w.closed).toBe(false);
    expect(h.w.calls.some((c) => c.startsWith('apply'))).toBe(false);
    expect(restarted(h.w)).toBe(false);
    expect(h.ctl.state().waiting).toMatchObject({ phase: 'waiting', holding: true, freeSince: null, left: { inFlight: 1 } });
    expect(h.gate.holding()).toBe(true);

    // A mensagem vira turno e termina: livre de novo, e agora aplica.
    h.w.inFlight = 0;
    h.w.calls.length = 0;
    await h.settle();
    await until(() => restarted(h.w));
    expect(h.w.calls).toEqual(['fetch', 'close', 'apply:fechado', 'restart:atualização quando todos ficaram livres']);
  });

  it('a mesma corrida com a conversa já em turno (e com uma operação do Club que começou)', async () => {
    for (const enter of [(w: ReturnType<typeof harness>['w']) => void (w.chats = [busyChat('nova')]), (w: ReturnType<typeof harness>['w']) => void (w.ops = ['merge'])]) {
      const h = harness();
      // Entra depois da última amostra, junto do fechamento: a conferência logo depois do `close` é que pega.
      h.w.onClose = () => enter(h.w);
      await h.ctl.request({ action: 'restart' });
      await h.settle();
      await until(() => h.w.calls.includes('reopen') || restarted(h.w));
      expect(restarted(h.w)).toBe(false);
      expect(h.w.calls).toEqual(['close', 'reopen']);
      expect(h.ctl.state().waiting).toMatchObject({ phase: 'waiting', freeSince: null });
    }
  });

  it('algo volta a trabalhar durante o npm: reabre e só reinicia quando ficar livre, sem aplicar de novo; o aviso já está gravado', async () => {
    const h = harness();
    // Alguém responde uma permissão durante o npm install (o servidor está fechado, mas a resposta não é mensagem nova).
    h.w.onApply = async () => void (h.w.chats = [busyChat('voltou')]);
    await h.ctl.request({ action: 'update', maxMinutes: 5 });
    await h.settle();
    await until(() => h.w.calls.includes('reopen'));
    expect(restarted(h.w)).toBe(false);
    // O código novo já está no disco: o prazo de 5 min cai (vencido, a espera diria "nada foi aplicado", o que já não é verdade).
    expect(h.ctl.state().waiting).toMatchObject({ phase: 'waiting', action: 'restart', holding: true, deadline: null });
    expect((await h.notice()).done).toMatchObject({ to: 'v1.1.0' });
    h.w.t += 10 * MIN;
    await sleep(40);
    expect(h.ctl.state()).toMatchObject({ waiting: { action: 'restart' }, ended: null });

    h.w.chats = [];
    h.w.calls.length = 0;
    await h.settle();
    await until(() => restarted(h.w));
    expect(h.w.calls).toEqual(['close', 'restart:reinício quando todos ficaram livres']);
  });

  it('quem entra enquanto o aviso "atualização feita" grava também é pego: a última conferência vem depois da gravação', async () => {
    const h = harness();
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    const self = h.ctl as unknown as { persist: () => Promise<void> };
    const realPersist = self.persist.bind(h.ctl);
    self.persist = async () => {
      await held;
      await realPersist();
    };
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => h.w.calls.includes('apply:fechado'));
    await sleep(30); // o `apply` acabou e a gravação do aviso está parada
    h.w.chats = [busyChat('voltou')];
    open();
    await until(() => h.w.calls.includes('reopen'));
    expect(restarted(h.w)).toBe(false);
    expect(h.ctl.state().waiting).toMatchObject({ phase: 'waiting', action: 'restart' });
    expect(h.ctl.state().done).toMatchObject({ to: 'v1.1.0' });
  });

  it('o desligamento real já em curso não é desfeito: o reinício de verdade segue fechado', async () => {
    const h = harness();
    h.w.onApply = async () => {
      h.w.leaving = true; // alguém mandou Reiniciar de verdade durante o npm
      throw new UpdateError('o git não conseguiu avançar: x');
    };
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.w.calls).not.toContain('reopen');
  });
});

describe('falha: aviso visível, o Club não reinicia', () => {
  it('o git recusa (pasta com mudança local): abre de novo, solta a trava, grava o aviso com o que fazer e NÃO reinicia', async () => {
    const h = harness();
    h.w.onApply = async () => {
      throw new UpdateError('há arquivos do Claudio’s Club mudados à mão: guarde ou desfaça (git stash) e tente de novo');
    };
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.w.calls).toEqual(['fetch', 'close', 'apply:fechado', 'reopen']);
    expect(h.gate.holding()).toBe(false);
    expect(h.ctl.state()).toMatchObject({
      waiting: null,
      failure: { mode: 'manual', action: 'update', target: 'v1.1.0', kind: 'apply', changedCode: false, error: expect.stringMatching(/mudados à mão/), hint: expect.stringMatching(/não foi reiniciado.*git stash/s) },
    });
    expect(h.ctl.summary()).toEqual({ waiting: false, notice: 'failed' });
    expect(await h.notice()).toMatchObject({ failure: { kind: 'apply' } });
  });

  it('o npm install falha com o código já novo: o aviso diz para parar o Club e rodar npm run setup; o Club segue no ar', async () => {
    const h = harness();
    h.w.onApply = async () => {
      h.w.status = status({ current: 'v1.1.0', behind: 0 }); // o merge deu certo
      throw new UpdateError('o código foi atualizado (v1.0.0 → v1.1.0), mas o npm install falhou: rode npm run setup no terminal');
    };
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.w.calls).toEqual(['fetch', 'close', 'apply:fechado', 'reopen']);
    expect(h.ctl.state().failure).toMatchObject({ kind: 'install', changedCode: true, hint: expect.stringMatching(/Pare o Club.*npm run daily:stop.*npm run setup/s) });
    expect(restarted(h.w)).toBe(false);
  });

  it('sem rede na busca: avisa e não fecha o servidor nem 1 s (a busca é com ele aberto)', async () => {
    const h = harness();
    await h.ctl.request({ action: 'update' });
    h.w.status = status({ error: 'Could not resolve host: github.com' });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.w.calls).toEqual(['fetch']);
    expect(h.ctl.state().failure).toMatchObject({ kind: 'fetch', error: expect.stringMatching(/não consegui buscar as versões: Could not resolve host/) });
    expect(h.gate.holding()).toBe(false);
  });

  it('divergência: avisa antes de fechar; erro de outra natureza também vira aviso e reabre', async () => {
    const h = harness();
    await h.ctl.request({ action: 'update' });
    h.w.status = status({ diverged: true });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.w.calls).toEqual(['fetch']);
    expect(h.ctl.state().failure).toMatchObject({ kind: 'diverged' });

    const g = harness();
    g.w.onApply = async () => {
      throw new Error('spawn ENOENT');
    };
    await g.ctl.request({ action: 'update' });
    await g.settle();
    await until(() => g.ctl.state().failure !== null);
    expect(g.ctl.state().failure).toMatchObject({ kind: 'unexpected', error: 'spawn ENOENT' });
    expect(g.w.calls.at(-1)).toBe('reopen');
  });

  it('o aviso fica até o dono ver (ack), e uma atualização que dá certo apaga a falha antiga', async () => {
    const h = harness();
    h.w.onApply = async () => {
      throw new UpdateError('o git não conseguiu avançar: x');
    };
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect((await h.ctl.ack()).failure).toBeNull();
    expect((await h.notice()).failure).toBeNull();
    expect(h.ctl.summary().notice).toBeNull();

    h.w.onApply = async () => {
      throw new UpdateError('de novo');
    };
    h.w.calls.length = 0;
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    h.w.onApply = async () => {};
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => restarted(h.w));
    expect(h.ctl.state()).toMatchObject({ failure: null, done: { to: 'v1.1.0' } });
  });

  it('um pedido novo logo depois da falha, com o aviso ainda gravando, não fica sem relógio', async () => {
    const h = harness();
    h.w.onApply = async () => {
      throw new UpdateError('o git não conseguiu avançar: x');
    };
    await h.ctl.request({ action: 'update' });
    // Segura a gravação do aviso: a falha já está na memória e a espera antiga já saiu, mas o `fire` ainda não terminou.
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    const self = h.ctl as unknown as { persist: () => Promise<void> };
    const realPersist = self.persist.bind(h.ctl);
    self.persist = async () => {
      await held;
      await realPersist();
    };
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.ctl.state().waiting).toBeNull();
    await h.ctl.request({ action: 'restart' });
    await sleep(60); // vários toques do relógio (5 ms) batem no `fire` ainda aberto
    expect(h.ctl.state().waiting?.freeSince ?? null).toBeNull();
    open();
    await h.settle();
    await until(() => restarted(h.w));
  });

  it('os avisos sobrevivem ao reinício (outra instância lê o arquivo); arquivo estragado começa sem aviso', async () => {
    const h = harness();
    await h.ctl.request({ action: 'update' });
    await h.settle();
    await until(() => restarted(h.w));
    const next = new ApplyWhenFree({ ...(h.ctl as unknown as { deps: ApplyWhenFreeDeps }).deps });
    expect(next.state().done).toBeNull();
    await next.load();
    expect(next.state().done).toMatchObject({ from: 'v1.0.0', to: 'v1.1.0', mode: 'manual', commits: COMMITS });
    expect(next.summary()).toEqual({ waiting: false, notice: 'done' });

    const bad = harness();
    await fs.writeFile(bad.file, '{ não é json');
    await bad.ctl.load();
    expect(bad.ctl.state()).toMatchObject({ done: null, failure: null });
    await fs.writeFile(bad.file, JSON.stringify({ version: 1, done: { from: 7 }, failure: null, autoBlockedTarget: null }));
    await bad.ctl.load();
    expect(bad.ctl.state().done).toBeNull();
  });
});

describe('automático: atualizar sozinho quando todos estiverem livres', () => {
  it('opção desligada (o padrão): versão nova não arma nada', async () => {
    const h = harness({ auto: false });
    await h.ctl.evaluateAuto(status());
    expect(h.ctl.state().waiting).toBeNull();
    h.w.t += 10 * MIN;
    await sleep(30);
    expect(h.w.calls).toEqual([]);
    expect(h.gate.holding()).toBe(false);
  });

  it('ligada: espera o primeiro momento livre SEM segurar trabalho e SEM prazo, aplica e deixa "atualização feita" (de, para, novidades)', async () => {
    const h = harness({ auto: true });
    h.w.chats = [busyChat('s1')];
    await h.ctl.evaluateAuto(status());
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', action: 'update', target: 'v1.1.0', holding: false, deadline: null });
    expect(h.gate.holding()).toBe(false);
    // Horas de trabalho depois, nada de prazo: segue esperando.
    h.w.t += 5 * 60 * MIN;
    await sleep(40);
    expect(h.ctl.state().waiting).toMatchObject({ phase: 'waiting', left: { busy: 1 } });
    expect(h.w.calls).toEqual([]);

    h.w.chats = [];
    await h.settle();
    await until(() => restarted(h.w));
    expect(h.w.calls).toEqual(['fetch', 'close', 'apply:fechado', 'restart:atualização quando todos ficaram livres']);
    expect(h.gate.holding()).toBe(true); // fechado e saindo: nada novo começa até o processo sair
    expect(h.ctl.state().done).toEqual({ from: 'v1.0.0', to: 'v1.1.0', at: new Date(h.w.t).toISOString(), mode: 'auto', installed: true, notes: 'Versão 1.1.0\n\nA sala muda de cor.', commits: COMMITS });
  });

  it('fechado para aplicar, segura o "continue", o despertador e a retomada (o `send` deles levaria ChatClosingError); falhou, reabre e solta', async () => {
    const h = harness({ auto: true });
    const paused = holdOr(h.gate, async () => false);
    let release!: () => void;
    const npm = new Promise<void>((resolve) => (release = resolve));
    h.w.onApply = async () => {
      await npm;
      throw new UpdateError('o git não conseguiu avançar: x');
    };
    await h.ctl.evaluateAuto(status());
    expect(await paused('proj')).toBe(false); // esperando o momento livre: não segura nada
    await h.settle();
    await until(() => h.w.calls.includes('apply:fechado'));
    expect(h.w.closed).toBe(true);
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', phase: 'applying', holding: true });
    expect(await paused('proj')).toBe(true); // a pendência que vencer agora fica no disco
    release();
    await until(() => h.ctl.state().failure !== null);
    expect(h.w.closed).toBe(false);
    expect(await paused('proj')).toBe(false);
    expect(h.gate.holding()).toBe(false);
    expect(h.ctl.state().waiting).toBeNull();
  });

  it('automático que fechou e achou algo entrando: reabre e para de segurar; a versão nova segue esperando', async () => {
    const h = harness({ auto: true });
    h.w.onClose = () => void (h.w.chats = [busyChat('entrou')]);
    await h.ctl.evaluateAuto(status());
    await h.settle();
    await until(() => h.w.calls.includes('reopen'));
    expect(h.gate.holding()).toBe(false);
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', phase: 'waiting', holding: false });
  });

  it('automático: algo volta a trabalhar durante o npm → reabre e solta o que segurava, só falta reiniciar', async () => {
    const h = harness({ auto: true });
    h.w.onApply = async () => void (h.w.chats = [busyChat('voltou')]);
    await h.ctl.evaluateAuto(status());
    await h.settle();
    await until(() => h.w.calls.includes('reopen'));
    expect(h.gate.holding()).toBe(false);
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', phase: 'waiting', action: 'restart', holding: false });
  });

  it('sem vigia não arma; sem versão nova, também não', async () => {
    const a = harness({ auto: true, daemon: false });
    await a.ctl.evaluateAuto(status());
    expect(a.ctl.state().waiting).toBeNull();
    const b = harness({ auto: true });
    await b.ctl.evaluateAuto(status({ behind: 0 }));
    await b.ctl.evaluateAuto(status({ latest: null }));
    await b.ctl.evaluateAuto(status({ supported: false }));
    expect(b.ctl.state().waiting).toBeNull();
  });

  it('falhou: avisa, não repete a mesma versão (nem depois de reiniciar), e uma versão mais nova arma de novo', async () => {
    const h = harness({ auto: true });
    h.w.onApply = async () => {
      throw new UpdateError('há arquivos do Claudio’s Club mudados à mão: guarde ou desfaça (git stash) e tente de novo');
    };
    await h.ctl.evaluateAuto(status());
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.ctl.state().failure).toMatchObject({ mode: 'auto', kind: 'apply', target: 'v1.1.0' });
    expect(h.w.calls.filter((c) => c.startsWith('apply'))).toHaveLength(1);

    // As próximas buscas (6 h depois) acham a mesma versão: nada de laço.
    for (let i = 0; i < 3; i++) await h.ctl.evaluateAuto(status());
    expect(h.ctl.state().waiting).toBeNull();
    await sleep(30);
    expect(h.w.calls.filter((c) => c.startsWith('apply'))).toHaveLength(1);

    // Reiniciou: o arquivo guarda a versão barrada.
    const again = new ApplyWhenFree({ ...(h.ctl as unknown as { deps: ApplyWhenFreeDeps }).deps });
    await again.load();
    await again.evaluateAuto(status());
    expect(again.state().waiting).toBeNull();

    // Saiu uma versão mais nova: tenta.
    await again.evaluateAuto(status({ latest: 'v1.2.0' }));
    expect(again.state().waiting).toMatchObject({ mode: 'auto', target: 'v1.2.0' });
    again.cancel();
  });

  it('divergência na versão nova: avisa uma vez, em vez de ficar calado, e não repete', async () => {
    const h = harness({ auto: true });
    await h.ctl.evaluateAuto(status({ diverged: true }));
    expect(h.ctl.state()).toMatchObject({ waiting: null, failure: { mode: 'auto', kind: 'diverged', target: 'v1.1.0' } });
    await h.ctl.ack();
    await h.ctl.evaluateAuto(status({ diverged: true }));
    expect(h.ctl.state().failure).toBeNull();
  });

  it('falha de rede é passageira: avisa, mas a próxima busca tenta de novo', async () => {
    const h = harness({ auto: true });
    await h.ctl.evaluateAuto(status());
    h.w.status = status({ error: 'Could not resolve host' });
    await h.settle();
    await until(() => h.ctl.state().failure !== null);
    expect(h.ctl.state().failure).toMatchObject({ kind: 'fetch', mode: 'auto' });
    expect((await h.notice()).autoBlockedTarget).toBeNull();
    await h.ctl.evaluateAuto(status());
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', target: 'v1.1.0' });
    h.ctl.cancel();
  });

  it('desligar a opção desiste da espera; cancelar pelo dono não arma de novo a mesma versão', async () => {
    const h = harness({ auto: true });
    h.w.chats = [busyChat()];
    await h.ctl.evaluateAuto(status());
    expect(h.ctl.state().waiting).not.toBeNull();
    h.w.auto = false;
    await h.ctl.configChanged(false, null);
    expect(h.ctl.state().waiting).toBeNull();
    expect(h.w.calls).toEqual([]);

    h.w.auto = true;
    await h.ctl.configChanged(true, status());
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto' });
    h.ctl.cancel();
    expect(h.ctl.state().ended).toMatchObject({ kind: 'cancelled', mode: 'auto' });
    await h.ctl.evaluateAuto(status());
    expect(h.ctl.state().waiting).toBeNull();
  });

  it('a opção desligada entre armar e aplicar (a mão no arquivo): não fecha nem aplica', async () => {
    const h = harness({ auto: true });
    await h.ctl.evaluateAuto(status());
    h.w.auto = false;
    await h.settle();
    await until(() => h.ctl.state().waiting === null);
    expect(h.w.calls).toEqual(['fetch']);
  });

  it('alguém atualizou pelo terminal enquanto esperava: sem aviso de falha', async () => {
    const h = harness({ auto: true });
    await h.ctl.evaluateAuto(status());
    h.w.status = status({ current: 'v1.1.0', behind: 0 });
    await h.settle();
    await until(() => h.ctl.state().waiting === null);
    expect(h.ctl.state()).toMatchObject({ failure: null, done: null });
    expect(h.w.calls).toEqual(['fetch']);
  });

  it('um pedido manual toma o lugar da espera automática; um automático não toma o da manual', async () => {
    const h = harness({ auto: true });
    await h.ctl.evaluateAuto(status());
    expect(h.gate.holding()).toBe(false);
    await h.ctl.request({ action: 'update', maxMinutes: 20 });
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'manual', holding: true });
    expect(h.gate.holding()).toBe(true);
    await h.ctl.evaluateAuto(status());
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'manual' });
    h.ctl.cancel();
  });

  it('a mensagem que chega com a atualização automática na vez: a conferência de livre vale também aqui (reabre e espera)', async () => {
    const h = harness({ auto: true });
    await h.ctl.evaluateAuto(status());
    h.w.onFetch = () => {
      h.w.chats = [busyChat('dono-escreveu')];
      h.w.onFetch = () => {};
    };
    await h.settle();
    await until(() => h.w.calls.includes('reopen'));
    expect(h.w.calls).toEqual(['fetch', 'close', 'reopen']);
    expect(h.ctl.state().waiting).toMatchObject({ mode: 'auto', phase: 'waiting', left: { busy: 1 } });
    h.ctl.cancel();
  });
});
