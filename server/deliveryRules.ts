// Os textos fixos da entrega: o que o funcionário recebe ao começar a tarefa (formato da entrega e as 2 linhas de escopo), o que o gestor declara no
// critério de pronto e a rubrica do revisor. Valem para todos os projetos e funcionários, nos dois motores: o texto é o mesmo (nada aqui depende do motor).
// Sem importações: o brief (`tasks.ts`) e a ficha (`staff/ficha.ts`) leem daqui, e a mesma frase não pode divergir entre eles.

/** A lista de arquivos do pedido é orientação, não limite. */
export const SCOPE_LINE =
  'A lista de arquivos do pedido é orientação, não limite: criar um helper ou um teste novo ligado à tarefa pode, com uma linha de justificativa na entrega; mudança fora do assunto da tarefa, não.';

/** Premissa do pedido que o código desmente: pergunta antes, não adapta por conta própria. */
export const PREMISE_LINE =
  'Se a premissa do pedido não bate com o código (o comportamento descrito já é outro no HEAD, o arquivo citado não existe etc.), mande a DÚVIDA antes de implementar, em vez de adaptar o pedido por conta própria.';

/** Quem trabalha numa cópia git do card não cria outra: o executor e o revisor precisam olhar a mesma cópia (ver scripts/hooks/main-guard-lib.mjs). */
export const NO_OWN_WORKTREE =
  'Não crie worktree própria (`git worktree add`): se a base da cópia está velha ou falta algo nela, conte ao gestor como dúvida e siga no que não depende disso.';

/** O fim da tarefa: a última mensagem é a entrega, neste formato e nesta ordem (igual no texto de início, na retomada e no handoff). */
export const DELIVERY_FORMAT = [
  'Quando terminar, a sua última mensagem é a entrega, curta e neste formato fixo, nesta ordem (o Claudio’s Club já anexa o critério de aceite e roda o tsc e os testes relacionados aos arquivos que você alterou, com comando, código de saída, contagem e a comparação com a base: não os copie nem os redigite):',
  '1. Critério de pronto: um item por linha, pelo NÚMERO ou por um trecho curto dele (sem copiar o texto do item), com feito, não feito ou parcial (e o motivo, se não for feito).',
  '2. Testes do tema: só os que VOCÊ rodou além dos relacionados que o Club anexa: os arquivos e a contagem (passaram e falharam), sem colar a saída; se não rodou nenhum além deles, escreva "só os relacionados".',
  '3. Prints: o caminho absoluto de cada um, com a hora, quando o critério pedir.',
  '4. O que ficou de fora e por quê.',
].join('\n');

/**
 * Em card com provas automáticas, o executor roda dentro do turno só os testes que criou ou alterou; tsc e testes relacionados são do Claudio’s Club (Revisão).
 * Vaga da fila ocupada não segura a entrega: a negativa do hook (heavy-guard.mjs, MYCO_CARD_PROOFS) cai nos testes diretos do tema, e o teste novo dele entra nessa lista.
 */
export const PROOFS_RUN_LINE =
  'Em card com provas automáticas (tarefa do quadro que vai para Revisão com o tsc e os testes relacionados do Claudio’s Club), dentro do turno você roda só os testes que criou ou alterou (inclusive a checagem de mutação); o tsc e os testes relacionados ficam para as provas do Claudio’s Club. Se a fila de validação negar o seu teste (vaga ocupada), não espere nem repita: entregue, porque as provas do Club rodam os testes diretos do tema, e o teste novo que você criou entra nessa lista.';

/** As linhas que fecham o texto da tarefa (início, retomada na fila e handoff de troca de motor), na ordem em que entram. */
export const BRIEF_RULES: string[] = [SCOPE_LINE, PREMISE_LINE, PROOFS_RUN_LINE, DELIVERY_FORMAT];

