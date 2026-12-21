import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { Avatar, IconChevronUp, cx } from '../shared/ui';

interface ProfileItem {
  to: string;
  labelKey: TranslationKey;
}

// The order is fixed by the navigation specification (§3).
const ITEMS: ProfileItem[] = [
  { to: '/team', labelKey: 'nav.team' },
  { to: '/skills', labelKey: 'nav.skills' },
  { to: '/knowledge', labelKey: 'nav.knowledge' },
  { to: '/statistics', labelKey: 'nav.globalStatistics' },
  { to: '/logs', labelKey: 'nav.logs' },
  { to: '/settings', labelKey: 'nav.settings' },
];

export function ProfileMenu() {
  const { t } = useI18n();
  const { session, logout } = useAuth();
  const navigate = useNavigate();
  const [pinned, setPinned] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const participant = session?.participant;
  const isAdmin = (session?.memberships ?? []).some(
    (membership) =>
      membership.scope_kind === 'instance' && membership.role === 'admin',
  );
  const roleLabel = isAdmin ? t('shell.roleAdmin') : t('shell.roleMember');

  useEffect(() => {
    if (!pinned) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setPinned(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [pinned]);

  const close = () => {
    setPinned(false);
    buttonRef.current?.focus();
  };

  const onLogout = () => {
    setPinned(false);
    void logout().then(() => navigate('/login', { replace: true }));
  };

  const focusItem = (index: number) => {
    const items = menuRef.current?.querySelectorAll<HTMLElement>('a, button');
    if (!items || items.length === 0) {
      return;
    }
    const bounded = (index + items.length) % items.length;
    items[bounded]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = menuRef.current?.querySelectorAll<HTMLElement>('a, button');
      if (!items || items.length === 0) {
        return;
      }
      const activeIndex = Array.prototype.indexOf.call(
        items,
        document.activeElement,
      );
      if (activeIndex === -1) {
        focusItem(event.key === 'ArrowDown' ? 0 : items.length - 1);
      } else {
        focusItem(event.key === 'ArrowDown' ? activeIndex + 1 : activeIndex - 1);
      }
    }
  };

  return (
    <div
      className={pinned ? 'profile pinned' : 'profile'}
      ref={containerRef}
      onKeyDown={handleKeyDown}
    >
      <div
        className="menu"
        ref={menuRef}
        role="menu"
        aria-label={t('shell.profileMenu')}
        data-testid="profile-menu"
      >
        <NavLink
          className={({ isActive }) => cx('nav', isActive && 'active')}
          role="menuitem"
          to="/profile"
          onClick={() => setPinned(false)}
        >
          <span className="row">
            <Avatar name={participant?.display_name ?? '?'} size={30} />
            <span className="who">
              <b>{participant?.display_name}</b>
              <small>
                @{participant?.handle} · {roleLabel}
              </small>
            </span>
          </span>
        </NavLink>
        {ITEMS.map((item) => (
          <NavLink
            key={item.to}
            className={({ isActive }) => cx('nav', isActive && 'active')}
            role="menuitem"
            to={item.to}
            onClick={() => setPinned(false)}
          >
            {t(item.labelKey)}
          </NavLink>
        ))}
        <button
          type="button"
          className="nav"
          role="menuitem"
          onClick={onLogout}
          data-testid="profile-logout"
        >
          {t('auth.logout')}
        </button>
      </div>
      <button
        type="button"
        className="nav profile-btn"
        onClick={() => setPinned((value) => !value)}
        aria-expanded={pinned}
        aria-haspopup="menu"
        aria-label={t('shell.profileMenu')}
        ref={buttonRef}
        data-testid="profile-button"
      >
        <Avatar name={participant?.display_name ?? '?'} size={38} />
        <span className="who">
          <b>{participant?.display_name}</b>
          <small>{roleLabel}</small>
        </span>
        <IconChevronUp size={15} />
      </button>
    </div>
  );
}
