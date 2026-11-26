import { Component, signal, viewChild } from '@angular/core';
import { render, screen } from '@testing-library/angular';

import { AuthCard } from './auth-card';
import { FormAlert, type FormAlertTone } from './form-alert';
import { PasswordToggle } from './password-toggle';

@Component({
  imports: [AuthCard, FormAlert, PasswordToggle],
  template: `
    <app-auth-card heading="Title" [lead]="lead()">
      <app-form-alert [tone]="tone()">Message</app-form-alert>
      <input id="secret" [type]="visible() ? 'text' : 'password'" aria-label="Secret" />
      <app-password-toggle [(visible)]="visible" controls="secret" />
      <p authCardFooter>Footer</p>
    </app-auth-card>
  `,
})
class Host {
  readonly lead = signal<string | null>('Lead text');
  readonly tone = signal<FormAlertTone>('error');
  readonly visible = signal(false);
  readonly card = viewChild.required(AuthCard);
}

describe('auth UI pieces', () => {
  it('labels the card region by its heading and projects lead and footer', async () => {
    const { fixture } = await render(Host);

    const region = screen.getByRole('region', { name: 'Title' });
    expect(region.querySelector('h1')?.getAttribute('tabindex')).toBe('-1');
    expect(screen.getByText('Lead text')).toBeTruthy();
    expect(region.contains(screen.getByText('Footer'))).toBe(false);

    fixture.componentInstance.lead.set(null);
    await fixture.whenStable();
    expect(screen.queryByText('Lead text')).toBeNull();
  });

  it('moves focus to the heading on request', async () => {
    const { fixture } = await render(Host);

    fixture.componentInstance.card().focusHeading();

    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Title' }));
  });

  it('announces errors assertively and info politely', async () => {
    const { fixture } = await render(Host);
    const alert = screen.getByText('Message').closest('app-form-alert');
    expect(alert?.getAttribute('role')).toBe('alert');

    fixture.componentInstance.tone.set('success');
    await fixture.whenStable();
    expect(alert?.hasAttribute('role')).toBe(false);
    expect(alert?.getAttribute('data-tone')).toBe('success');
    expect(alert?.querySelector('app-icon')?.getAttribute('data-name')).toBe('check-circle');

    fixture.componentInstance.tone.set('info');
    await fixture.whenStable();
    expect(alert?.getAttribute('role')).toBe('status');
  });

  it('toggles password visibility as a pressed button', async () => {
    const { fixture } = await render(Host);
    const toggle = screen.getByRole('button', { name: 'Show password' });
    expect(toggle.getAttribute('aria-controls')).toBe('secret');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    toggle.click();
    await fixture.whenStable();

    expect(fixture.componentInstance.visible()).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText('Secret').getAttribute('type')).toBe('text');
  });
});
