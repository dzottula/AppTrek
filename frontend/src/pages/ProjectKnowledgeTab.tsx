import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { KnowledgeProposals } from '../components/KnowledgeProposals';
import { SecretaryChat } from '../components/SecretaryChat';
import { useI18n } from '../i18n';
import { cx, Tabs } from '../shared/ui';
import { KnowledgeLibrary } from './KnowledgeLibrary';

type KnowledgeView = 'library' | 'dasha';

/**
 * Вкладка «Знания» карточки проекта (PRJ-01.6, KNOW-02.2 §8, KNOW-04 §6.1):
 * полноразмерный контейнер с projectId из маршрута и двумя внутренними
 * представлениями — «Библиотека» (KnowledgeLibrary, по умолчанию) и «Даша»
 * (канал секретаря + предложения по знаниям). Представление остаётся
 * смонтированным и скрывается CSS: несохранённый текст библиотеки и черновик
 * чата не теряются при переключении; guard'ы библиотеки (история браузера,
 * перехват ссылок, устаревшие ответы) не изменены. Глобальная /knowledge —
 * только библиотека, своего представления «Даша» у неё нет.
 */
export function ProjectKnowledgeTab() {
  const { projectId } = useParams<{ projectId: string }>();
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const [view, setView] = useState<KnowledgeView>('library');
  // «Даша» монтируется при первом открытии и остаётся смонтированной.
  const [dashaOpened, setDashaOpened] = useState(false);
  const [chatDraft, setChatDraft] = useState('');
  const [refine, setRefine] = useState<{ text: string; nonce: number } | null>(null);
  const [reloadSignal, setReloadSignal] = useState(0);
  // Deep link «?document=<id>» из предложений Даши: применяется один раз,
  // параметр сразу убирается из адреса, чтобы он не спорил с ручным выбором.
  const [deepLink, setDeepLink] = useState<string | null>(() => searchParams.get('document'));
  const appliedLink = useRef<string | null>(null);

  useEffect(() => {
    const param = searchParams.get('document');
    if (!param || param === appliedLink.current) {
      return;
    }
    appliedLink.current = param;
    setDeepLink(param);
    const next = new URLSearchParams(searchParams);
    next.delete('document');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const changeView = (next: string) => {
    if (next === 'dasha') {
      setDashaOpened(true);
    }
    setView(next as KnowledgeView);
  };

  // «Доработать» (§7.3): запрос не отправляется — текст-заготовка уходит в
  // композер чата, вкладка переключается на «Дашу», поле ввода получает фокус.
  const handleRefine = useCallback(
    (title: string) => {
      setDashaOpened(true);
      setView('dasha');
      setRefine((current) => ({
        text: t('proposals.refinePrefix').replace('{title}', title),
        nonce: (current?.nonce ?? 0) + 1,
      }));
    },
    [t],
  );

  const handleChannelChanged = useCallback(() => {
    setReloadSignal((signal) => signal + 1);
  }, []);

  return (
    <div
      className="stack knowledge-tab"
      data-testid="project-knowledge-tab"
      data-project-id={projectId ?? ''}
    >
      <div className="row-head">
        <div>
          <h2>{t('knowledgeTab.title')}</h2>
          <p className="muted">{t('knowledgeTab.subtitle')}</p>
        </div>
      </div>
      {projectId ? (
        <p className="hint">
          <Link className="link" to={`/projects/${projectId}/documents`}>
            {t('knowledgeTab.documentsLink')}
          </Link>
        </p>
      ) : null}
      {projectId ? (
        <Tabs
          tabs={[
            { id: 'library', label: t('knowledgeTab.view.library') },
            { id: 'dasha', label: t('knowledgeTab.view.dasha') },
          ]}
          active={view}
          onChange={changeView}
          ariaLabel={t('knowledgeTab.viewsAria')}
        />
      ) : null}
      <div
        className={cx('knowledge-view', view !== 'library' && 'knowledge-view--hidden')}
        data-testid="knowledge-view-library"
      >
        <KnowledgeLibrary
          projectId={projectId ?? ''}
          deepLinkId={deepLink ?? undefined}
        />
      </div>
      {projectId && dashaOpened ? (
        <div
          className={cx('knowledge-view', 'knowledge-dasha', view !== 'dasha' && 'knowledge-view--hidden')}
          data-testid="knowledge-view-dasha"
        >
          <SecretaryChat
            projectId={projectId}
            draft={chatDraft}
            onDraftChange={setChatDraft}
            refine={refine}
            reloadSignal={reloadSignal}
          />
          <KnowledgeProposals
            projectId={projectId}
            onRefine={handleRefine}
            onChannelChanged={handleChannelChanged}
          />
        </div>
      ) : null}
    </div>
  );
}
