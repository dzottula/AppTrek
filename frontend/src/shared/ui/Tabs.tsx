import { Tabs as DsTabs } from '../ds/Tabs';

export interface TabItem {
  id: string;
  label: string;
}

export interface TabsProps {
  tabs: TabItem[];
  active: string;
  onChange: (id: string) => void;
  ariaLabel: string;
  className?: string;
}

/**
 * Слой совместимости: вкладки дизайн-системы с полной клавиатурой.
 * Панель не рендерится — содержимое по-прежнему рисует сам экран.
 */
export function Tabs({ tabs, active, onChange, ariaLabel, className }: TabsProps) {
  return (
    <DsTabs
      items={tabs}
      value={active}
      onChange={onChange}
      ariaLabel={ariaLabel}
      panel={false}
      className={className}
    />
  );
}
