import { useState } from 'react';
import { t, type MsgKey } from '../i18n';
import { CheckIcon, FileIcon, PencilIcon } from '../icons';
import { groupByFile, onReviewToggle, PERSONAL_FILE, type ReviewState } from './reviewSuggestions';

// Sugestões do avaliador para a memória da ficha. Só sugere: nada aqui grava nem apaga. Carrega ao abrir a seção (sem polling). Só a memória pessoal tem
// editor na tela: nela o ícone leva à linha; as do projeto mostram o caminho e a linha.

const SEV_KEY = { alta: 'memrev.sev.alta', media: 'memrev.sev.media', baixa: 'memrev.sev.baixa' } as const satisfies Record<string, MsgKey>;

interface BodyProps {
  state: ReviewState;
  /** Leva o editor da memória pessoal à linha (abre o editor se estiver fechado). */
  onJump: (line: number) => void;
}

/** O que a seção mostra por dentro, de acordo com o estado da leitura (puro, sem estado próprio). */
export function MemoryReviewBody({ state, onJump }: BodyProps) {
  if (state.kind === 'idle') return null;
  if (state.kind === 'loading')
    return (
      <p className="muted small" role="status">
        {t('memrev.loading')}
      </p>
    );
  if (state.kind === 'error')
    return (
      <p className="error small" role="alert">
        {state.message}
      </p>
    );
  if (state.items.length === 0)
    return (
      <p className="memrev-empty muted small" role="status">
        <CheckIcon size={14} /> {t('memrev.empty')}
      </p>
    );
  const groups = groupByFile(state.items);
  return (
    <div className="memrev-list">
      {groups.map((g) => {
        const personal = g.arquivo === PERSONAL_FILE;
        return (
          <section key={g.arquivo} className="memrev-file">
            <h4 className="memrev-path">
              <FileIcon /> <span>{personal ? t('memrev.personal') : g.arquivo}</span>
            </h4>
            <ul>
              {g.items.map((s, i) => {
                const sev = t(SEV_KEY[s.gravidade]);
                return (
                  <li key={`${s.tipo}-${s.linha ?? 'all'}-${i}`} className={`memrev-item is-${s.gravidade}`}>
                    <span className={`chip memrev-sev is-${s.gravidade}`} title={t('memrev.sevTitle', { sev })} aria-label={t('memrev.sevTitle', { sev })}>
                      {sev}
                    </span>
                    <span className="memrev-text">
                      <span className="memrev-why">{s.motivo}</span>
                      <span className="muted small"> {s.linha === null ? t('memrev.whole') : t('memrev.line', { n: s.linha })}</span>
                    </span>
                    {personal && s.linha !== null && (
                      <button type="button" className="btn-secondary btn-icon" title={t('memrev.goto', { n: s.linha })} aria-label={t('memrev.goto', { n: s.linha })} onClick={() => onJump(s.linha as number)}>
                        <PencilIcon size={14} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {groups.some((g) => g.arquivo !== PERSONAL_FILE) && <p className="muted small">{t('memrev.fileNote')}</p>}
    </div>
  );
}

export function MemoryReview({ projectId, staffId, onJump }: { projectId: string; staffId: string; onJump: (line: number) => void }) {
  const [state, setState] = useState<ReviewState>({ kind: 'idle' });
  const count = state.kind === 'ready' && state.items.length > 0 ? (state.items.length === 1 ? t('memrev.countOne') : t('memrev.count', { n: state.items.length })) : null;
  // Dentro do <form> da ficha: nada aqui conta como ficha mexida (data-skip-dirty).
  return (
    <details className="memory-review" data-skip-dirty onToggle={(e) => onReviewToggle(e.currentTarget.open, state, projectId, staffId, setState, t('memrev.error'))}>
      <summary>
        {t('memrev.title')}
        {count && <span className="muted small"> · {count}</span>}
      </summary>
      <p className="muted small">{t('memrev.hint')}</p>
      <MemoryReviewBody state={state} onJump={onJump} />
    </details>
  );
}
