import { useI18n } from '../i18n';
import { EmptyState } from '../shared/ui';

/**
 * Честная страница раздела «Знания»: серверный API базы знаний не подключён,
 * записей нет и не создаётся — фиктивные данные запрещены.
 */
export function Knowledge() {
  const { t } = useI18n();

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('kn.title')}</h1>
          <p className="muted">{t('kn.subtitle')}</p>
        </div>
      </div>
      <section className="card" data-testid="knowledge-unavailable">
        <h2>{t('kn.title')}</h2>
        <EmptyState description={t('kn.apiMissing')} />
        <p className="muted">{t('kn.pendingList')}</p>
        <p className="hint">{t('kn.emptyNote')}</p>
      </section>
    </div>
  );
}
