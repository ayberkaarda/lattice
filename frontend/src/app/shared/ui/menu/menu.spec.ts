import { Component, signal } from '@angular/core';
import { type ComponentFixture } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';

import { Button } from '../button/button';
import { MenuOption, MenuPanel, MenuTriggerFor } from './menu';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

@Component({
  imports: [Button, MenuOption, MenuPanel, MenuTriggerFor],
  template: `
    @if (showMenu()) {
      <button appButton [appMenuTrigger]="actions.menu">Node actions</button>
      <app-menu #actions (itemSelected)="selected.push($event ?? '')">
        <div appMenuItem value="rename">Rename</div>
        <div appMenuItem value="colour" [submenu]="colours.menu">Colour</div>
        <div appMenuItem value="duplicate">Duplicate</div>
        <div appMenuItem value="collapse" [disabled]="true">Collapse</div>
        <div appMenuItem value="delete" [tone]="'danger'" searchTerm="Remove">Delete</div>
      </app-menu>
    }
    <app-menu #colours>
      <div appMenuItem value="clay">Clay</div>
      <div appMenuItem value="ochre">Ochre</div>
    </app-menu>
    <button type="button">Elsewhere</button>
  `,
})
class Host {
  readonly showMenu = signal(true);
  readonly selected: string[] = [];
}

const POPOVER_METHODS = ['showPopover', 'hidePopover'] as const;
const previousPopover = new Map<string, PropertyDescriptor | undefined>();

/**
 * jsdom lacks the popover API; the CDK then skips inline placement, which submenus rely on.
 * The stub is installed per test and the previous descriptors (possibly another file's stub) are
 * put back afterwards, so no other spec sees a changed prototype.
 */
beforeEach(() => {
  for (const name of POPOVER_METHODS) {
    previousPopover.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      writable: true,
      value: () => undefined,
    });
  }
});

afterEach(() => {
  for (const name of POPOVER_METHODS) {
    const previous = previousPopover.get(name);
    if (previous) {
      Object.defineProperty(HTMLElement.prototype, name, previous);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, name);
    }
  }
});

function key(target: Element | null, name: string): void {
  fireEvent.keyDown(target ?? document.body, { key: name });
}

function item(name: string): HTMLElement {
  return screen.getByRole('menuitem', { name });
}

async function openWith(
  fixture: ComponentFixture<Host>,
  how: 'click' | 'Enter' | 'ArrowDown' | 'ArrowUp',
): Promise<HTMLElement> {
  const trigger = screen.getByRole('button', { name: 'Node actions' });
  trigger.focus();
  if (how === 'click') {
    fireEvent.click(trigger);
  } else {
    key(trigger, how);
  }
  await fixture.whenStable();
  return trigger;
}

