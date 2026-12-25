import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { I18nProvider } from '../../i18n';
import { ThemeProvider, useTheme } from '../../theme/ThemeProvider';
import { BrandLogo } from './BrandLogo';

function renderBrand(ui: ReactElement) {
  return render(
    <I18nProvider>
      <ThemeProvider>{ui}</ThemeProvider>
    </I18nProvider>,
  );
}

function ThemeToggle({ children }: { children: ReactElement }) {
  const { toggleTheme } = useTheme();
  return (
    <>
      <button type="button" onClick={toggleTheme}>
        toggle
      </button>
      {children}
    </>
  );
}

function logo(container: HTMLElement): HTMLImageElement {
  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  return img as HTMLImageElement;
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

describe('BrandLogo', () => {
  it('horizontal: dark file and alt="AppTrek" by default', () => {
    const { container } = renderBrand(<BrandLogo variant="horizontal" />);
    const img = logo(container);
    expect(img.getAttribute('src')).toContain('/brand/logo-horizontal-dark.svg');
    expect(img).toHaveAttribute('alt', 'AppTrek');
    expect(img.className).toContain('brand-logo');
    expect(img.className).toContain('brand-logo-horizontal');
    expect(img).toHaveAttribute('draggable', 'false');
  });

  it('horizontal: light file for the stored light theme', () => {
    localStorage.setItem('apptrek.theme', 'light');
    const { container } = renderBrand(<BrandLogo variant="horizontal" />);
    expect(logo(container).getAttribute('src')).toContain(
      '/brand/logo-horizontal-light.svg',
    );
  });

  it('horizontal: switches the file when the theme is toggled', async () => {
    const user = userEvent.setup();
    const { container } = renderBrand(
      <ThemeToggle>
        <BrandLogo variant="horizontal" />
      </ThemeToggle>,
    );
    expect(logo(container).getAttribute('src')).toContain('-dark.svg');

    await user.click(screen.getByRole('button', { name: 'toggle' }));
    expect(logo(container).getAttribute('src')).toContain('-light.svg');
  });

  it('mark: decorative — alt="", aria-hidden="true"', () => {
    const { container } = renderBrand(<BrandLogo variant="mark" />);
    const img = logo(container);
    expect(img.getAttribute('src')).toContain('/brand/mark-dark.svg');
    expect(img).toHaveAttribute('alt', '');
    expect(img).toHaveAttribute('aria-hidden', 'true');
  });

  it('stacked: named variant with the theme suffix', () => {
    const { container } = renderBrand(<BrandLogo variant="stacked" />);
    const img = logo(container);
    expect(img.getAttribute('src')).toContain('/brand/logo-stacked-dark.svg');
    expect(img).toHaveAttribute('alt', 'AppTrek');
  });

  it('tagline: ru slogan file for the ru language', () => {
    const { container } = renderBrand(<BrandLogo variant="tagline" />);
    const img = logo(container);
    expect(img.getAttribute('src')).toContain('/brand/logo-tagline-ru-dark.svg');
    expect(img).toHaveAttribute('alt', 'AppTrek');
  });

  it('tagline: en slogan file for the en language', () => {
    localStorage.setItem('apptrek.lang', 'en');
    const { container } = renderBrand(<BrandLogo variant="tagline" />);
    expect(logo(container).getAttribute('src')).toContain(
      '/brand/logo-tagline-en-dark.svg',
    );
  });
});
