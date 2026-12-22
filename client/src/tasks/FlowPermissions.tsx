import { useEffect, useId, useState, type FormEvent } from 'react';
import type { TaskLimits } from '../../../shared/model';
import { t, type MsgKey } from '../i18n';
import { CheckIcon, PlusIcon, WarnIcon, XIcon } from '../icons';
import type { FlowCompletionState } from './BoardReview';
import {
  DEADLINE_DEFAULT,
  DEADLINE_MAX,
  DEADLINE_MIN,
  DEFAULT_LIMITS,
  LIMIT_KEYS,
  PERMISSION_TIMEOUT_STOP,
  RULES_MAX,
  RULE_MAX_LENGTH,
  checkRule,
  effectiveLimits,
  isWideRule,
  limitsPatch,
  minutesOfMs,
  msOfMinutes,
  parseDeadline,
  type RuleError,
} from './flowLimits';

// Permissões liberadas, prazo da espera e tetos acumulados por tarefa, na mesma área do portão da conclusão (diálogo de configurações do quadro). Cada mudança grava na hora,
// pela política de fluxo do projeto (só o dono, pela tela). A regra digitada é texto: o React a escreve como texto, nunca como HTML.

const RULE_ERROR: Record<RuleError, MsgKey> = {
  empty: 'tasks.permRuleEmpty',
  long: 'tasks.permRuleLong',
  reserved: 'tasks.permRuleReserved',
  shell: 'tasks.permRuleShell',
  format: 'tasks.permRuleFormat',
  dup: 'tasks.permRuleDup',
  full: 'tasks.permRuleFull',
};

const LIMIT_LABEL: Record<keyof TaskLimits, MsgKey> = {
  conversations: 'tasks.limitConversations',
  minutes: 'tasks.limitMinutes',
  retries: 'tasks.limitRetries',
  rejections: 'tasks.limitRejections',
};

const draftOf = (stored: Partial<TaskLimits> | undefined): Record<keyof TaskLimits, string> => {
  const now = effectiveLimits(stored);
  return { conversations: String(now.conversations), minutes: String(now.minutes), retries: String(now.retries), rejections: String(now.rejections) };
};

