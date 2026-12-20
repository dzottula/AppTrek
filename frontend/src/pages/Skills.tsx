import { useI18n } from '../i18n';
import { EmptyState } from '../shared/ui';

/**
 * Честная страница раздела «Навыки»: серверный API не подключён, поэтому
 * записей нет и не создаётся — фиктивные данные и фильтры-обманки запрещены.
 */
export function Skills() {
  const { t } = useI18n();

  return (
    <div className="stack">
      <div className="row-head">
        <div>
          <h1>{t('skills.title')}</h1>
          <p className="muted">{t('skills.subtitle')}</p>
        </div>
      </div>
      <section className="card" data-testid="skills-unavailable">
        <h2>{t('skills.title')}</h2>
        <EmptyState description={t('skills.apiMissing')} />
        <p className="muted">{t('skills.pendingList')}</p>
        <p className="hint">{t('skills.emptyNote')}</p>
      </section>
    </div>
  );
}
