import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Engine, StaffProfile } from '../shared/model';
import { BRIEF_RULES, DELIVERY_FORMAT, hasPremiseLine, PREMISE_LINE, PREMISE_TAG, premiseDemand, PROOFS_RUN_LINE, PROPORTIONAL_CRITERIA_LINE, REQUIRED_PROOFS_LINE, REVIEW_RUBRIC, SCOPE_LINE, SUBAGENT_BASE_RULES } from '../server/deliveryRules';
import { BUILTIN_ROLES } from '../shared/roles';
import { renderFicha, type FichaContext } from '../server/staff/ficha';
import { TaskService } from '../server/tasks';
import { removeTemp } from './support/tmp';

// Entrega em formato fixo, provas exigidas e rubrica única do revisor (t-a7dc60): vale para todos os projetos e funcionários, nos dois motores, e por isso está no
// servidor (brief da tarefa, pedido de revisão e ficha do gestor), não em preset de cargo.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-delivery-'));
});
afterAll(() => removeTemp(root));

const ENGINES: Engine[] = ['claude', 'codex'];

describe('os textos fixos', () => {
  it('o formato da entrega tem os 4 itens, nesta ordem (o tsc e os testes relacionados saíram: o Club os anexa)', () => {
    const lines = DELIVERY_FORMAT.split('\n');
    expect(lines[0]).toBe(
      'Quando terminar, a sua última mensagem é a entrega, curta e neste formato fixo, nesta ordem (o Claudio’s Club já anexa o critério de aceite e roda o tsc e os testes relacionados aos arquivos que você alterou, com comando, código de saída, contagem e a comparação com a base: não os copie nem os redigite):',
    );
    expect(lines[1]).toMatch(/^1\. Critério de pronto: um item por linha, pelo NÚMERO ou por um trecho curto dele \(sem copiar o texto do item\), com feito, não feito ou parcial/);
    expect(lines[2]).toBe('2. Testes do tema: só os que VOCÊ rodou além dos relacionados que o Club anexa: os arquivos e a contagem (passaram e falharam), sem colar a saída; se não rodou nenhum além deles, escreva "só os relacionados".');
    expect(lines[3]).toBe('3. Prints: o caminho absoluto de cada um, com a hora, quando o critério pedir.');
    expect(lines[4]).toBe('4. O que ficou de fora e por quê.');
    expect(lines).toHaveLength(5);
    expect(DELIVERY_FORMAT).not.toMatch(/^\d\. tsc/m); // o executor não digita mais o tsc
  });

  it('o formato enxuto: não pede o texto do critério, nem a saída dos testes, nem o tsc (o Club já anexa), mas mantém a contagem dos testes do tema', () => {
    expect(DELIVERY_FORMAT).not.toContain('cada item do critério de aceite'); // a cópia do critério saiu: o número ou um trecho curto basta
    expect(DELIVERY_FORMAT).toContain('não os copie nem os redigite');
    expect(DELIVERY_FORMAT).toContain('sem colar a saída');
    expect(DELIVERY_FORMAT).toContain('a contagem (passaram e falharam)'); // os testes do tema que o executor rodou além dos relacionados: o Club não os vê
    expect(DELIVERY_FORMAT).toContain('o caminho absoluto de cada um, com a hora');
    expect(DELIVERY_FORMAT).not.toMatch(/revisor/i); // a ficha do Codex não pode ter a palavra, e o texto vale para os dois motores
    expect(REQUIRED_PROOFS_LINE).toContain('cada item do critério pelo número, com feito, não feito ou parcial, sem copiar o texto');
    expect(REQUIRED_PROOFS_LINE).toContain('testes do tema com arquivos e contagem, sem a saída');
    expect(REQUIRED_PROOFS_LINE).toContain('caminho absoluto e hora de cada print quando o critério pedir');
    expect(REQUIRED_PROOFS_LINE).toContain('O tsc e os testes relacionados aos arquivos alterados o Claudio’s Club roda e anexa ao pedido de revisão');
    expect(REQUIRED_PROOFS_LINE).not.toContain('tsc em uma linha');
  });

  it('as 2 linhas do brief: escopo é orientação (helper/teste novo ligado à tarefa pode, com justificativa; fora do assunto, não) e premissa que não bate = DÚVIDA antes de implementar', () => {
    expect(SCOPE_LINE).toContain('A lista de arquivos do pedido é orientação, não limite');
    expect(SCOPE_LINE).toContain('helper ou um teste novo ligado à tarefa pode, com uma linha de justificativa na entrega');
    expect(SCOPE_LINE).toContain('mudança fora do assunto da tarefa, não');
    expect(PREMISE_LINE).toContain('Se a premissa do pedido não bate com o código');
    expect(PREMISE_LINE).toContain('o comportamento descrito já é outro no HEAD, o arquivo citado não existe');
    expect(PREMISE_LINE).toContain('mande a DÚVIDA antes de implementar');
    expect(BRIEF_RULES).toEqual([SCOPE_LINE, PREMISE_LINE, PROOFS_RUN_LINE, DELIVERY_FORMAT]);
  });

  it('o brief do executor (os dois motores recebem o mesmo texto): em card com provas, só os testes que criou ou alterou; tsc e relacionados são das provas do Club; negativa da fila não segura a entrega', () => {
    expect(BRIEF_RULES).toContain(PROOFS_RUN_LINE);
    expect(PROOFS_RUN_LINE).toContain('Em card com provas automáticas');
    expect(PROOFS_RUN_LINE).toContain('dentro do turno você roda só os testes que criou ou alterou (inclusive a checagem de mutação)');
    expect(PROOFS_RUN_LINE).toContain('o tsc e os testes relacionados ficam para as provas do Claudio’s Club');
    expect(PROOFS_RUN_LINE).toContain('Se a fila de validação negar o seu teste (vaga ocupada), não espere nem repita: entregue');
    expect(PROOFS_RUN_LINE).toContain('o teste novo que você criou entra nessa lista');
  });

  it('a rubrica: o que reprova, o que não reprova e a dúvida sobre a premissa', () => {
    expect(REVIEW_RUBRIC).toContain('- Reprova (🔴): bug, regressão, falha de segurança, item do critério de pronto não cumprido e falta de prova que o critério exige.');
    expect(REVIEW_RUBRIC).toContain('- Não reprova (no máximo 🟡 ou 🟢): prova que o critério não pede (se valer a pena, vira follow-up)');
    expect(REVIEW_RUBRIC).toContain('só escopo fora do assunto reprova');
    expect(REVIEW_RUBRIC).toContain('Na dúvida sobre a premissa do pedido (o código já é outro, o arquivo citado não existe), pergunte em vez de reprovar.');
  });

  it('a premissa na 2ª reprovação seguida: a exigência só existe da 2ª em diante, e a rubrica reprova a 3ª rodada sem a premissa escrita e testada', () => {
    expect(premiseDemand(0)).toBe('');
    expect(premiseDemand(1)).toBe('');
    for (const round of [2, 3, 7]) {
      const text = premiseDemand(round);
      expect(text).toContain(`Esta é a reprovação ${round} seguida deste card`);
      expect(text).toContain('escreva em uma frase a premissa que as tentativas anteriores assumiram');
      expect(text).toContain('teste-a com uma observação que daria outro resultado se a premissa fosse falsa');
      expect(text).toContain('`PREMISSA: <a frase> — observação:');
    }
    expect(REVIEW_RUBRIC).toContain('Entrega que responde à 2ª reprovação seguida do card (3ª rodada em diante)');
    expect(REVIEW_RUBRIC).toContain('Sem a premissa escrita e testada é 🔴');
    expect(REVIEW_RUBRIC).toContain('a 1ª e a 2ª rodada não são cobradas');
    expect(REVIEW_RUBRIC).toContain(PREMISE_TAG);
  });

  it('hasPremiseLine acha a linha PREMISSA: no começo de uma linha (markdown em volta vale), e não o texto solto', () => {
    expect(hasPremiseLine('PREMISSA: x — observação: y\nR1: feito')).toBe(true);
    expect(hasPremiseLine('R1: feito\n**PREMISSA:** x')).toBe(true);
    expect(hasPremiseLine('> premissa: x')).toBe(true);
    expect(hasPremiseLine('R1: feito — a premissa: era outra')).toBe(false);
    expect(hasPremiseLine('')).toBe(false);
  });

  it('a rubrica: 🔴 só com prova (comando + saída, ou item do critério citado); sem execução nem item do critério é no máximo 🟡', () => {
    expect(REVIEW_RUBRIC).toContain('- 🔴 só com prova: o comando que você executou e a saída que mostra a falha, ou o item do critério de pronto (ou o trecho do guia) que não foi cumprido, citando o trecho.');
    expect(REVIEW_RUBRIC).toContain('Achado sem execução e sem item do critério, só de leitura ou suposição, é no máximo 🟡.');
    // Vem antes do que não reprova e depois do que reprova: a rubrica lê de cima para baixo.
    expect(REVIEW_RUBRIC.indexOf('- Reprova (🔴)')).toBeLessThan(REVIEW_RUBRIC.indexOf('- 🔴 só com prova'));
    expect(REVIEW_RUBRIC.indexOf('- 🔴 só com prova')).toBeLessThan(REVIEW_RUBRIC.indexOf('- Não reprova'));
  });

  it('a rubrica (t-7e8c79): print só é velho por edição da PRÓPRIA tarefa, e prova impossível de produzir vira pergunta, não reprovação', () => {
    expect(REVIEW_RUBRIC).toContain('só é velho se a própria tarefa alterou os arquivos da tela depois dele; edição de outra tarefa no mesmo arquivo não invalida a prova (no máximo 🟡)');
    expect(REVIEW_RUBRIC).toContain('O pedido de revisão lista os arquivos da entrega que outra tarefa também alterou e avisa do print anterior à última edição da própria tarefa');
    expect(REVIEW_RUBRIC).toContain('não dá para produzir no ambiente de quem fez a tarefa (ex.: teclado virtual aberto em navegador sem janela) vira pergunta a quem pediu, não reprovação');
    expect(REVIEW_RUBRIC).not.toMatch(/revisor/i); // vai na ficha do Codex também
  });

  it('o critério proporcional ao risco: método viável no ambiente de quem faz, 1 print em 360 px para mudança visual pequena, sem pedir o que o Club já anexa', () => {
    expect(PROPORTIONAL_CRITERIA_LINE).toContain('cada prova que você exige precisa de um método viável de comprovação no ambiente de quem faz a tarefa (ex.: não peça teclado virtual aberto em navegador sem janela)');
    expect(PROPORTIONAL_CRITERIA_LINE).toContain('mudança visual pequena pede 1 print em 360 px, não a matriz completa de tamanhos e temas');
    expect(PROPORTIONAL_CRITERIA_LINE).toContain('não peça tsc nem testes quando o Claudio’s Club já os anexa ao pedido de revisão');
    expect(PROPORTIONAL_CRITERIA_LINE).not.toMatch(/pesquisador|executor|revisor/i); // vai na ficha do Codex também
  });

  it('a rubrica das provas do Club: não cobra do executor, só falha nova que toca a tarefa conta, o resto é no máximo 🟡, indisponível não reprova nem consome rodada', () => {
    expect(REVIEW_RUBRIC).toContain('Provas do Claudio’s Club (tsc e testes relacionados, anexados ao pedido): quem executou não as redigita, e a falta delas no relato dele não reprova.');
    expect(REVIEW_RUBRIC).toContain('Só falha NOVA (que não já falhava na base) e que vem dos arquivos da tarefa conta contra a entrega');
    expect(REVIEW_RUBRIC).toContain('erro de tsc ou falha de teste que já existia na base ou que não vem dos arquivos da tarefa é no máximo 🟡');
    expect(REVIEW_RUBRIC).toContain('Prova "não se aplica" não reprova. Prova "indisponível" por limitação do projeto');
    expect(REVIEW_RUBRIC).toContain('NÃO vale como prova passada');
    expect(REVIEW_RUBRIC).toContain('A prova que falhou por fila cheia ou tempo esgotado nem chega a você');
    expect(REVIEW_RUBRIC).not.toContain('não consome rodada'); // a prova indisponível já não é desculpa para aprovar pelo diff
    // Os dois textos entram na ficha do gestor, e a do Codex não pode ter estas palavras (tests/codexEngine.test.ts: "no Codex a ficha não manda usar Agent…").
    for (const text of [REVIEW_RUBRIC, REQUIRED_PROOFS_LINE]) expect(text).not.toMatch(/pesquisador|executor|revisor/i);
  });
});

