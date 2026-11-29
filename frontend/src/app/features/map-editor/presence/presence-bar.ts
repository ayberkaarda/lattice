import { Component, computed, input } from '@angular/core';

import { Avatar, Tooltip } from '../../../shared/ui';
import type { Collaborator } from './collaborators';

/** How many faces the header shows before "+N". */
export const VISIBLE_FACES = 4;

/**
 * Avatar chips of the other people on the map, in their presence colour (the same hue as their
 * cursor and selection outline). Each chip names the person, and whether they are editing.
 */
@Component({
  selector: 'app-presence-bar',
  imports: [Avatar, Tooltip],
  template: `
    @if (people().length > 0) {
      <ul class="faces" role="list" [attr.aria-label]="listLabel()">
        @for (person of shown(); track person.userId) {
          <li
            class="face"
            [class.is-editing]="person.editing"
            [attr.data-cat]="person.category"
            [appTooltip]="describe(person)"
            [appTooltipPosition]="'below'"
            tabindex="0"
            [attr.aria-label]="describe(person)"
          >
            <app-avatar
              [name]="person.name"
              [src]="person.avatarUrl"
              [category]="person.category"
              [size]="'sm'"
              decorative
              ring
            />
          </li>
        }
        @if (hidden() > 0) {
          <li
            class="face more"
            tabindex="0"
            [appTooltip]="hiddenNames()"
            [appTooltipPosition]="'below'"
            [attr.aria-label]="hiddenNames()"
          >
            <span aria-hidden="true">+{{ hidden() }}</span>
          </li>
        }
      </ul>
    }
  `,
  styles: `
    :host {
      display: flex;
      align-items: center;
    }

    .faces {
      display: flex;
      align-items: center;
      margin: 0;
      padding: 0 0 0 var(--space-1);
      list-style: none;
    }

    .face {
      position: relative;
      display: inline-flex;
      margin-inline-start: calc(-1 * var(--space-1));
      border-radius: var(--radius-pill);
    }

    .face::after {
      position: absolute;
      inset: -2px;
      border: 2px solid var(--cat, transparent);
      border-radius: var(--radius-pill);
      content: '';
      pointer-events: none;
    }

    .face.is-editing::before {
      position: absolute;
      z-index: 1;
      inset-block-end: -1px;
      inset-inline-end: -1px;
      inline-size: 0.5rem;
      block-size: 0.5rem;
      border: 2px solid var(--color-surface);
      border-radius: var(--radius-pill);
      background: var(--cat);
      content: '';
    }

    .face:focus-visible {
      outline: var(--focus-ring-width) solid var(--color-focus);
      outline-offset: 3px;
    }

    .more {
      display: inline-grid;
      place-items: center;
      box-sizing: content-box;
      min-inline-size: 1.625rem;
      block-size: 1.625rem;
      padding-inline: var(--space-1);
      border: 2px solid var(--color-surface);
      background: var(--color-surface-sunken);
      color: var(--color-text-muted);
      font-size: var(--text-xs);
      font-weight: var(--weight-semibold);
    }

    [data-cat='1'] {
      --cat: var(--color-cat-1);
    }
    [data-cat='2'] {
      --cat: var(--color-cat-2);
    }
    [data-cat='3'] {
      --cat: var(--color-cat-3);
    }
    [data-cat='4'] {
      --cat: var(--color-cat-4);
    }
    [data-cat='5'] {
      --cat: var(--color-cat-5);
    }
    [data-cat='6'] {
      --cat: var(--color-cat-6);
    }
    [data-cat='7'] {
      --cat: var(--color-cat-7);
    }
    [data-cat='8'] {
      --cat: var(--color-cat-8);
    }
  `,
})
export class PresenceBar {
  readonly people = input<readonly Collaborator[]>([]);
  readonly max = input(VISIBLE_FACES);

  protected readonly shown = computed(() => {
    const people = this.people();
    const max = this.max();
    // "+1" would take the same room as the face it hides.
    return people.length <= max ? people : people.slice(0, Math.max(0, max - 1));
  });
  protected readonly hidden = computed(() => this.people().length - this.shown().length);
  protected readonly hiddenNames = computed(() =>
    this.people()
      .slice(this.shown().length)
      .map((person) => person.name)
      .join(', '),
  );
  protected readonly listLabel = computed(() => {
    const count = this.people().length;
    return count === 1
      ? $localize`:@@mapEditor.presence.one:1 other person on this map`
      : $localize`:@@mapEditor.presence.many:${count}:count: other people on this map`;
  });

  protected describe(person: Collaborator): string {
    return person.editing
      ? $localize`:@@mapEditor.presence.editing:${person.name}:name: is editing`
      : person.name;
  }
}
