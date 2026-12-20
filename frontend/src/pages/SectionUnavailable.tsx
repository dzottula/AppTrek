import { useI18n } from '../i18n';
import { EmptyState } from '../shared/ui';

/**
 * Honest placeholder for sections that have no server API yet and will be
 * connected at a later stage. No fake data, no fake success.
 */
export function SectionUnavailable() {
  const { t } = useI18n();

  return (
    <section className="card" data-testid="section-unavailable">
      <h2>{t('section.title')}</h2>
      <EmptyState
        description={`${t('section.nextStage')} ${t('section.apiMissing')}`}
      />
    </section>
  );
}
