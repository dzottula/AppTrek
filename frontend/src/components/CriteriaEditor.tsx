import type { SpecCriterion } from '../api/types';
import { useI18n } from '../i18n';

export function CriteriaEditor({ value, onChange }: {
  value: SpecCriterion[];
  onChange: (rows: SpecCriterion[]) => void;
}) {
  const { t } = useI18n();
  const update = (key: string, patch: Partial<SpecCriterion>) =>
    onChange(value.map((row) => row.key === key ? { ...row, ...patch } : row));

  function add() {
    let n = 1;
    while (value.some((row) => row.key === 'check-' + n)) n++;
    onChange([...value, { key: 'check-' + n, title: '', required: true, evidence_kind: 'manual' }]);
  }

  return (
    <fieldset className="stack">
      <legend>{t('task.criteria')}</legend>
      {!value.length && <span className="hint">{t('facts.criteriaHint')}</span>}
      {value.map((row) => (
        <div key={row.key} className="stack">
          <label className="field">
            <span>{row.key} · {row.evidence_kind}</span>
            <input value={row.title} required maxLength={200}
              onChange={(e) => update(row.key, { title: e.target.value })} />
          </label>
          {['manual', 'ci'].includes(row.evidence_kind) && (
            <label className="field">{t('task.evidenceKind')}
              <select value={row.evidence_kind}
                onChange={(e) => update(row.key, { evidence_kind: e.target.value })}>
                <option value="manual">{t('task.evidenceKindManualCheck')}</option>
                <option value="ci">GitHub CI</option>
              </select>
            </label>
          )}
          <div className="form-actions">
            <label className="field checkbox-field">
              <input type="checkbox" checked={row.required}
                onChange={() => update(row.key, { required: !row.required })} />
              {t('facts.required')}
            </label>
            <button type="button" className="button"
              onClick={() => onChange(value.filter((c) => c.key !== row.key))}>
              {t('facts.remove')}
            </button>
          </div>
        </div>
      ))}
      <button type="button" className="button" onClick={add}>{t('facts.add')}</button>
    </fieldset>
  );
}