// As regras-base de todo subagent do Club (t-846b60): o texto é guardado linha a linha, porque o agent não tem a ficha e cada linha é uma regra.
describe('as regras-base dos subagents', () => {
  it('são 5 regras numeradas, com cabeçalho, em no máximo 10 linhas', () => {
    const lines = SUBAGENT_BASE_RULES.split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe('Regras-base (valem para todo agent do Claudio’s Club):');
    expect(lines[1]).toBe('1. O critério de pronto de quem te chamou é o critério inteiro: não crie checagem própria além dele.');
    expect(lines[2]).toBe('2. Problema que já existia antes da sua tarefa: uma linha no relato, sem bloquear a entrega.');
    expect(lines[3]).toBe('3. Prove no artefato real: comando rodado com a saída lida, arquivo aberto. "Compila" ou o seu próprio relato não é prova.');
    expect(lines[4]).toBe('4. Não pergunte ao usuário: se falta decisão, pare e devolva uma linha começando com DÚVIDA: para quem te chamou.');
    expect(lines[5]).toBe('5. Marque o que afirma: medido (você viu), inferido (deduziu do código) ou chute (não verificou).');
    expect(lines.length).toBeLessThanOrEqual(10);
  });
});

describe('o brief da tarefa (nos dois motores): começo, retomada na fila e handoff', () => {
  const ana = (engine: Engine) => ({ id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false, engine }) as StaffProfile;

  async function club(name: string, engine: Engine, over: Partial<StaffProfile> = {}) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, '.myco', 'tasks.json');
    const sent: string[] = [];
    const sentTo: string[] = [];
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => (id === 'ana-1' ? { ...ana(engine), ...over } : null),
      readLimit: async () => null, // sem limite em nenhum motor: só a troca que o teste pede (onLimit) acontece
      send: async (_p, _s, text) => (sent.push(text), 's-1'),
      sendTo: async (_p, session, _s, text) => (sentTo.push(text), session),
      branchFor: async () => null,
      isWorking: () => false,
      isSessionWorking: () => false,
      apiUrl: 'http://127.0.0.1:4848',
      sandboxApiUrl: 'http://127.0.0.2:4848',
    });
    const edit = async (id: string, fn: (t: Record<string, any>) => void) => {
      const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
      fn(all.find((t) => t.id === id)!);
      await fs.writeFile(file, JSON.stringify(all));
    };
    return { svc, sent, sentTo, edit };
  }

  const brief = (text: string) => {
    expect(text).toContain(SCOPE_LINE);
    expect(text).toContain(PREMISE_LINE);
    expect(text).toContain(DELIVERY_FORMAT);
    // Nesta ordem, no fim do texto, depois do critério de aceite e da linha de cancelar.
    expect(text.indexOf(SCOPE_LINE)).toBeLessThan(text.indexOf(PREMISE_LINE));
    expect(text.indexOf(PREMISE_LINE)).toBeLessThan(text.indexOf(DELIVERY_FORMAT));
    expect(text.trimEnd().endsWith('4. O que ficou de fora e por quê.')).toBe(true);
    expect(text).not.toContain('responda com um resumo curto do que foi feito e do que falta'); // o fim antigo saiu
  };

  it.each(ENGINES)('texto de início, ficha no %s: a lista de arquivos é orientação, DÚVIDA se a premissa não bate e a entrega em formato fixo', async (engine) => {
    const c = await club(`inicio-${engine}`, engine);
    const t = (await c.svc.create('p', { title: 'Botão', description: 'Pedido do botão.', acceptance: 'O botão exporta CSV.', staffId: 'ana-1' }))!;
    await c.svc.start('p', t.id);
    brief(c.sent[0]!);
    expect(c.sent[0]!.indexOf('Critério de aceite: O botão exporta CSV.')).toBeLessThan(c.sent[0]!.indexOf(SCOPE_LINE));
    // O que é do motor (o endereço da API de cancelar) segue sendo do motor; o resto do texto é o mesmo.
    expect(c.sent[0]).toContain(engine === 'codex' ? 'http://127.0.0.2:4848/api/projects/p/tasks/' : 'http://127.0.0.1:4848/api/projects/p/tasks/');
  });

  it('o texto é o mesmo nos dois motores, fora o endereço da API', async () => {
    const texts: string[] = [];
    const cancels: string[] = [];
    for (const engine of ENGINES) {
      const c = await club(`igual-${engine}`, engine);
      const t = (await c.svc.create('p', { title: 'Botão', description: 'Pedido do botão.', acceptance: 'Critério.', staffId: 'ana-1' }))!;
      await c.svc.start('p', t.id);
      const lines = c.sent[0]!.replace(/http:\/\/127\.0\.0\.\d:4848/g, '<api>').replace(/t-[0-9a-f]{6}/g, 't-x').split('\n');
      // A linha de cancelar é a única que muda: no Claude aponta a ferramenta do MCP `myco-tarefa` (o curl de cancelar é barrado pelo classificador do modo auto), no Codex segue o curl.
      cancels.push(lines.find((l) => l.startsWith('Cancelar esta tarefa'))!);
      texts.push(lines.map((l) => (l.startsWith('Cancelar esta tarefa') ? '<cancelar>' : l)).join('\n'));
    }
    expect(texts[0]).toBe(texts[1]);
    const [claude, codex] = [cancels[0]!, cancels[1]!];
    expect(claude).toContain('`mcp__myco-tarefa__tarefa_cancelar`');
    expect(claude).toContain('se ela faltar ou falhar, use o curl `curl -s -X POST');
    expect(codex).not.toContain('mcp__myco-tarefa');
    expect(codex).toContain('cancele pela API do Claudio’s Club com `curl -s -X POST');
    // O fim é o mesmo nos dois (quando cancelar e quando não).
    for (const l of [claude, codex]) expect(l).toContain('e pare por aí, sem mais nada.');
  });

  it.each(ENGINES)('retomada na fila (o card voltou para "a fazer"), %s: o mesmo fim', async (engine) => {
    const c = await club(`retomada-${engine}`, engine);
    const t = (await c.svc.create('p', { acceptance: '1. ok', title: 'Refazer', description: 'Refaça a tela.', staffId: 'ana-1' }))!;
    await c.svc.start('p', t.id);
    await c.edit(t.id, (x) => {
      x.status = 'todo';
      x.queuedAt = null;
    });
    await c.svc.tick();
    expect(c.sentTo).toHaveLength(1);
    expect(c.sentTo[0]).toContain('voltou para "A fazer"');
    brief(c.sentTo[0]!);
  });

  // A troca de motor no meio do turno (onLimit) abre a conversa nova com o handoff, que termina com o mesmo fim do texto de início. O teste dispara a troca de verdade e lê o
  // texto enviado à conversa nova (sent[1]; sent[0] é o início na antiga), em vez de casar o código-fonte: a linha do plano (planLineOf) entra no meio do fim e o regex quebrou.
  const PLAN_LINE = 'Esta tarefa pede o plano primeiro: nesta rodada NÃO edite arquivos';
  const OPEN_PLAN = { title: 'Botão', description: 'Pedido do botão.', acceptance: 'Critério.', staffId: 'ana-1' } as const;

  /** Abre o card, deixa o motor da ficha bater no limite no meio do turno e devolve o handoff que foi para a conversa nova (e o id do card). */
  async function handoff(name: string, engine: Engine, input: Record<string, unknown>, over: Partial<StaffProfile> = {}, edit?: (x: Record<string, any>) => void) {
    const to: Engine = engine === 'claude' ? 'codex' : 'claude';
    const c = await club(name, engine, { fallback: { engine: to, model: 'modelo-2' }, ...over });
    const t = (await c.svc.create('p', { acceptance: '1. ok', ...OPEN_PLAN, ...input }))!;
    await c.svc.start('p', t.id);
    if (edit) await c.edit(t.id, edit);
    await c.svc.onLimit({ sessionId: 's-1', engine, hit: { resetsAt: Date.now() + 2 * 3_600_000, window: 'five_hour' } });
    expect(c.sent).toHaveLength(2); // o início na conversa antiga e o handoff na nova
    return { text: c.sent[1]!, to, id: t.id };
  }

  it.each(ENGINES)('handoff da troca de motor (ficha %s): leva o mesmo fim (cancelar com o endereço do motor novo + as 3 regras do brief), e a conversa nova é a que entrega', async (engine) => {
    const { text, to, id } = await handoff(`handoff-fim-${engine}`, engine, {});
    brief(text);
    const cancel = text.indexOf(`Cancelar esta tarefa (id \`${id}\`)`);
    expect(cancel).toBeGreaterThan(text.indexOf('## O que fazer')); // o fim vem depois das instruções do handoff
    expect(cancel).toBeLessThan(text.indexOf(SCOPE_LINE)); // e a linha de cancelar, antes das regras do brief, como no texto de início
    expect(text).toContain(to === 'codex' ? 'http://127.0.0.2:4848/api/projects/p/tasks/' : 'http://127.0.0.1:4848/api/projects/p/tasks/');
    expect(text).not.toContain(PLAN_LINE); // card sem pedido de plano: nada a mais no fim
  });

  it.each(ENGINES)('handoff da troca de motor (ficha %s), card plano-primeiro sem plano aprovado: a linha do plano entra, entre as instruções e a linha de cancelar', async (engine) => {
    const { text, id } = await handoff(`handoff-plano-${engine}`, engine, { planFirst: true });
    expect(text.split(PLAN_LINE)).toHaveLength(2); // uma vez só
    expect(text.indexOf(PLAN_LINE)).toBeGreaterThan(text.indexOf('## O que fazer'));
    expect(text.indexOf(PLAN_LINE)).toBeLessThan(text.indexOf(`Cancelar esta tarefa (id \`${id}\`)`));
    brief(text); // e o fim continua o mesmo
  });

  it('handoff da troca de motor: o pedido de plano na descrição (sem o campo) também leva a linha do plano', async () => {
    const { text } = await handoff('handoff-plano-descricao', 'claude', { description: 'PLANO PRIMEIRO: proponha antes de editar.' });
    expect(text).toContain(PLAN_LINE);
  });

  it('handoff da troca de motor: sem a linha do plano quando o plano já foi aprovado, quando o campo dispensa e quando a ficha só planeja', async () => {
    const aprovado = await handoff('handoff-plano-aprovado', 'claude', { planFirst: true }, {}, (x) => {
      x.plan = 'Plano aprovado: mudar o botão.';
    });
    expect(aprovado.text).not.toContain(PLAN_LINE);
    const dispensado = await handoff('handoff-plano-dispensado', 'claude', { planFirst: false, description: 'PLANO PRIMEIRO, mas o dono dispensou.' });
    expect(dispensado.text).not.toContain(PLAN_LINE);
    const soPlaneja = await handoff('handoff-plano-ficha-plan', 'claude', { planFirst: true }, { autonomy: 'plan' });
    expect(soPlaneja.text).not.toContain(PLAN_LINE); // a ficha "só planeja" já tem o plano pelo cartão da conversa
    brief(soPlaneja.text);
  });
});

