import { Link } from 'react-router-dom';
import { describeApiError } from '../../api/errors';
import type { Colleague } from '../../api/types';
import { useApiClient } from '../../auth/AuthProvider';
import { useAsyncData } from '../useAsyncData';
import { useI18n } from '../../i18n';
import { Avatar, Badge, EmptyState, ErrorState, LoadingState } from '../../shared/ui';
import { portraitForColleague } from '../../shared/ui/portraits';

/**
 * «Даша»: the single AI system secretary of the installation, found among
 * real colleagues. The section does not duplicate creation forms; a missing
 * Dasha links to the Team section. Event initiative and notifications APIs
 * are not connected and are honestly reported as such.
 */
export function DashaSection() {
  const { t } = useI18n();
  const client = useApiClient();

  const colleagues = useAsyncData(() => client.listColleagues(), [client]);
  const dasha = (colleagues.data ?? []).find(
    (colleague: Colleague) => colleague.role === 'system_secretary',
  );

  return (
    <div className="stack">
      {colleagues.loading ? <LoadingState label={t('common.loading')} /> : null}
      {colleagues.error ? (
        <ErrorState
          description={describeApiError(colleagues.error, t).message}
          onRetry={colleagues.reload}
          retryLabel={t('common.retry')}
        />
      ) : null}

      {dasha ? (
        <div className="card row-head" data-testid="settings-dasha-card">
          <div className="row">
            <Avatar name={dasha.name} portrait={portraitForColleague(dasha)} />
            <div>
              <h3>{dasha.name}</h3>
              <p className="muted">
                @{dasha.handle} ·{' '}
                {dasha.status === 'active'
                  ? t('cp.statusActive')
                  : t('cp.statusDisabled')}
              </p>
            </div>
          </div>
          <div className="row-actions">
            <Badge tone="accent">{t('colleagues.role.system_secretary')}</Badge>
            <Link
              className="link"
              to={`/colleagues/${dasha.id}`}
              data-testid="settings-dasha-open"
            >
              {t('settings.dashaOpenConfig')}
            </Link>
          </div>
        </div>
      ) : null}

      {!colleagues.loading && !colleagues.error && !dasha ? (
        <div data-testid="settings-dasha-missing">
          <EmptyState description={t('settings.dashaMissing')} />
          {/* Секретарь не создаётся обычной формой коллеги: роль выведена
              из списка, чтобы случайный коллега не стал Дашей (CR-05).
              Отдельный сценарий создания Даши в этой сборке не подключён. */}
          <p className="hint" role="status">
            {t('settings.dashaCreateSeparate')}
          </p>
        </div>
      ) : null}

      <p className="hint" role="status">
        {t('settings.dashaNote')}
      </p>
      <p className="hint" role="status">
        {t('settings.dashaNotConnected')}
      </p>
    </div>
  );
}
