import { booleanAttribute, Component, computed, input, signal } from '@angular/core';

import { type Category, categoryForKey } from '../palette';

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg';

/** Up to two initials from a display name: first letters of the first and last words. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  const first = words[0];
  if (first === undefined) {
    return '?';
  }
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  const letters = [first, last]
    .filter((word): word is string => word !== undefined)
    .map((word) => Array.from(word)[0] ?? '');
  return letters.join('').toLocaleUpperCase();
}

/**
 * A person's picture, or their initials on a palette hue. The hue is derived from `colorKey`
 * (use the user id so it matches their cursor colour) unless `category` pins one.
 * Exposed as an image named after the person unless `decorative` (when the name is shown
 * right next to it).
 */
@Component({
  selector: 'app-avatar',
  template: `
    @if (src() && !failed()) {
      <img [src]="src()" alt="" (error)="failed.set(true)" />
    } @else {
      <span class="initials" aria-hidden="true">{{ initials() }}</span>
    }
  `,
  styleUrl: './avatar.css',
  host: {
    '[attr.role]': 'decorative() ? null : "img"',
    '[attr.aria-label]': 'decorative() ? null : name()',
    '[attr.aria-hidden]': 'decorative() ? "true" : null',
    '[attr.data-cat]': 'tone()',
    '[attr.data-size]': 'size()',
    '[attr.data-ring]': 'ring() ? "" : null',
  },
})
export class Avatar {
  readonly name = input.required<string>();
  readonly src = input<string | null>(null);
  readonly colorKey = input<string | null>(null);
  readonly category = input<Category | null>(null);
  readonly size = input<AvatarSize>('md');
  /** Separates overlapping avatars with a ring in the surface colour. */
  readonly ring = input(false, { transform: booleanAttribute });
  readonly decorative = input(false, { transform: booleanAttribute });

  protected readonly failed = signal(false);

  /** The smallest size has room for one letter only. */
  protected readonly initials = computed(() => {
    const initials = initialsOf(this.name());
    return this.size() === 'xs' ? (Array.from(initials)[0] ?? initials) : initials;
  });

  protected readonly tone = computed<Category>(
    () => this.category() ?? categoryForKey(this.colorKey() ?? this.name()),
  );
}
