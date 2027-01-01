import { SearchInput as DsSearchInput } from '../ds/Field';

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel: string;
  clearLabel: string;
  autoFocus?: boolean;
  className?: string;
}

/** Слой совместимости: поиск дизайн-системы с прежними пропсами. */
export function SearchInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearLabel,
  autoFocus,
  className,
}: SearchInputProps) {
  return (
    <DsSearchInput
      ariaLabel={ariaLabel}
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      clearLabel={clearLabel}
      autoFocus={autoFocus}
      className={className}
    />
  );
}
