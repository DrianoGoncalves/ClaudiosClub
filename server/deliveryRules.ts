// Os textos fixos da entrega: o que o funcionário recebe ao começar a tarefa (formato da entrega e as 2 linhas de escopo), o que o gestor declara no
// critério de pronto e a rubrica do revisor. Valem para todos os projetos e funcionários, nos dois motores: o texto é o mesmo (nada aqui depende do motor).
// Sem importações: o brief (`tasks.ts`) e a ficha (`staff/ficha.ts`) leem daqui, e a mesma frase não pode divergir entre eles.

/** A lista de arquivos do pedido é orientação, não limite. */
export const SCOPE_LINE =
  'A lista de arquivos do pedido é orientação, não limite: criar um helper ou um teste novo ligado à tarefa pode, com uma linha de justificativa na entrega; mudança fora do assunto da tarefa, não.';

/** Premissa do pedido que o código desmente: pergunta antes, não adapta por conta própria. */
export const PREMISE_LINE =
  'Se a premissa do pedido não bate com o código (o comportamento descrito já é outro no HEAD, o arquivo citado não existe etc.), mande a DÚVIDA antes de implementar, em vez de adaptar o pedido por conta própria.';

/** O fim da tarefa: a última mensagem é a entrega, neste formato e nesta ordem (igual no texto de início, na retomada e no handoff). */
export const DELIVERY_FORMAT = [
  'Quando terminar, a sua última mensagem é a entrega, curta e neste formato fixo, nesta ordem (o Claudio’s Club já anexa o critério de aceite e roda o tsc e os testes relacionados aos arquivos que você alterou, com comando, código de saída, contagem e a comparação com a base: não os copie nem os redigite):',
  '1. Critério de pronto: um item por linha, pelo NÚMERO ou por um trecho curto dele (sem copiar o texto do item), com feito, não feito ou parcial (e o motivo, se não for feito).',
  '2. Testes do tema: só os que VOCÊ rodou além dos relacionados que o Club anexa: os arquivos e a contagem (passaram e falharam), sem colar a saída; se não rodou nenhum além deles, escreva "só os relacionados".',
  '3. Prints: o caminho absoluto de cada um, com a hora, quando o critério pedir.',
  '4. O que ficou de fora e por quê.',
].join('\n');

/** As linhas que fecham o texto da tarefa (início, retomada na fila e handoff de troca de motor), na ordem em que entram. */
export const BRIEF_RULES: string[] = [SCOPE_LINE, PREMISE_LINE, DELIVERY_FORMAT];

/** Ficha do gestor: as provas exigidas vão no critério de pronto, só elas. */
export const REQUIRED_PROOFS_LINE =
  'Provas exigidas: o critério de pronto (acceptance) diz quais provas a entrega precisa trazer (ex.: prints em 360, claro e escuro; teste de X; docs/uso), e só elas. A revisão cobra o que o critério pede: falta de prova exigida reprova, prova que o critério não pede não. O tsc e os testes relacionados aos arquivos alterados o Claudio’s Club roda e anexa ao pedido de revisão (com comando, saída, contagem e a comparação com a base): não exija que quem executa os digite no critério de pronto. A entrega chega em formato fixo, sem repetir o que o Claudio’s Club já anexa (cada item do critério pelo número, com feito, não feito ou parcial, sem copiar o texto; testes do tema com arquivos e contagem, sem a saída; caminho absoluto e hora de cada print quando o critério pedir; o que ficou de fora).';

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
  '- Prova que depende de algo que nenhum agente tem (login do dono, deploy, produção, aparelho físico) é conferência do dono: não reprova, a entrega é aprovada e o item fica na tarefa para o dono conferir.',
  '- Prova que o critério exige e que não dá para produzir no ambiente de quem fez a tarefa (ex.: teclado virtual aberto em navegador sem janela) vira pergunta a quem pediu, não reprovação.',
  '- Provas do Claudio’s Club (tsc e testes relacionados, anexados ao pedido): quem executou não as redigita, e a falta delas no relato dele não reprova. Só falha NOVA (que não já falhava na base) e que vem dos arquivos da tarefa conta contra a entrega; erro de tsc ou falha de teste que já existia na base ou que não vem dos arquivos da tarefa é no máximo 🟡. Prova "não se aplica" não reprova. Prova "indisponível" por limitação do projeto (sem comando para rodar, lista de arquivos grande demais) não é falha da entrega, mas NÃO vale como prova passada: confira você mesmo o essencial dos arquivos da tarefa. A prova que falhou por fila cheia ou tempo esgotado nem chega a você: o Club a refaz antes de pedir a revisão.',
  '- Na dúvida sobre a premissa do pedido (o código já é outro, o arquivo citado não existe), pergunte em vez de reprovar.',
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
