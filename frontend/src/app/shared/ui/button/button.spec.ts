import { Component, signal } from '@angular/core';
import { fireEvent, render, screen } from '@testing-library/angular';

import { Button, type ButtonVariant } from './button';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

@Component({
  imports: [Button],
  template: `
    <button
      appButton
      [variant]="variant()"
      [loading]="loading()"
      [disabled]="disabled()"
      (click)="clicks = clicks + 1"
    >
      Save
    </button>
    <button appButton type="submit">Send</button>
    <a appButton href="/maps" [disabled]="disabled()" (click)="clicks = clicks + 1">Maps</a>
    <button appButton iconOnly [size]="'sm'" aria-label="Add">+</button>
  `,
})
class Host {
  readonly variant = signal<ButtonVariant>('secondary');
  readonly loading = signal(false);
  readonly disabled = signal(false);
  clicks = 0;
}

describe('Button', () => {
  it('defaults native buttons to type="button" but keeps an explicit type', async () => {
    await render(Host);

    expect(screen.getByRole('button', { name: 'Save' }).getAttribute('type')).toBe('button');
    expect(screen.getByRole('button', { name: 'Send' }).getAttribute('type')).toBe('submit');
    expect(screen.getByRole('link', { name: 'Maps' }).hasAttribute('type')).toBe(false);
  });

  it('exposes variant, size and icon-only styling hooks', async () => {
    const { fixture } = await render(Host);
    const save = screen.getByRole('button', { name: 'Save' });

    expect(save.classList).toContain('lt-button');
    expect(save.dataset['variant']).toBe('secondary');
    expect(save.dataset['size']).toBe('md');

    fixture.componentInstance.variant.set('danger');
    await fixture.whenStable();
    expect(save.dataset['variant']).toBe('danger');

    const add = screen.getByRole('button', { name: 'Add' });
    expect(add.dataset['size']).toBe('sm');
    expect(add.hasAttribute('data-icon-only')).toBe(true);
  });

  it('stays focusable and swallows clicks while loading', async () => {
    const { fixture } = await render(Host);
    const save = screen.getByRole('button', { name: 'Save' });

    fixture.componentInstance.loading.set(true);
    await fixture.whenStable();
    save.focus();
    fireEvent.click(save);

    expect(save.hasAttribute('disabled')).toBe(false);
    expect(save.getAttribute('aria-disabled')).toBe('true');
    expect(save.getAttribute('aria-busy')).toBe('true');
    expect(save.querySelector('.spinner')?.getAttribute('aria-hidden')).toBe('true');
    expect(document.activeElement).toBe(save);
    expect(fixture.componentInstance.clicks).toBe(0);

    fixture.componentInstance.loading.set(false);
    await fixture.whenStable();
    fireEvent.click(save);
    expect(fixture.componentInstance.clicks).toBe(1);
    expect(save.hasAttribute('aria-busy')).toBe(false);
  });

  it('disables buttons natively and links through aria-disabled', async () => {
    const { fixture } = await render(Host);
    fixture.componentInstance.disabled.set(true);
    await fixture.whenStable();

    const save = screen.getByRole('button', { name: 'Save' });
    const link = screen.getByRole('link', { name: 'Maps' });
    expect(save.hasAttribute('disabled')).toBe(true);
    expect(save.hasAttribute('aria-disabled')).toBe(false);
    expect(link.getAttribute('aria-disabled')).toBe('true');

    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(fixture.componentInstance.clicks).toBe(0);
  });
});