/** Ficha do gestor: as provas exigidas vão no critério de pronto, só elas. */
export const REQUIRED_PROOFS_LINE =
  'Provas exigidas: o critério de pronto (acceptance) diz quais provas a entrega precisa trazer (ex.: prints em 360, claro e escuro; teste de X; docs/uso), e só elas. A revisão cobra o que o critério pede: falta de prova exigida reprova, prova que o critério não pede não. O tsc e os testes relacionados aos arquivos alterados o Claudio’s Club roda e anexa ao pedido de revisão (com comando, saída, contagem e a comparação com a base): não exija que quem executa os digite no critério de pronto. A entrega chega em formato fixo, sem repetir o que o Claudio’s Club já anexa (cada item do critério pelo número, com feito, não feito ou parcial, sem copiar o texto; testes do tema com arquivos e contagem, sem a saída; caminho absoluto e hora de cada print quando o critério pedir; o que ficou de fora).';

/** A partir de qual reprovação do card o ajuste exige a premissa (a 2ª seguida: a 1ª não). Não se detecta "mesma falha": o 🔴 não traz o item do critério, e classificar não vale o risco. */
export const PREMISE_FROM_ROUND = 2;

/** A linha que a resposta ao ajuste abre com a premissa testada (o Club e a rubrica a procuram por esta marca). */
export const PREMISE_TAG = 'PREMISSA:';

/** A resposta traz a linha `PREMISSA:` (no começo da linha, tolerando markdown em volta)? */
export const hasPremiseLine = (text: string): boolean => /^[\s>*_`#-]*PREMISSA\s*:/im.test(text);

/**
 * O que o ajuste de uma reprovação exige ANTES de qualquer novo ajuste, a partir da 2ª reprovação seguida do card (`round` = o número da reprovação); vazio na 1ª.
 * Quebra o ciclo de ajustes que repetem a mesma suposição errada (attack-the-premise). O texto vale para os dois motores.
 */
export function premiseDemand(round: number): string {
  if (round < PREMISE_FROM_ROUND) return '';
  return `Esta é a reprovação ${round} seguida deste card: o que foi tentado até aqui não bastou, e a premissa por trás das tentativas pode estar errada. ANTES de qualquer novo ajuste: (1) escreva em uma frase a premissa que as tentativas anteriores assumiram (o que se tomou como verdade, ex.: "o erro vem de X", "a prova rodava no arquivo Y"); (2) teste-a com uma observação que daria outro resultado se a premissa fosse falsa (rodar um comando, ler o código, reproduzir o erro) e anote o resultado; (3) só então ajuste, e se a observação derrubar a premissa, corrija a causa nova, não a antiga. Na entrega, a primeira linha da resposta é \`${PREMISE_TAG} <a frase> — observação: <o que você fez e o que viu>\`, antes das linhas por item.`;
}

/**
 * Ficha do gestor, junto das provas exigidas: o critério de pronto na medida do risco. O texto sai na ficha na hora de gerá-la (vale para ficha antiga, sem recontratar), e o cargo pronto de
 * Orquestrador(a) (shared/roles.ts) leva a mesma regra, mais curta.
 */
export const PROPORTIONAL_CRITERIA_LINE =
  'Critério de pronto proporcional ao risco: cada prova que você exige precisa de um método viável de comprovação no ambiente de quem faz a tarefa (ex.: não peça teclado virtual aberto em navegador sem janela); mudança visual pequena pede 1 print em 360 px, não a matriz completa de tamanhos e temas; não peça tsc nem testes quando o Claudio’s Club já os anexa ao pedido de revisão.';