describe('a ficha do gestor (seção de equipe), nos dois motores', () => {
  const profile = (engine: Engine) =>
    ({
      id: 'gio-1',
      projectId: 'proj-x',
      name: 'Gio',
      role: 'Orquestrador(a)',
      engine,
      mission: 'Passar o trabalho',
      autonomy: 'acceptEdits',
      agents: [],
      skills: [],
      knowledge: [],
      rules: [],
      worktree: false,
      servers: [],
      sessions: [],
      reportsTo: [],
    }) as unknown as StaffProfile;
  const ctx = (over: Partial<FichaContext> = {}): FichaContext => ({
    company: 'Acme',
    projectName: 'painel',
    projectPath: 'C:\\www\\painel',
    managerNames: [],
    fichaPath: '.myco\\staff\\gio-1.md',
    memoryPath: '.myco\\staff\\gio-1.memory.md',
    mycoUrl: 'http://127.0.0.1:4848',
    team: [{ id: 'ana-1', name: 'Ana', role: 'Back-end', mission: 'Servidor.' }],
    ...over,
  });

  it.each(ENGINES)('pede que o critério de pronto diga as provas exigidas, e só elas (%s)', (engine) => {
    const md = renderFicha(profile(engine), ctx());
    expect(md).toContain(REQUIRED_PROOFS_LINE);
    expect(REQUIRED_PROOFS_LINE).toContain('o critério de pronto (acceptance) diz quais provas a entrega precisa trazer (ex.: prints em 360, claro e escuro; teste de X; docs/uso), e só elas');
    expect(REQUIRED_PROOFS_LINE).toContain('prova que o critério não pede não');
    // Dentro da seção de equipe, antes de "Para passar uma tarefa" (que fala do campo acceptance).
    expect(md.indexOf('## Sua equipe')).toBeLessThan(md.indexOf(REQUIRED_PROOFS_LINE));
    expect(md.indexOf(REQUIRED_PROOFS_LINE)).toBeLessThan(md.indexOf('Para passar uma tarefa:'));
  });

  it.each(ENGINES)('a parte de revisão traz a rubrica única, e não manda mais "pedir" a prova que faltou (%s)', (engine) => {
    const md = renderFicha(profile(engine), ctx());
    const review = md.slice(md.indexOf('Quem confere a tarefa que você passa é você.'));
    expect(review).toContain(REVIEW_RUBRIC);
    expect(review).toContain('falta de prova que o critério exigia reprova (pela rubrica abaixo)');
    expect(md).not.toContain('se faltar prova, peça');
  });

  // A regra vale para a ficha que já existe, sem recontratar: o texto sai na hora de gerar a ficha, não da cópia das regras do cargo que o perfil guardou.
  const NEW_ROLE_RULE = 'Critério de pronto proporcional ao risco: cada prova exigida precisa';
  const orchestrator = () => BUILTIN_ROLES.find((r) => r.id === 'orquestrador')!;

  it.each(ENGINES)('o critério proporcional entra na ficha de quem passa tarefa, também na ficha antiga (sem a regra no perfil), %s', (engine) => {
    const old = orchestrator().rules.filter((r) => !r.startsWith(NEW_ROLE_RULE));
    expect(old.length).toBe(orchestrator().rules.length - 1); // a ficha "antiga" é o cargo sem a regra nova
    const md = renderFicha({ ...profile(engine), rules: old }, ctx());
    expect(md).not.toContain(NEW_ROLE_RULE);
    expect(md).toContain(PROPORTIONAL_CRITERIA_LINE);
    expect(md).toContain(REVIEW_RUBRIC); // e a rubrica com as duas regras novas (print velho só por edição da própria tarefa; prova impossível vira pergunta)
    // Na seção de equipe, junto das provas exigidas e antes de "Para passar uma tarefa".
    expect(md.indexOf(REQUIRED_PROOFS_LINE)).toBeLessThan(md.indexOf(PROPORTIONAL_CRITERIA_LINE));
    expect(md.indexOf(PROPORTIONAL_CRITERIA_LINE)).toBeLessThan(md.indexOf('Para passar uma tarefa:'));
  });

  it.each(ENGINES)('o cargo pronto de Orquestrador(a) traz a regra, e a ficha feita dele a mostra (%s)', (engine) => {
    const rule = orchestrator().rules.find((r) => r.startsWith(NEW_ROLE_RULE));
    expect(rule).toContain('método viável de comprovação no ambiente de quem faz a tarefa (não peça teclado virtual aberto em navegador sem janela)');
    expect(rule).toContain('mudança visual pequena pede 1 print em 360 px, não a matriz completa de tamanhos e temas');
    expect(rule).toContain('não peça tsc nem testes quando o Claudio’s Club já os anexa ao pedido de revisão');
    expect(rule).not.toMatch(/revisor/i);
    const md = renderFicha({ ...profile(engine), rules: orchestrator().rules }, ctx());
    expect(md).toContain(rule!);
    expect(md).toContain(PROPORTIONAL_CRITERIA_LINE);
  });

  it('sem equipe, não há seção de equipe (nem provas exigidas nem rubrica); a seção Entrega de quem recebe tarefa segue o formato fixo', () => {
    const solo = renderFicha(profile('claude'), ctx({ team: [] }));
    expect(solo).not.toContain(REQUIRED_PROOFS_LINE);
    expect(solo).not.toContain(PROPORTIONAL_CRITERIA_LINE);
    expect(solo).not.toContain(REVIEW_RUBRIC);
    const worker = renderFicha(profile('claude'), ctx({ team: [], managerNames: ['Denzel'] }));
    expect(worker).toContain('no formato fixo do texto da tarefa');
    expect(worker).toContain('os prints (caminho) quando o critério pedir');
    expect(worker).not.toContain('onde estão os prints');
  });
});

