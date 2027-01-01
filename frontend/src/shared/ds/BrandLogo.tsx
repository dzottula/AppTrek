import { useI18n } from '../../i18n';
import { useTheme } from '../../theme/ThemeProvider';
import { cx } from '../ui/cx';

export type BrandLogoVariant = 'horizontal' | 'mark' | 'stacked' | 'tagline';

const VARIANT_BASE: Record<BrandLogoVariant, string> = {
  horizontal: 'logo-horizontal',
  mark: 'mark',
  stacked: 'logo-stacked',
  // Для tagline базовое имя дополняется языком (слоган зашит в сам SVG).
  tagline: 'logo-tagline',
};

export function BrandLogo({
  variant,
  className,
}: {
  variant: BrandLogoVariant;
  className?: string;
}) {
  const { theme } = useTheme();
  const { lang } = useI18n();

  const name =
    variant === 'tagline'
      ? `${VARIANT_BASE[variant]}-${lang === 'ru' ? 'ru' : 'en'}`
      : VARIANT_BASE[variant];
  const src = `/brand/${name}-${theme}.svg`;

  // Знак без названия декоративен (рядом всегда есть текст/иконка),
  // варианты с названием «AppTrek» читаются скринридером по alt.
  const decorative = variant === 'mark';

  return (
    <img
      src={src}
      alt={decorative ? '' : 'AppTrek'}
      aria-hidden={decorative ? true : undefined}
      draggable={false}
      className={cx('brand-logo', `brand-logo-${variant}`, className)}
    />
  );
}
