import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccountUsage, AuthStatus, CodexUsage, QuotaBoost, UsageLimit } from '../../../shared/model';
import { api } from '../api';
import { pollVisible } from '../usePoll';
import { formatAgo, formatDuration } from '../format';
import { locale, t } from '../i18n';
import { installCodex, useCodexSetup } from './codexSetup';

// Topo do quadro: nome da empresa (editável), consumo da conta e login do CLI.

/** "sáb., 14:00": quando a folga de cota acaba (o reset da cota de 7 dias). */
function formatBoostEnd(iso: string): string {
  return new Date(iso).toLocaleString(locale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

export function CompanyTitle({ name, onRename }: { name: string; onRename: (name: string) => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (draft !== null) input.current?.select();
  }, [draft !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (draft === null) return;
    const value = draft.trim();
    if (!value || value === name) {
      setDraft(null);
      setError(null);
      return;
    }
    try {
      await onRename(value);
      setDraft(null);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (draft !== null) {
    return (
      <span className="company-edit">
        <input
          ref={input}
          className="toolbar-title company-input"
          value={draft}
          maxLength={40}
          aria-label={t('toolbar.companyName')}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
            if (e.key === 'Escape') {
              setDraft(null);
              setError(null);
            }
          }}
        />
        {error && <span className="error">{error}</span>}
      </span>
    );
  }
  return (
    <button className="toolbar-title company-name" onClick={() => setDraft(name)} title={t('toolbar.renameTitle')}>
      {name}
    </button>
  );
}

const USAGE_URL = 'https://claude.ai/settings/usage';
const CODEX_USAGE_URL = 'https://chatgpt.com/settings/usage?tab=overview';
const LIMIT_LABEL: Record<string, string> ={ five_hour: '5h', seven_day: '7d', spend_limit: t('toolbar.limitShort') };

/** Consumo da conta, relido a cada 15 s: as barras e a bolinha da folga de cota (no ícone da assinatura) leem daqui. */
export function useAccountUsage(): AccountUsage | null {
  const [usage, setUsage] = useState<AccountUsage | null>(null);
  useEffect(() => {
    const load = () => api.usage().then(setUsage, () => {});
    load();
    return pollVisible(load, 15_000);
  }, []);
  return usage;
}

/** Relógio das barras: reavalia "reinicia em" e janelas já reiniciadas a cada 15 s. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** Só as barras de 5 h e de 7 d, na ordem; o Claude e o Codex mandam `limits` no mesmo formato. */
function pickLimits(limits: UsageLimit[]): UsageLimit[] {
  return ['five_hour', 'seven_day'].map((kind) => limits.find((l) => l.kind === kind)).filter((l): l is UsageLimit => !!l);
}

export function UsageMeters({ usage }: { usage: AccountUsage | null }) {
  const now = useNow();

  if (!usage) return null;
  if (!usage.tapInstalled) {
    return (
      <span className="usage-note" title={t('toolbar.usageInstallTitle')}>
        {t('toolbar.usageInstall')}
      </span>
    );
  }
  const shown = pickLimits(usage.limits);
  if (!shown.length) {
    return (
      <span className="usage-note" title={t('toolbar.usageOpenTitle')}>
        {t('toolbar.usageOpen')}
      </span>
    );
  }
  const updated = usage.updatedAt ? t('toolbar.updatedAgo', { ago: formatAgo(now - Date.parse(usage.updatedAt)) }) : '';
  return (
    <a
      className="usage"
      href={USAGE_URL}
      target="_blank"
      rel="noopener noreferrer"
      title={updated ? `${t('toolbar.usageLink')} · ${updated}` : t('toolbar.usageLink')}
    >
      {shown.map((l) => (
        <UsageMeter key={l.kind} limit={l} now={now} service="claude" />
      ))}
    </a>
  );
}

/** Semáforo do consumo: verde abaixo de 70%, amarelo abaixo de 90%, vermelho dali em diante. */
export function usageLevel(pct: number): 'low' | 'mid' | 'high' {
  return pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low';
}

const HOUR_MS = 3_600_000;

/** Duas casas decimais, como o ritmo aparece na tela: a cor sai deste mesmo número. */
const round2 = (n: number): number => Math.round(n * 100) / 100;

export type WeekPace = { value: number; perHour: boolean; level: 'slack' | 'even' | 'tight' };

/**
 * O que resta da cota de 7 dias. Com 1 hora ou mais até o reset: a média por hora que falta (`perHour`).
 * Na última hora "por hora" não vale: mostra o total até reiniciar. A cor sai sempre do ritmo real
 * (o que resta ÷ horas que faltam, sem fingir que falta 1 hora), arredondado como na tela.
 */
export function weekPace(pct: number, resetMs: number): WeekPace {
  const left = Math.max(0, 100 - pct);
  const hours = resetMs / HOUR_MS;
  const rate = round2(left / hours);
  return hours >= 1 ? { value: rate, perHour: true, level: paceLevel(rate) } : { value: round2(left), perHour: false, level: paceLevel(rate) };
}

/** Ritmo da cota de 7 dias: 0,58%/h ou mais sobra (listra verde), de 0,29 até abaixo de 0,58 aperta (amarela), abaixo de 0,29 está apertado (vermelha). */
export function paceLevel(perHour: number): 'slack' | 'even' | 'tight' {
  return perHour >= 0.58 ? 'slack' : perHour >= 0.29 ? 'even' : 'tight';
}

function UsageMeter({ limit, now, service, name }: { limit: UsageLimit; now: number; service: 'claude' | 'codex'; name?: string }) {
  const resetMs = limit.resetsAt ? Date.parse(limit.resetsAt) - now : null;
  // Janela já reiniciada: a leitura gravada não vale mais até a próxima resposta.
  const expired = resetMs !== null && resetMs <= 0;
  const pct = expired ? 0 : Math.min(100, Math.max(0, limit.percentUsed));
  const level = usageLevel(pct);
  const label = LIMIT_LABEL[limit.kind] ?? limit.kind;
  const left = expired ? t('toolbar.resetDone') : resetMs !== null ? t('toolbar.resetsIn', { time: formatDuration(resetMs) }) : '';
  // Só a janela de 7 dias: na de 5h a média por dia dispararia sempre.
  const week = limit.kind === 'seven_day' && resetMs !== null && !expired ? weekPace(pct, resetMs) : null;
  const pace =
    week === null
      ? null
      : week.perHour
        ? t('toolbar.pacePerHour', { n: week.value.toLocaleString(locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) })
        : t('toolbar.paceUntilReset', { n: week.value.toLocaleString(locale(), { maximumFractionDigits: 1 }) });
  return (
    <span className={`meter meter-${level} meter-${service}`} title={`${name ? `${name} · ` : ''}${label}: ${expired ? '—' : `${Math.round(pct)}%`} ${left}${pace ? ` · ${pace}` : ''}`}>
      <span className="meter-label">{label}</span>
      <span className={`meter-track${week === null ? '' : ` pace-${week.level}`}`}>
        <span className="meter-fill" style={{ width: `${pct}%` }} />
      </span>
      <span className="meter-value">{expired ? '—' : `${Math.round(pct)}%`}</span>
      {resetMs !== null && !expired && <span className="meter-reset">{formatDuration(resetMs)}</span>}
    </span>
  );
}

type ConnTone = 'ok' | 'off' | 'api' | 'wait';

/**
 * Status de login de um provedor (Claude, Codex) num elemento só: texto verde "X Conectado" ou, com `onClick`, o botão
 * "X desconectado - Entrar". Em tela estreita (≤ 640 px) o texto vira a forma curta (`short`); o texto completo segue no
 * aria-label/title, e o estado nunca depende só da cor.
 */
function ConnStatus({ tone, text, short, label, onClick, disabled, children }: {
  tone: ConnTone;
  text: string;
  short?: string;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const body = (
    <>
      <span className="conn-long" aria-hidden="true">{text}</span>
      <span className="conn-short" aria-hidden="true">{short ?? text}</span>
      {children}
    </>
  );
  const cls = `conn-status conn-${tone}`;
  return onClick ? (
    <button type="button" className={cls} onClick={onClick} disabled={disabled} aria-label={label} title={label}>
      {body}
    </button>
  ) : (
    <span className={cls} role="img" aria-label={label} title={label}>
      {body}
    </span>
  );
}

/** Folga de cota ligada: bolinha "+" no canto do ícone; acabou, o ícone volta sem ela. */
export function AuthBadge({ boost }: { boost: QuotaBoost | null }) {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () => api.auth().then(setAuth, () => {});
    load();
    return pollVisible(load, 60_000);
  }, []);

  // Depois do clique, confere a cada 3 s (até 3 min) se o login foi concluído no navegador.
  useEffect(() => {
    if (!waiting) return;
    const started = Date.now();
    const t = setInterval(async () => {
      const status = await api.auth(true).catch(() => null);
      if (status) setAuth(status);
      if (status?.loggedIn || Date.now() - started > 180_000) setWaiting(false);
    }, 3000);
    return () => clearInterval(t);
  }, [waiting]);

  if (!auth) return null;

  const name = t('toolbar.claudeName');

  if (auth.loggedIn && auth.subscription) {
    const base = t('toolbar.cliSubscription', { method: auth.authMethod ?? '?' });
    const effort = boost?.level === 'max' ? t('toolbar.boostMax') : t('toolbar.boostXhigh');
    const label = `${t('toolbar.connOn', { name })} · ${boost ? `${base}. ${t('toolbar.boostOn', { until: formatBoostEnd(boost.until), effort })}` : base}`;
    return (
      <ConnStatus tone="ok" text={t('toolbar.connOn', { name })} short={t('toolbar.connOnShort', { name })} label={label}>
        {boost && (
          <span className={boost.level === 'max' ? 'auth-plus auth-plus-max' : 'auth-plus'} aria-hidden="true">
            {boost.level === 'max' ? '++' : '+'}
          </span>
        )}
      </ConnStatus>
    );
  }

  // A consulta falhou sem estado bom antes: não é deslogado, então neutro (cinza, sem "Entrar").
  if (auth.unknown) {
    return (
      <span className="auth-warn">
        <ConnStatus tone="wait" text={name} label={name} />
      </span>
    );
  }

  const login = async () => {
    setError(null);
    try {
      const r = await api.login();
      if (r.ok) setWaiting(true);
      else setError(t('toolbar.loginFailed', { error: r.error ?? t('toolbar.terminalFailed'), command: String(r.command) }));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const reason = !auth.cliFound
    ? t('toolbar.reasonNoCli')
    : auth.loggedIn
      ? t('toolbar.reasonApi', { method: String(auth.authMethod) })
      : auth.expiredSince
        ? t('toolbar.reasonExpired')
        : t('toolbar.reasonLoggedOut');

  // Vermelho = deslogado (ou sem CLI); âmbar = logado pela API (cobra por token); cinza = aguardando o login no navegador.
  let status: ReactNode;
  if (!auth.cliFound) {
    const text = t('toolbar.connNoCli', { name });
    status = <ConnStatus tone="off" text={text} short={t('toolbar.connNoCliShort', { name })} label={`${text} · ${reason}`} />;
  } else {
    const text = waiting
      ? t('toolbar.connWaiting', { name })
      : auth.loggedIn
        ? t('toolbar.connApi', { name })
        : auth.expiredSince
          ? t('toolbar.connExpired', { name })
          : t('toolbar.connOff', { name });
    status = (
      <ConnStatus
        tone={waiting ? 'wait' : auth.loggedIn ? 'api' : 'off'}
        text={text}
        short={waiting ? t('toolbar.connWaitingShort', { name }) : t('toolbar.connOffShort', { name })}
        label={`${text} · ${reason}`}
        onClick={login}
        disabled={waiting}
      />
    );
  }
  return (
    <span className="auth-warn">
      {status}
      {error && <span className="error">{error}</span>}
    </span>
  );
}

/**
 * Linha do Codex, logo abaixo da do Claude: barras de 5 h e 7 d e o ícone de conexão (o mesmo >_ do Claude, no mesmo
 * semáforo). Só existe com `usage.codex`, isto é, com "usar o Codex" ligado no config.
 */
export function CodexUsageLine({ codex }: { codex: CodexUsage }) {
  const now = useNow();
  const setup = useCodexSetup();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Leitura pedida pela própria linha (depois do login ou da instalação); a próxima do quadro a substitui.
  const [fresh, setFresh] = useState<CodexUsage | null>(null);
  const wasInstalling = useRef(false);
  useEffect(() => setFresh(null), [codex]);
  const cx = fresh ?? codex;
  const name = t('toolbar.codexName');
  const shown = pickLimits(cx.limits);
  const updated = cx.updatedAt ? t('toolbar.updatedAgo', { ago: formatAgo(now - Date.parse(cx.updatedAt)) }) : '';

  // Depois do clique em "Codex desconectado - Entrar", confere a cada 3 s (até 3 min) se o login foi concluído no navegador.
  useEffect(() => {
    if (!waiting) return;
    const started = Date.now();
    const t = setInterval(async () => {
      const u = await api.usage(true).catch(() => null);
      if (u?.codex) setFresh(u.codex);
      if (u?.codex?.connected || Date.now() - started > 180_000) setWaiting(false);
    }, 3000);
    return () => clearInterval(t);
  }, [waiting]);

  // Terminou uma instalação (aqui ou nas Configurações): relê o status já, sem esperar a próxima leitura do quadro.
  useEffect(() => {
    if (setup.installing) {
      wasInstalling.current = true;
    } else if (wasInstalling.current) {
      wasInstalling.current = false;
      void api.usage(true).then((u) => {
        if (u.codex) setFresh(u.codex);
      }, () => {});
    }
  }, [setup.installing]);

  const login = async () => {
    setError(null);
    try {
      const r = await api.loginCodex();
      if (r.ok) setWaiting(true);
      else setError(r.error ?? t('toolbar.terminalFailed'));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const install = () => {
    setError(null);
    void installCodex();
  };

  const version = cx.version?.installed ? ` (${cx.version.installed})` : '';
  const statusText = cx.connected
    ? t('toolbar.codexConnected', { version })
    : cx.reason === 'not_installed'
      ? t('toolbar.codexNotInstalled')
      : cx.reason === 'not_logged_in'
        ? t('toolbar.codexNotLoggedIn')
        : cx.reason === 'loading'
          ? t('toolbar.codexLoading')
          : t('toolbar.codexError');
  const iconLabel = !cx.connected && cx.detail ? `${statusText}: ${cx.detail}` : statusText;
  // O erro da instalação aparece só enquanto o Codex não está instalado (depois, a linha já mostra o novo estado).
  const shownError = error ?? (!setup.installing && cx.reason === 'not_installed' ? setup.error : null);
  // Instalando ou por instalar: a ação vem depois do status.
  let action: ReactNode = null;
  if (setup.installing) {
    action = <span className="usage-note">{t('toolbar.codexInstalling')}</span>;
  } else if (cx.reason === 'not_installed') {
    action = (
      <button className="btn-login" onClick={install} title={iconLabel}>
        {t('toolbar.codexInstall')}
      </button>
    );
  }

  // Sem o Codex instalado o botão "Instalar" já diz tudo: um "desconectado" vermelho seria ruído.
  const notInstalled = !cx.connected && cx.reason === 'not_installed';

  // Um elemento só: verde conectado, botão vermelho sem login, cinza lendo pela primeira vez (não pisca vermelho), vermelho sem leitura.
  let conn: ReactNode;
  if (cx.connected) {
    conn = <ConnStatus tone="ok" text={t('toolbar.connOn', { name })} short={t('toolbar.connOnShort', { name })} label={iconLabel} />;
  } else if (cx.reason === 'not_logged_in') {
    const text = waiting ? t('toolbar.connWaiting', { name }) : t('toolbar.connOff', { name });
    conn = (
      <ConnStatus
        tone={waiting ? 'wait' : 'off'}
        text={text}
        short={waiting ? t('toolbar.connWaitingShort', { name }) : t('toolbar.connOffShort', { name })}
        label={`${text} · ${iconLabel}`}
        onClick={login}
        disabled={waiting}
      />
    );
  } else if (cx.reason === 'loading') {
    conn = <ConnStatus tone="wait" text={name} label={iconLabel} />;
  } else {
    conn = <ConnStatus tone="off" text={t('toolbar.codexDoError')} label={iconLabel} />;
  }

  return (
    <div className="usage-line usage-codex">
      {shown.length > 0 && (
        <a
          className="usage"
          href={CODEX_USAGE_URL}
          target="_blank"
          rel="noopener noreferrer"
          title={updated ? `${t('toolbar.codexUsageLink')} · ${updated}` : t('toolbar.codexUsageLink')}
        >
          {shown.map((l) => (
            <UsageMeter key={l.kind} limit={l} now={now} service="codex" name={name} />
          ))}
        </a>
      )}
      {!notInstalled && conn}
      {action}
      {shownError && <span className="error">{shownError}</span>}
      {cx.version?.outdated && cx.upgradeCommand && (
        <span className="usage-note usage-outdated" title={t('toolbar.codexOutdatedTitle', { command: cx.upgradeCommand })}>
          {t('toolbar.codexOutdated', { command: cx.upgradeCommand })}
        </span>
      )}
    </div>
  );
}
