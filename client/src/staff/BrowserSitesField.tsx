import { MAX_BROWSER_SITES, normalizeBrowserSite } from '../../../shared/browserSites';
import { t } from '../i18n';

// Campo "Sites liberados" da ficha no Codex: um domínio por linha. A regra é a de shared/browserSites.ts (a mesma do servidor, que vale no salvamento).

const linesOf = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);

/** Texto do campo → lista normalizada, ou o erro (já traduzido) da primeira linha ruim. */
export function parseBrowserSites(text: string): { ok: true; sites: string[] } | { ok: false; error: string } {
  const raw = linesOf(text);
  const sites: string[] = [];
  for (const line of raw) {
    const r = normalizeBrowserSite(line);
    if (!r.ok) return { ok: false, error: t('staff.browserSitesInvalid', { site: line }) };
    if (!sites.includes(r.site)) sites.push(r.site);
  }
  if (sites.length > MAX_BROWSER_SITES) return { ok: false, error: t('staff.browserSitesTooMany', { max: MAX_BROWSER_SITES }) };
  return { ok: true, sites };
}

export function BrowserSitesField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const parsed = parseBrowserSites(value);
  const empty = parsed.ok && parsed.sites.length === 0;
  return (
    <label className="browser-sites">
      <span>{t('staff.browserSites')}</span>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={4}
        spellCheck={false}
        autoCapitalize="none"
        autoCorrect="off"
        placeholder={t('staff.browserSitesPlaceholder')}
        aria-invalid={!parsed.ok}
        aria-describedby="browser-sites-help"
      />
      {!parsed.ok && <span className="error small browser-sites-error" role="alert">{parsed.error}</span>}
      {empty && <span className="muted small">{t('staff.browserSitesEmpty')}</span>}
      <ul className="muted small browser-sites-help" id="browser-sites-help">
        <li>{t('staff.browserSitesRuleExact')}</li>
        <li>{t('staff.browserSitesRuleWild')}</li>
        <li>{t('staff.browserSitesRuleOut')}</li>
        <li>{t('staff.browserSitesRuleNone')}</li>
        <li>{t('staff.browserSitesRuleLeak')}</li>
      </ul>
    </label>
  );
}
