import { render } from '@testing-library/angular';

import { Icon, type IconName } from './icon';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

describe('Icon', () => {
  it('draws the named glyph hidden from assistive technology', async () => {
    const { container } = await render('<app-icon name="close" />', { imports: [Icon] });

    const host = container.querySelector('app-icon');
    const svg = host?.querySelector('svg');
    expect(host?.getAttribute('data-name')).toBe('close');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.getAttribute('focusable')).toBe('false');
    expect(svg?.querySelector('path')?.getAttribute('d')).toBe('M4.5 4.5l7 7M11.5 4.5l-7 7');
  });

  it('has a path for every glyph, including back, mail and check-circle', async () => {
    const names: IconName[] = ['back', 'mail', 'check-circle', 'check', 'alert', 'more'];
    const { container } = await render(
      `@for (name of names; track name) { <app-icon [name]="name" /> }`,
      { imports: [Icon], componentProperties: { names } },
    );

    const paths = Array.from(container.querySelectorAll('app-icon path'));
    expect(paths).toHaveLength(names.length);
    expect(paths.every((path) => (path.getAttribute('d') ?? '').length > 0)).toBe(true);
    expect(container.querySelector('app-icon[data-name="check-circle"]')).not.toBeNull();
  });
});
