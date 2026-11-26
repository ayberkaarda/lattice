import { Component, signal } from '@angular/core';
import { render, screen } from '@testing-library/angular';

import { FormField } from './form-field';
import { InputControl } from './input';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

@Component({
  imports: [FormField, InputControl],
  template: `
    <app-form-field label="Email" [hint]="hint()" [error]="error()" [optional]="optional()">
      <input appInput type="email" />
    </app-form-field>
    <app-form-field label="Notes">
      <textarea appInput id="notes"></textarea>
    </app-form-field>
    <input appInput aria-label="Standalone" />
  `,
})
class Host {
  readonly hint = signal<string | null>(null);
  readonly error = signal<string | null>(null);
  readonly optional = signal(false);
}

describe('FormField', () => {
  it('labels the projected control', async () => {
    await render(Host);

    const email = screen.getByLabelText('Email');
    expect(email.tagName).toBe('INPUT');
    expect(email.classList).toContain('lt-input');
    expect(email.id).toMatch(/^lt-control-\d+$/u);
    expect(screen.getByLabelText('Notes').id).toBe('notes');
  });

  it('describes the control with its hint and announces errors', async () => {
    const { fixture } = await render(Host);
    const email = screen.getByLabelText('Email');
    expect(email.hasAttribute('aria-describedby')).toBe(false);
    expect(email.hasAttribute('aria-invalid')).toBe(false);

    fixture.componentInstance.hint.set('We send a sign-in link.');
    await fixture.whenStable();
    const hint = screen.getByText('We send a sign-in link.');
    expect(email.getAttribute('aria-describedby')).toBe(hint.id);

    fixture.componentInstance.error.set('Enter a valid email address.');
    await fixture.whenStable();
    const error = screen.getByText('Enter a valid email address.').closest('p');
    expect(error?.getAttribute('aria-live')).toBe('polite');
    expect(email.getAttribute('aria-invalid')).toBe('true');
    expect(email.getAttribute('aria-describedby')).toBe(`${hint.id} ${error?.id ?? ''}`);
    expect(email.closest('app-form-field')?.hasAttribute('data-invalid')).toBe(true);

    fixture.componentInstance.error.set('');
    await fixture.whenStable();
    expect(email.hasAttribute('aria-invalid')).toBe(false);
    expect(email.getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('marks optional fields in the label', async () => {
    const { fixture } = await render(Host);
    fixture.componentInstance.optional.set(true);
    await fixture.whenStable();

    expect(screen.getByLabelText('Email optional').tagName).toBe('INPUT');
  });

  it('styles a control used outside a field without describing it', async () => {
    await render(Host);

    const standalone = screen.getByLabelText('Standalone');
    expect(standalone.classList).toContain('lt-input');
    expect(standalone.hasAttribute('aria-describedby')).toBe(false);
    expect(standalone.id).toMatch(/^lt-control-\d+$/u);
  });

  it('styles a bare select without any form field on the page', async () => {
    await render(
      '<select appInput aria-label="Sort"><option>Name</option><option>Updated</option></select>',
      { imports: [InputControl] },
    );

    const sort = screen.getByRole('combobox', { name: 'Sort' });
    expect(document.querySelector('app-form-field')).toBeNull();
    expect(sort.classList).toContain('lt-input');
    expect(sort.hasAttribute('aria-invalid')).toBe(false);
  });
});
