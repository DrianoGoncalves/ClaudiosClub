import { t } from '../i18n';
import { repoOptionLabel, type ProjectRepo } from '../office/extraRepoRules';

/** O seletor "Repositório" do criar card: a raiz (padrão, valor vazio) e os repos extras que o dono declarou. Projeto sem extras: não aparece. */
export function RepoField({ repos, value, onChange }: { repos: ProjectRepo[]; value: string; onChange: (id: string) => void }) {
  if (repos.length === 0) return null;
  return (
    <label title={t('tasks.repoHint')}>
      {t('tasks.fieldRepo')}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t('tasks.repoRoot')}</option>
        {repos.map((r) => (
          <option key={r.id} value={r.id}>
            {repoOptionLabel(r)}
          </option>
        ))}
      </select>
    </label>
  );
}
