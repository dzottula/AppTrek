import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { IconChevronDown } from '../shared/ui';
import { Avatar, Menu, type MenuItem } from '../shared/ds';

interface ProfileLink {
  to: string;
  labelKey: TranslationKey;
}

// The order is fixed by the navigation specification (§3).
const ITEMS: ProfileLink[] = [
  { to: '/team', labelKey: 'nav.team' },
  { to: '/skills', labelKey: 'nav.skills' },
  { to: '/knowledge', labelKey: 'nav.knowledge' },
  { to: '/statistics', labelKey: 'nav.globalStatistics' },
  { to: '/logs', labelKey: 'nav.logs' },
  { to: '/settings', labelKey: 'nav.settings' },
];

/**
 * Меню профиля в нижней области боковой панели: общий `Menu` дизайн-системы
 * (role="menu", стрелки/Home/End, Escape закрывает и возвращает фокус на
 * триггер, клик вне и прокрутка закрывают). Пункты-маршруты — ссылки SPA,
 * текущий раздел подсвечен aria-current.
 */
export function ProfileMenu() {
  const { t } = useI18n();
  const { session, logout } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const participant = session?.participant;
  const isAdmin = (session?.memberships ?? []).some(
    (membership) =>
      membership.scope_kind === 'instance' && membership.role === 'admin',
  );
  const roleLabel = isAdmin ? t('shell.roleAdmin') : t('shell.roleMember');
  const isActive = (to: string) =>
    pathname === to || pathname.startsWith(`${to}/`);

  const items: MenuItem[] = [
    {
      id: 'profile',
      to: '/profile',
      active: isActive('/profile'),
      label: (
        <span className="ds-menu-profile">
          <Avatar name={participant?.display_name ?? '?'} size={30} />
          <span className="ds-menu-profile-text">
            <span className="ds-menu-profile-name">
              {participant?.display_name}
            </span>
            <span className="ds-menu-profile-sub">
              @{participant?.handle} · {roleLabel}
            </span>
          </span>
        </span>
      ),
    },
    ...ITEMS.map((item) => ({
      id: item.to,
      to: item.to,
      active: isActive(item.to),
      label: t(item.labelKey),
    })),
    {
      id: 'logout',
      label: t('auth.logout'),
      onSelect: () => {
        void logout().then(() => navigate('/login', { replace: true }));
      },
    },
  ];

  return (
    <Menu
      className="ds-shell-profile"
      triggerClassName="ds-shell-profile-trigger"
      label={t('shell.profileMenu')}
      align="start"
      width={240}
      trigger={
        <>
          <Avatar name={participant?.display_name ?? '?'} size={38} />
          <span className="ds-shell-profile-text">
            <span className="ds-shell-profile-name">
              {participant?.display_name}
            </span>
            <span className="ds-shell-profile-role">{roleLabel}</span>
          </span>
          <IconChevronDown size={15} />
        </>
      }
      items={items}
    />
  );
}
