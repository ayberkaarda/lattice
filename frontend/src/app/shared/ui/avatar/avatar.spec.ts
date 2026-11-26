import { Component, signal } from '@angular/core';
import { fireEvent, render, screen } from '@testing-library/angular';

import { categoryForKey, type Category } from '../palette';
import { Avatar, type AvatarSize, initialsOf } from './avatar';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

@Component({
  imports: [Avatar],
  template: `
    <app-avatar
      [name]="name()"
      [src]="src()"
      [colorKey]="colorKey()"
      [category]="category()"
      [size]="size()"
      [ring]="ring()"
    />
    <app-avatar name="Grace Hopper" decorative />
  `,
})
class Host {
  readonly name = signal('Ada Lovelace');
  readonly src = signal<string | null>(null);
  readonly colorKey = signal<string | null>(null);
  readonly category = signal<Category | null>(null);
  readonly size = signal<AvatarSize>('md');
  readonly ring = signal(false);
}

describe('initialsOf', () => {
  it('takes the first letters of the first and last words', () => {
    expect(initialsOf('Ada Lovelace')).toBe('AL');
    expect(initialsOf('  grace  brewster murray hopper ')).toBe('GH');
    expect(initialsOf('Ştefan')).toBe('Ş');
    expect(initialsOf('   ')).toBe('?');
  });
});

describe('Avatar', () => {
  it('is an image named after the person showing initials', async () => {
    await render(Host);

    const avatar = screen.getByRole('img', { name: 'Ada Lovelace' });
    expect(avatar.textContent.trim()).toBe('AL');
    expect(avatar.dataset['size']).toBe('md');
    expect(avatar.querySelector('.initials')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('can be decorative', async () => {
    await render(Host);

    const decorative = document.querySelectorAll('app-avatar')[1];
    expect(decorative?.getAttribute('aria-hidden')).toBe('true');
    expect(decorative?.hasAttribute('role')).toBe(false);
    expect(decorative?.hasAttribute('aria-label')).toBe(false);
  });

  it('derives a stable palette hue from the colour key, or uses a pinned one', async () => {
    const { fixture } = await render(Host);
    const avatar = screen.getByRole('img', { name: 'Ada Lovelace' });
    expect(avatar.dataset['cat']).toBe(String(categoryForKey('Ada Lovelace')));

    fixture.componentInstance.colorKey.set('user-42');
    await fixture.whenStable();
    expect(avatar.dataset['cat']).toBe(String(categoryForKey('user-42')));

    fixture.componentInstance.category.set(7);
    await fixture.whenStable();
    expect(avatar.dataset['cat']).toBe('7');
  });

  it('shows the picture and falls back to initials when it fails', async () => {
    const { fixture } = await render(Host);
    fixture.componentInstance.src.set('/media/ada.png');
    await fixture.whenStable();

    const avatar = screen.getByRole('img', { name: 'Ada Lovelace' });
    const picture = avatar.querySelector('img');
    expect(picture?.getAttribute('src')).toBe('/media/ada.png');
    expect(picture?.getAttribute('alt')).toBe('');

    if (picture) {
      fireEvent.error(picture);
    }
    await fixture.whenStable();
    expect(avatar.querySelector('img')).toBeNull();
    expect(avatar.textContent.trim()).toBe('AL');
  });

  it('fits one initial at the smallest size and can draw a separating ring', async () => {
    const { fixture } = await render(Host);
    fixture.componentInstance.size.set('xs');
    fixture.componentInstance.ring.set(true);
    await fixture.whenStable();

    const avatar = screen.getByRole('img', { name: 'Ada Lovelace' });
    expect(avatar.textContent.trim()).toBe('A');
    expect(avatar.hasAttribute('data-ring')).toBe(true);
  });
});
