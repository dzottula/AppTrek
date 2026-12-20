import { IconClose } from './icons';
import { IconSearch } from './icons';

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel: string;
  clearLabel: string;
  autoFocus?: boolean;
  className?: string;
}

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
    <span className={className ? `searchbox ${className}` : 'searchbox'}>
      <IconSearch size={15} />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        autoFocus={autoFocus}
      />
      {value ? (
        <button
          type="button"
          className="clear"
          onClick={() => onChange('')}
          aria-label={clearLabel}
          title={clearLabel}
        >
          <IconClose size={13} />
        </button>
      ) : null}
    </span>
  );
}