describe('Menu', () => {
  it('wires the trigger to a hidden menu', async () => {
    await render(Host);

    const trigger = screen.getByRole('button', { name: 'Node actions' });
    const menu = document.querySelector<HTMLElement>('app-menu');
    expect(trigger.getAttribute('aria-haspopup')).toBe('true');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBe(menu?.id);
    expect(menu?.getAttribute('role')).toBe('menu');
    expect(menu?.closest('.lt-menu-pane')).toBeNull();
  });

  it('opens on click into an overlay and focuses the first item', async () => {
    const { fixture } = await render(Host);
    const trigger = await openWith(fixture, 'click');

    const menu = screen.getByRole('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(menu.closest('.lt-menu-pane')).not.toBeNull();
    expect(document.activeElement).toBe(item('Rename'));
    expect(item('Rename').dataset['active']).toBe('true');
    expect(item('Delete').dataset['tone']).toBe('danger');
    expect(item('Collapse').getAttribute('aria-disabled')).toBe('true');
  });

  it('moves with arrow keys, Home and End, wrapping at the ends', async () => {
    const { fixture } = await render(Host);
    await openWith(fixture, 'Enter');

    key(document.activeElement, 'ArrowDown');
    expect(document.activeElement).toBe(item('Colour'));
    key(document.activeElement, 'End');
    expect(document.activeElement).toBe(item('Delete'));
    key(document.activeElement, 'ArrowDown');
    expect(document.activeElement).toBe(item('Rename'));
    key(document.activeElement, 'ArrowUp');
    expect(document.activeElement).toBe(item('Delete'));
    key(document.activeElement, 'Home');
    expect(document.activeElement).toBe(item('Rename'));
  });

  it('opens on ArrowUp at the last item and on ArrowDown at the first', async () => {
    const { fixture } = await render(Host);
    await openWith(fixture, 'ArrowUp');
    expect(document.activeElement).toBe(item('Delete'));

    key(document.activeElement, 'Escape');
    await fixture.whenStable();
    await openWith(fixture, 'ArrowDown');
    expect(document.activeElement).toBe(item('Rename'));
  });

  it('jumps by typeahead using visible text or an explicit search term', async () => {
    const { fixture } = await render(Host);
    await openWith(fixture, 'click');

    key(document.activeElement, 'd');
    expect(document.activeElement).toBe(item('Duplicate'));
    await new Promise((resolve) => setTimeout(resolve, 600));
    key(document.activeElement, 'r');
    expect(document.activeElement).toBe(item('Delete'));
  });

  it('selects with Enter, closes and returns focus to the trigger', async () => {
    const { fixture } = await render(Host);
    const trigger = await openWith(fixture, 'click');

    key(document.activeElement, 'ArrowDown');
    key(document.activeElement, 'ArrowDown');
    key(document.activeElement, 'Enter');
    await fixture.whenStable();

    expect(fixture.componentInstance.selected).toEqual(['duplicate']);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('.lt-menu-pane')).toBeNull();
  });

  it('selects on click but ignores disabled items', async () => {
    const { fixture } = await render(Host);
    await openWith(fixture, 'click');

    fireEvent.click(item('Collapse'));
    await fixture.whenStable();
    expect(fixture.componentInstance.selected).toEqual([]);

    fireEvent.click(item('Rename'));
    await fixture.whenStable();
    expect(fixture.componentInstance.selected).toEqual(['rename']);
  });

  it('closes on Escape and restores focus', async () => {
    const { fixture } = await render(Host);
    const trigger = await openWith(fixture, 'click');

    key(document.activeElement, 'Escape');
    await fixture.whenStable();

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('.lt-menu-pane')).toBeNull();
  });

  it('opens a submenu with ArrowRight and leaves it with ArrowLeft', async () => {
    const { fixture } = await render(Host);
    await openWith(fixture, 'click');

    key(document.activeElement, 'ArrowDown');
    const colour = item('Colour');
    expect(colour.getAttribute('aria-haspopup')).toBe('true');
    expect(colour.getAttribute('aria-expanded')).toBe('false');

    key(colour, 'ArrowRight');
    await fixture.whenStable();
    expect(colour.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(item('Clay'));
    expect(screen.getAllByRole('menu')[0]?.contains(item('Clay'))).toBe(true);

    key(document.activeElement, 'ArrowLeft');
    await fixture.whenStable();
    expect(colour.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(colour);

    key(colour, 'ArrowRight');
    await fixture.whenStable();
    key(document.activeElement, 'ArrowDown');
    key(document.activeElement, 'Enter');
    await fixture.whenStable();
    expect(fixture.componentInstance.selected).toEqual(['ochre']);
  });

  it('closes when focus moves elsewhere', async () => {
    const { fixture } = await render(Host);
    const trigger = await openWith(fixture, 'click');
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });

    fireEvent.focusOut(item('Rename'), { relatedTarget: elsewhere });
    elsewhere.focus();
    await fixture.whenStable();

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.lt-menu-pane')).toBeNull();
  });

  it('disposes its overlay when destroyed while open', async () => {
    const { fixture } = await render(Host);
    await openWith(fixture, 'click');
    expect(document.querySelector('.lt-menu-pane')).not.toBeNull();

    fixture.componentInstance.showMenu.set(false);
    await fixture.whenStable();

    expect(document.querySelector('.lt-menu-pane')).toBeNull();
  });
});

@Component({
  imports: [Button, MenuOption, MenuPanel, MenuTriggerFor],
  template: `
    <button appButton [appMenuTrigger]="theme.menu">Theme</button>
    <app-menu #theme (itemSelected)="choice.set($event ?? 'system')">
      @for (option of options; track option) {
        <div appMenuItem role="menuitemradio" [value]="option" [aria-checked]="choice() === option">
          {{ option }}
        </div>
      }
      <hr />
      <div appMenuItem role="menuitemcheckbox" value="grid" [aria-checked]="grid()">Grid</div>
      <div appMenuItem value="reset">Reset</div>
    </app-menu>
  `,
})
class ChoiceHost {
  readonly options = ['system', 'light', 'dark'];
  readonly choice = signal('system');
  readonly grid = signal(false);
}

describe('Menu choice items', () => {
  it('passes the role through and exposes the checked state', async () => {
    const { fixture } = await render(ChoiceHost);
    fireEvent.click(screen.getByRole('button', { name: 'Theme' }));
    await fixture.whenStable();

    const system = screen.getByRole('menuitemradio', { name: 'system' });
    const dark = screen.getByRole('menuitemradio', { name: 'dark' });
    const grid = screen.getByRole('menuitemcheckbox', { name: 'Grid' });
    expect(system.getAttribute('aria-checked')).toBe('true');
    expect(dark.getAttribute('aria-checked')).toBe('false');
    expect(grid.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('menuitem', { name: 'Reset' }).hasAttribute('aria-checked')).toBe(
      false,
    );
    expect(document.activeElement).toBe(system);

    fireEvent.keyDown(system, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(dark);
    fireEvent.keyDown(dark, { key: 'Enter' });
    await fixture.whenStable();
    expect(fixture.componentInstance.choice()).toBe('dark');

    fireEvent.click(screen.getByRole('button', { name: 'Theme' }));
    await fixture.whenStable();
    expect(screen.getByRole('menuitemradio', { name: 'dark' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(screen.getByRole('menuitemradio', { name: 'system' }).getAttribute('aria-checked')).toBe(
      'false',
    );

    fixture.componentInstance.grid.set(true);
    await fixture.whenStable();
    expect(grid.getAttribute('aria-checked')).toBe('true');
  });
});
