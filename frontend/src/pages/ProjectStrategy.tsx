import { useI18n } from '../i18n';
import { EmptyState } from '../shared/ui';

/**
 * Вкладка «Стратегия» (PRJ-01.2): до PRJ-01.4 — нейтральное честное пустое
 * состояние без имитации второго чата и без фиктивных данных.
 */
export function ProjectStrategy() {
  const { t } = useI18n();

  return (
    <div className="stack" data-testid="project-strategy-tab">
      <div className="row-head">
        <div>
          <h2>{t('ptab.strategyTitle')}</h2>
          <p className="muted">{t('ptab.strategySubtitle')}</p>
        </div>
      </div>
      <section className="panel">
        <EmptyState description={t('ptab.strategyEmpty')} />
      </section>
    </div>
  );
}