/** A rubrica única do revisor (pedido de revisão e ficha do gestor): o que reprova e o que não reprova. */
export const REVIEW_RUBRIC = [
  'Rubrica da revisão (a mesma para quem revisa):',
  '- Reprova (🔴): bug, regressão, falha de segurança, item do critério de pronto não cumprido e falta de prova que o critério exige.',
  '- 🔴 só com prova: o comando que você executou e a saída que mostra a falha, ou o item do critério de pronto (ou o trecho do guia) que não foi cumprido, citando o trecho. Achado sem execução e sem item do critério, só de leitura ou suposição, é no máximo 🟡.',
  '- Não reprova (no máximo 🟡 ou 🟢): prova que o critério não pede (se valer a pena, vira follow-up) e arquivo fora da lista do pedido quando é do assunto (a lista é orientação, não limite); só escopo fora do assunto reprova.',
  '- Prova velha: um print (ou outra prova) só é velho se a própria tarefa alterou os arquivos da tela depois dele; edição de outra tarefa no mesmo arquivo não invalida a prova (no máximo 🟡). O pedido de revisão lista os arquivos da entrega que outra tarefa também alterou e avisa do print anterior à última edição da própria tarefa.',
  '- Todo 🔴 traz a sua base (5º campo da linha do bloco): item N do critério de pronto, bug, regressão, segurança ou conferência do dono. Sem base válida, ou com item N que o critério não tem, o Claudio’s Club o rebaixa a 🟡 e ele não reprova; exigência fora do critério não trava a tarefa.',
  '- Prova que depende de algo que ninguém da equipe tem (login do dono, deploy, produção, aparelho físico) é conferência do dono: não reprova, a entrega é aprovada e o item fica na tarefa para o dono conferir.',
  '- Prova que o critério exige e que não dá para produzir no ambiente de quem fez a tarefa (ex.: teclado virtual aberto em navegador sem janela) vira pergunta a quem pediu, não reprovação.',
  '- Provas do Claudio’s Club (tsc e testes relacionados, anexados ao pedido): quem executou não as redigita, e a falta delas no relato dele não reprova. Só falha NOVA (que não já falhava na base) e que vem dos arquivos da tarefa conta contra a entrega; erro de tsc ou falha de teste que já existia na base ou que não vem dos arquivos da tarefa é no máximo 🟡. Prova "não se aplica" não reprova. Prova "indisponível" por limitação do projeto (sem comando para rodar, lista de arquivos grande demais) não é falha da entrega, mas NÃO vale como prova passada: confira você mesmo o essencial dos arquivos da tarefa. Prova marcada REDUZIDA (lote menor de testes: arquivo central ou rodada anterior cortada por tempo) vale como passada só para os testes que rodou: o resto fica para o CI do PR e a junção, e você confere à mão o que os arquivos da tarefa fazem e esses testes não exercitam; não reprove só por ser reduzida. A prova que falhou por fila cheia ou tempo esgotado nem chega a você: o Club a refaz antes de pedir a revisão.',
  '- Na dúvida sobre a premissa do pedido (o código já é outro, o arquivo citado não existe), pergunte em vez de reprovar.',
  `- Entrega que responde à 2ª reprovação seguida do card (3ª rodada em diante): a resposta tem de trazer uma linha \`${PREMISE_TAG}\` com a premissa que as tentativas anteriores assumiram, escrita em uma frase, e a observação que a testou (algo que daria outro resultado se ela fosse falsa) com o resultado. Sem a premissa escrita e testada é 🔴 (a prova é a resposta sem a linha \`${PREMISE_TAG}\`, que o pedido de revisão já aponta), mesmo que o resto passe; a 1ª e a 2ª rodada não são cobradas.`,
].join('\n');

/**
 * As regras-base de todo subagent que o Club gera ou alimenta (Claude e Codex): o agent começa sem a ficha, então o que vale para ele vai junto da
 * definição do agent. Até 10 linhas: o texto é o mesmo nos dois motores (ver `renderCodexAgentToml`, e `playbookAgents` no Claude).
 */
export const SUBAGENT_BASE_RULES = [
  'Regras-base (valem para todo agent do Claudio’s Club):',
  '1. O critério de pronto de quem te chamou é o critério inteiro: não crie checagem própria além dele.',
  '2. Problema que já existia antes da sua tarefa: uma linha no relato, sem bloquear a entrega.',
  '3. Prove no artefato real: comando rodado com a saída lida, arquivo aberto. "Compila" ou o seu próprio relato não é prova.',
  '4. Não pergunte ao usuário: se falta decisão, pare e devolva uma linha começando com DÚVIDA: para quem te chamou.',
  '5. Marque o que afirma: medido (você viu), inferido (deduziu do código) ou chute (não verificou).',
].join('\n');
