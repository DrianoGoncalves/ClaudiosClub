import { t } from '../i18n';
import { fieldScope, SCOPE_HINT, SCOPE_LABEL, type ScopedField } from './scopeFields';

/** Marca de um campo da ficha de quem está em mais de um projeto: "Pessoa · todos os projetos" ou "Só este projeto". */
export function ScopeTag({ field, on }: { field: ScopedField; on: boolean }) {
  const scope = on ? fieldScope(field) : null;
  if (!scope) return null;
  return (
    <span className={`scope-tag scope-${scope}`} title={t(SCOPE_HINT[scope])}>
      {t(SCOPE_LABEL[scope])}
    </span>
  );
}

/** O nome do campo com a marca ao lado (dentro do rótulo, num bloco só: a marca não vira uma linha à parte). */
export function FieldName({ text, field, on }: { text: string; field: ScopedField; on: boolean }) {
  if (!on) return <>{text}</>;
  return (
    <span className="field-name">
      {text} <ScopeTag field={field} on />
    </span>
  );
}

/** Dica dos campos de texto da pessoa: dado de um projeto vai em Conhecimento, que é só deste. */
export function KnowledgeHint({ on }: { on: boolean }) {
  if (!on) return null;
  return <span className="muted small field-hint">{t('hr.useKnowledge')}</span>;
}

/**
 * Alerta do topo da ficha de quem tem cópias em outros projetos: fica fora das abas, então aparece em todas. Diz em quais
 * projetos a pessoa está (o primeiro é este) e o que vale em todos.
 */
export function PersonAlert({ projects }: { projects: string[] }) {
  return (
    <div className="person-alert" role="note">
      <b>{t('hr.alertTitle', { n: projects.length })}</b>
      <ul className="person-alert-projects" aria-label={t('hr.alertProjects')}>
        {projects.map((name, i) => (
          <li key={`${name}:${i}`} className={i === 0 ? 'is-current' : undefined}>
            {name}
          </li>
        ))}
      </ul>
      <span className="small">
        {t('hr.alertBody', { person: t(SCOPE_LABEL.person), project: t(SCOPE_LABEL.project) })}
      </span>
    </div>
  );
}

/** Aviso (sem bloquear) de que um campo da pessoa cita um projeto dela: vai para as fichas de todos os projetos. */
export function MentionNote({ items }: { items: Array<{ field: string; project: string; term: string; kind: 'name' | 'path' }> }) {
  if (!items.length) return null;
  return (
    <div className="person-note small" role="note">
      <b>{t('hr.mentionTitle')}</b>
      <ul>
        {items.map((m) => (
          <li key={`${m.field}:${m.project}:${m.kind}`}>{t(m.kind === 'path' ? 'hr.mentionPath' : 'hr.mentionName', { field: m.field, project: m.project, term: m.term })}</li>
        ))}
      </ul>
    </div>
  );
}