describe('a rubrica no pedido de revisão (revisor do card, do quadro ou gestor; nos dois motores)', () => {
  const people = (engine: Engine): Record<string, StaffProfile> => ({
    'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    'rev-1': { id: 'rev-1', name: 'Rui', role: 'Revisor', autonomy: 'acceptEdits', worktree: false, engine } as StaffProfile,
  });

  it.each(ENGINES)('o pedido traz a rubrica, depois da instrução de avaliar só o que é da tarefa e antes do formato do veredito (revisor no %s)', async (engine) => {
    const dir = path.join(root, `revisao-${engine}`);
    await fs.mkdir(dir, { recursive: true });
    const sent: string[] = [];
    const p = people(engine);
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => p[id] ?? null,
      send: async (_p, _s, text) => (sent.push(text), 's-1'),
      sendTo: async (_p, session) => session,
      branchFor: async () => null,
      isWorking: () => false,
      isSessionWorking: () => false,
      lastText: () => null,
      notify: async () => {},
      hasAsk: () => false,
      answerAsk: () => false,
      awaitingLimit: async () => false,
      apiUrl: 'http://127.0.0.1:4848',
    });
    const t = (await svc.create('p', { title: 'Tela A', description: 'Pedido.', acceptance: 'Prints em 360.', staffId: 'ana-1' }))!;
    await svc.requestReview('p', t.id, 'rev-1');
    const text = sent[0]!;
    expect(text).toContain(REVIEW_RUBRIC);
    expect(text.indexOf('Avalie só o que é desta tarefa')).toBeLessThan(text.indexOf(REVIEW_RUBRIC));
    expect(text.indexOf(REVIEW_RUBRIC)).toBeLessThan(text.indexOf('Responda com APROVADO ou REPROVADO na primeira linha'));
    // O que já valia segue valendo: só 🔴 reprova.
    expect(text).toContain('REPROVADO só se houver algum 🔴');
    // A ficha de quem revisa não precisa ter mudado (o texto sai na hora do pedido): print velho só por edição da própria tarefa, e prova impossível vira pergunta.
    expect(text).toContain('só é velho se a própria tarefa alterou os arquivos da tela depois dele; edição de outra tarefa no mesmo arquivo não invalida a prova (no máximo 🟡)');
    expect(text).toContain('vira pergunta a quem pediu, não reprovação');
  });
});
