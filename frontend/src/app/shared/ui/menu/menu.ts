import {
  type ConnectedPosition,
  createFlexibleConnectedPositionStrategy,
  createOverlayRef,
  createRepositionScrollStrategy,
  OverlayConfig,
  type OverlayRef,
} from '@angular/cdk/overlay';
import { DomPortal } from '@angular/cdk/portal';
import { Menu, MenuItem, MenuTrigger } from '@angular/aria/menu';
import {
  afterNextRender,
  booleanAttribute,
  Component,
  computed,
  DestroyRef,
  Directive,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  untracked,
  ViewEncapsulation,
} from '@angular/core';

const BELOW_START: ConnectedPosition = {
  originX: 'start',
  originY: 'bottom',
  overlayX: 'start',
  overlayY: 'top',
  offsetY: 4,
};
const ABOVE_START: ConnectedPosition = {
  originX: 'start',
  originY: 'top',
  overlayX: 'start',
  overlayY: 'bottom',
  offsetY: -4,
};
const BELOW_END: ConnectedPosition = {
  originX: 'end',
  originY: 'bottom',
  overlayX: 'end',
  overlayY: 'top',
  offsetY: 4,
};
const ABOVE_END: ConnectedPosition = {
  originX: 'end',
  originY: 'top',
  overlayX: 'end',
  overlayY: 'bottom',
  offsetY: -4,
};
const SIDE_END: ConnectedPosition = {
  originX: 'end',
  originY: 'top',
  overlayX: 'start',
  overlayY: 'top',
  offsetX: 2,
  offsetY: -5,
};
const SIDE_START: ConnectedPosition = {
  originX: 'start',
  originY: 'top',
  overlayX: 'end',
  overlayY: 'top',
  offsetX: -2,
  offsetY: -5,
};

export const MENU_POSITIONS: readonly ConnectedPosition[] = [
  BELOW_START,
  ABOVE_START,
  BELOW_END,
  ABOVE_END,
];
export const SUBMENU_POSITIONS: readonly ConnectedPosition[] = [SIDE_END, SIDE_START];

/**
 * A popup menu with the `@angular/aria` menu behaviour (roving focus, arrow keys, Home/End,
 * typeahead, Escape, submenus). While open it is lifted into a CDK overlay positioned next to
 * its trigger, so it is never clipped by scrolling containers.
 *
 * ```html
 * <button appButton [appMenuTrigger]="actions.menu" i18n>More</button>
 * <app-menu #actions (itemSelected)="run($event)">
 *   <div appMenuItem value="rename" i18n>Rename</div>
 *   <hr />
 *   <div appMenuItem value="delete" tone="danger" i18n>Delete</div>
 * </app-menu>
 * ```
 */
@Component({
  selector: 'app-menu',
  template: '<ng-content />',
  styleUrl: './menu.css',
  // Projected items are styled from here, so styles are global and lt-prefixed.
  encapsulation: ViewEncapsulation.None,
  hostDirectives: [
    {
      directive: Menu,
      inputs: ['wrap', 'typeaheadDelay', 'disabled'],
      outputs: ['itemSelected'],
    },
  ],
  host: { class: 'lt-menu' },
})
export class MenuPanel {
  /** The aria menu instance; pass it to `[appMenuTrigger]` or an item's `submenu`. */
  readonly menu = inject<Menu<string>>(Menu);

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private overlayRef: OverlayRef | null = null;

  constructor() {
    effect(() => {
      const parent = this.menu.parent();
      const visible = this.menu.visible();
      untracked(() => {
        if (parent !== undefined && visible) {
          this.attach(parent.element, parent instanceof MenuItem);
        } else {
          this.detach();
        }
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.detach();
    });
  }

  private attach(origin: HTMLElement, submenu: boolean): void {
    if (this.overlayRef) {
      return;
    }
    const positionStrategy = createFlexibleConnectedPositionStrategy(this.injector, origin)
      .withPositions([...(submenu ? SUBMENU_POSITIONS : MENU_POSITIONS)])
      .withFlexibleDimensions(false)
      .withViewportMargin(8)
      // Inline keeps the open menu inside its parent's DOM subtree: a submenu then counts as
      // part of the parent menu for focus tracking, and reading order follows the trigger.
      .withPopoverLocation('inline');
    const overlayRef = createOverlayRef(
      this.injector,
      Object.assign(new OverlayConfig(), {
        positionStrategy,
        scrollStrategy: createRepositionScrollStrategy(this.injector),
        panelClass: 'lt-menu-pane',
      }),
    );
    overlayRef.attach(new DomPortal(this.host));
    this.overlayRef = overlayRef;
    afterNextRender(
      () => {
        overlayRef.updatePosition();
      },
      { injector: this.injector },
    );
  }

  private detach(): void {
    this.overlayRef?.dispose();
    this.overlayRef = null;
  }
}

/**
 * Opens a menu from a button. Takes the `menu` of an `app-menu`.
 * Enter, Space and ArrowDown open on the first item, ArrowUp on the last.
 */
@Directive({
  selector: '[appMenuTrigger]',
  hostDirectives: [
    {
      directive: MenuTrigger,
      inputs: ['menu: appMenuTrigger', 'disabled: appMenuTriggerDisabled'],
    },
  ],
  host: { class: 'lt-menu-trigger' },
})
export class MenuTriggerFor {
  readonly trigger = inject<MenuTrigger<string>>(MenuTrigger);
}

/**
 * One choice in an `app-menu`. `value` is emitted by the menu's `itemSelected`; typeahead
 * matches the visible text unless `searchTerm` is given. Pass another menu's `menu` as
 * `submenu` to nest. `role="menuitemradio"` or `role="menuitemcheckbox"` with `[aria-checked]` makes a
 * choice item: it exposes aria-checked and draws a check mark when checked.
 */
@Directive({
  selector: '[appMenuItem]',
  hostDirectives: [
    {
      directive: MenuItem,
      inputs: ['value', 'disabled', 'searchTerm', 'submenu', 'role'],
    },
  ],
  host: {
    class: 'lt-menu__item',
    '[attr.data-tone]': 'tone()',
    '[attr.aria-checked]': 'ariaChecked()',
  },
})
export class MenuOption {
  readonly item = inject<MenuItem<string>>(MenuItem);
  readonly tone = input<'default' | 'danger'>('default');
  /**
   * Checked state of a `menuitemradio` or `menuitemcheckbox` item, bound as `[aria-checked]` so the
   * template accessibility rule sees the property its role requires. Ignored for plain items.
   */
  // eslint-disable-next-line @angular-eslint/no-input-rename -- the ARIA name keeps role-has-required-aria satisfied.
  readonly checked = input(false, { alias: 'aria-checked', transform: booleanAttribute });

  protected readonly ariaChecked = computed(() =>
    this.item.role() === 'menuitem' ? null : String(this.checked()),
  );

  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    afterNextRender(() => {
      if (this.item.searchTerm() === '') {
        this.item.searchTerm.set(this.element.textContent.trim());
      }
    });
  }
}
