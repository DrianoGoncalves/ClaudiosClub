# Design system: botões

Dona: Belchior (design system). Aplicar nas telas é do front-end. Tokens e classes em `client/src/styles.css` (bloco "botões: hierarquia" no fim).

## Hierarquia

| Nível | Classe | Quando | Exemplo |
|---|---|---|---|
| Primária | `btn-primary` (preenchida) | Ação que destrava o fluxo ou depende do dono. No máximo 1 por painel/região. Sem pendência do dono, é a próxima ação natural. | `Aprovar entrega`, `Responder dúvida`, `Começar` |
| Secundária | `btn-secondary` (contorno) | Alternativas | `Delegar revisão`, `Abrir conversa`, `Editar` |
| Mais | "⋯" (`chat-more-btn`, `hr-more`) | Ações raras | mover, reabrir, tirar da fila |
| Destrutiva | `btn-secondary is-danger` + confirmação | Cancelar, apagar, revogar. Nunca primária; dentro de "⋯" quando não é o objetivo do painel. | `Apagar projeto` |

```html
<div class="actions"> <!-- ActionBar -->
  <button class="btn-secondary chat-more-btn">⋯</button>
  <button class="btn-secondary">Delegar revisão</button>
  <button class="btn-secondary is-danger">Cancelar tarefa</button>
  <button class="btn-primary">Aprovar entrega</button>
</div>
```

## Regras
- Ordem fixa [⋯] [secundárias] [primária]. Primária à direita no desktop; no celular, largura total e embaixo.
- Rótulo verbo + objeto. Nunca "OK" ou "Confirmar" soltos.
- Primária desabilitada mostra o motivo ao lado. Durante o envio: "enviando…" e sem clique duplo.
- Tamanho único: primária e secundária têm a mesma altura (`--btn-h`, 28 px) em qualquer tela, inclusive no celular (decisão do dono em 2026-11-21; antes o celular tinha 44 px). A primária se destaca só pela cor de fundo. Foco visível: contorno 2 px `--ink-blue`.
- Aplicar nos painéis com o componente `ActionBar` (barra de ações fixa, t-f541d9).

## Tokens de tamanho (`client/src/styles.css`, `:root`)
- Fonte: `--fs-xs` 8px, `--fs-sm` 10px, `--fs-md` 12px, `--fs-lg` 16px, `--fs-xl` 18px, `--fs-xxl` 32px. Toda `font-size` (e o tamanho no shorthand `font:`) vem desses tokens; px fixo falha em `tests/buttonContrast.test.ts`.
- Botão e campo: `--btn-font`, `--btn-lh`, `--btn-pad`, `--btn-h`. Selects, inputs e botões de ícone usam `--btn-h` como altura.

- Respiro da tela: `--screen-gap` (15px, o do header ao topo). Quadro de tarefas e editor de arquivo ocupam a tela menos esse respiro nos quatro lados (`.modal-backdrop.is-screen`); não usar número solto.

## Contraste (WCAG AA ≥ 4,5:1)
Texto da primária: `--on-ink-blue` sobre `--ink-blue` (claro 7,2:1; escuro 9,9:1). Destrutiva: `--danger` sobre `--card`/`--panel`/`--board`. Medido e travado em `tests/buttonContrast.test.ts`. Mexeu em token de botão → rode o teste.

## Estado vivo (toda espera mostra que anda)
Princípio (dono, 2026-11-26): a interface dialoga com o usuário o tempo todo e nunca parece travada. Não basta andar: tem que mostrar que anda. Vale para toda tela do Club, não só o cartão do quadro (decidido no cartão, t-87f1c7).

### A linha de espera: 4 partes
Toda espera (fila, retry, processo, carregamento) tem uma linha com:
1. **O quê**: o que está acontecendo ou esperando.
2. **Desde/há quanto**: tempo decorrido, ou quanto falta quando for contagem regressiva.
3. **O que vem a seguir**: próximo passo concreto.
4. **Quem age**: o Club (sozinho) ou o usuário (precisa agir).

Faltou uma parte = espera muda. Se a parte não se aplica, escreva isso ("sem ação sua").

### Limites
| Regra | Valor |
|---|---|
| Contagem visível (tempo, countdown) | atualiza a cada 1 s |
| Pulso discreto | só com sinal real recente: < 60 s |
| Sem sinal | > 5 min → "sem sinal há X", tom de atenção |
| Countdown zerado | vira "tentando agora" (nunca fica em 0 s parado) |

- Entre 60 s e 5 min: sem pulso, só o tempo decorrido em tom neutro.
- Sinal = evento real do servidor (saída, batimento, resposta). Relógio local sozinho não vale como sinal.
- `prefers-reduced-motion: reduce`: pulso desligado. A linha de texto e a contagem continuam (informação não depende de movimento).

### Tons (tokens de `client/src/styles.css`)
- Andando/informativo: `--tone-info` / `--tone-info-ink`.
- Esperando o Club (fila, retry): `--ink` para o texto (o `--muted` não dá 4,5:1 sobre o cartão colorido); `--tone-wait` / `--tone-wait-ink` só em A fazer (ver regra de laranja).
- Precisa do usuário: `--tone-action` / `--tone-action-ink`.
- Sem sinal há > 5 min: `--tone-action-ink` (atenção). Erro de fato: `--tone-error` / `--tone-error-ink`.
- Texto de espera sempre em token de texto (`--ink` ou `-ink` do tom; contraste AA nos 2 temas), nunca `--muted`. Nunca cor hex solta.


### Componente
Linha única de espera: a definir (ainda não existe no código; ao criar, registrar aqui o nome e as props). Até lá, tela nova segue as 4 partes e os tokens acima.

### Proibido
- Barra de progresso falsa (porcentagem inventada, barra que "anda" sem medida real). Sem medida real: tempo decorrido ou indicador indeterminado discreto.
- Espera muda: spinner ou texto genérico ("Carregando…") sem as 4 partes.
- Pulso sem sinal real recente, ou pulso que ignora reduced-motion.
- Countdown parado em 0 ou negativo.
- Esconder "sem sinal": silêncio longo precisa ser dito.

### Exemplos de texto (pt)
| Estado | Linha |
|---|---|
| Fila | `Na fila há 40 s · 2 à frente · começa quando uma vaga abrir · sem ação sua` |
| Retry | `Falhou ao conectar · nova tentativa em 12 s · se falhar de novo, o Club avisa · sem ação sua` |
| Retry zerado | `Falhou ao conectar · tentando agora · sem ação sua` |
| Sem sinal | `Sem sinal há 7 min · última resposta às 14:02 · verifique se o processo ainda roda · precisa de você` |