export function FlowPermissions({ flow, save }: { flow: FlowCompletionState; save: NonNullable<FlowCompletionState['saveLimits']> }) {
  const policy = flow.policy;
  const ruleId = useId();
  const ruleHintId = useId();
  const deadlineId = useId();
  const limitId = useId();
  const permissions = policy?.permissions;
  const [rule, setRule] = useState('');
  const [ruleError, setRuleError] = useState<RuleError | null>(null);
  const [deadline, setDeadline] = useState(permissions ? String(minutesOfMs(permissions.timeoutMs)) : String(DEADLINE_DEFAULT));
  const [limits, setLimits] = useState(draftOf(policy?.taskLimits));
  const stored = permissions ? String(minutesOfMs(permissions.timeoutMs)) : null;
  const storedLimits = JSON.stringify(draftOf(policy?.taskLimits));

  // A tela mostra o que o servidor devolveu: ao gravar (ou reler), os campos acompanham.
  useEffect(() => setDeadline(stored ?? String(DEADLINE_DEFAULT)), [stored]);
  useEffect(() => setLimits(JSON.parse(storedLimits) as Record<keyof TaskLimits, string>), [storedLimits]);

  if (!policy) return null;
  const allow = permissions?.allow ?? [];
  const typed = rule.trim();
  const typedWide = !!typed && checkRule(typed, allow).ok && isWideRule(typed);
  const minutes = parseDeadline(deadline);
  const deadlineDirty = !!permissions && deadline.trim() !== stored;
  const patch = limitsPatch(policy.taskLimits, limits);

  const addRule = async (e: FormEvent) => {
    e.preventDefault();
    const check = checkRule(rule, allow);
    if (!check.ok) return setRuleError(check.error);
    setRuleError(null);
    if (permissions && (await save({ permissions: { ...permissions, allow: [...allow, check.rule] } }))) setRule('');
  };

  return (
    <div className="flow-perm" role="group" aria-label={t('tasks.permTitle')}>
      <div className="board-review-row">
        <span id={`${ruleId}-t`}>{t('tasks.permTitle')}</span>
        <button
          type="button"
          className="btn-secondary btn-toggle"
          aria-pressed={!!permissions}
          aria-labelledby={`${ruleId}-t`}
          disabled={flow.saving}
          onClick={() => void save({ permissions: permissions ? null : { allow: [], timeoutMs: msOfMinutes(DEADLINE_DEFAULT) } })}
        >
          {permissions ? t('tasks.boardReviewOn') : t('tasks.boardReviewOff')}
        </button>
      </div>
      <p className="muted small">{permissions ? t('tasks.permOn') : t('tasks.permOff')}</p>
      <p className="flow-note small" role="note">
        <WarnIcon /> <span>{t('tasks.permCodex')}</span>
      </p>
      {permissions && (
        <>
          {allow.length > 0 ? (
            <ul className="flow-rules" aria-label={t('tasks.permListLabel')}>
              {allow.map((r) => (
                <li key={r} className={isWideRule(r) ? 'is-wide' : undefined}>
                  <code>{r}</code>
                  {isWideRule(r) && (
                    <span className="flow-wide small" title={t('tasks.permWide')}>
                      <WarnIcon size={12} /> {t('tasks.permWideShort')}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn-secondary btn-icon"
                    title={t('tasks.permRemove', { rule: r })}
                    aria-label={t('tasks.permRemove', { rule: r })}
                    disabled={flow.saving}
                    onClick={() => void save({ permissions: { ...permissions, allow: allow.filter((x) => x !== r) } })}
                  >
                    <XIcon size={14} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">{t('tasks.permEmpty')}</p>
          )}
          <form className="flow-add" onSubmit={(e) => void addRule(e)}>
            <label htmlFor={ruleId} className="sr-only">
              {t('tasks.permAddLabel')}
            </label>
            <input
              id={ruleId}
              value={rule}
              maxLength={RULE_MAX_LENGTH}
              autoComplete="off"
              spellCheck={false}
              placeholder={t('tasks.permAddPlaceholder')}
              aria-describedby={ruleHintId}
              aria-invalid={!!ruleError}
              onChange={(e) => {
                setRule(e.target.value);
                setRuleError(null);
              }}
            />
            <button type="submit" className="btn-secondary btn-icon" title={t('tasks.permAdd')} aria-label={t('tasks.permAdd')} disabled={flow.saving || !typed || allow.length >= RULES_MAX}>
              <PlusIcon size={14} />
            </button>
          </form>
          <p id={ruleHintId} className="muted small">
            {t('tasks.permAddHint', { max: RULES_MAX })}
          </p>
          {ruleError && (
            <p className="error small" role="alert">
              {t(RULE_ERROR[ruleError])}
            </p>
          )}
          {typedWide && (
            <p className="flow-note small" role="status">
              <WarnIcon /> <span>{t('tasks.permWide')}</span>
            </p>
          )}
          {allow.some(isWideRule) && !typedWide && (
            <p className="flow-note small" role="status">
              <WarnIcon /> <span>{t('tasks.permWideSaved')}</span>
            </p>
          )}
          <div className="flow-field">
            <label htmlFor={deadlineId}>{t('tasks.permDeadline')}</label>
            <input
              id={deadlineId}
              type="number"
              inputMode="numeric"
              min={DEADLINE_MIN}
              max={DEADLINE_MAX}
              step={1}
              value={deadline}
              aria-invalid={minutes === null}
              onChange={(e) => setDeadline(e.target.value)}
            />
            <button
              type="button"
              className="btn-secondary btn-icon"
              title={t('tasks.permDeadlineSave')}
              aria-label={t('tasks.permDeadlineSave')}
              disabled={flow.saving || !deadlineDirty || minutes === null}
              onClick={() => minutes !== null && void save({ permissions: { ...permissions, timeoutMs: msOfMinutes(minutes) } })}
            >
              <CheckIcon size={14} />
            </button>
          </div>
          <p className="muted small">{t('tasks.permDeadlineRule', { n: PERMISSION_TIMEOUT_STOP })}</p>
        </>
      )}

      <div className="board-review-row">
        <span id={`${limitId}-t`}>{t('tasks.limitsTitle')}</span>
      </div>
      <p className="muted small">{t('tasks.limitsRule')}</p>
      <div className="flow-limits">
        {LIMIT_KEYS.map((key) => (
          <div className="flow-field" key={key}>
            <label htmlFor={`${limitId}-${key}`}>{t(LIMIT_LABEL[key])}</label>
            <input
              id={`${limitId}-${key}`}
              type="number"
              inputMode="numeric"
              min={0}
              step={1}
              value={limits[key]}
              aria-invalid={limitsPatch(undefined, { ...draftOf(undefined), [key]: limits[key] }) === null}
              aria-describedby={`${limitId}-d`}
              onChange={(e) => setLimits({ ...limits, [key]: e.target.value })}
            />
          </div>
        ))}
        <button
          type="button"
          className="btn-secondary btn-icon flow-limits-save"
          title={t('tasks.limitsSave')}
          aria-label={t('tasks.limitsSave')}
          disabled={flow.saving || !patch || !Object.keys(patch).length}
          onClick={() => patch && void save({ taskLimits: patch })}
        >
          <CheckIcon size={14} />
        </button>
      </div>
      <p id={`${limitId}-d`} className="muted small">
        {t('tasks.limitsDefaults', { c: DEFAULT_LIMITS.conversations, m: DEFAULT_LIMITS.minutes, r: DEFAULT_LIMITS.retries, j: DEFAULT_LIMITS.rejections })}
      </p>
      <p className="muted small">{t('tasks.limitsHit')}</p>
    </div>
  );
}
