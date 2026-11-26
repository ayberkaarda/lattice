import { AriaDescriber, FocusMonitor } from '@angular/cdk/a11y';
import {
  type ConnectedPosition,
  createFlexibleConnectedPositionStrategy,
  createOverlayRef,
  createRepositionScrollStrategy,
  OverlayConfig,
  type OverlayRef,
} from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import {
  Component,
  type ComponentRef,
  DestroyRef,
  Directive,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  numberAttribute,
} from '@angular/core';

export type TooltipPosition = 'above' | 'below' | 'start' | 'end';

const POSITIONS: Readonly<Record<TooltipPosition, ConnectedPosition>> = {
  above: { originX: 'center', originY: 'top', overlayX: 'center', overlayY: 'bottom', offsetY: -6 },
  below: { originX: 'center', originY: 'bottom', overlayX: 'center', overlayY: 'top', offsetY: 6 },
  start: { originX: 'start', originY: 'center', overlayX: 'end', overlayY: 'center', offsetX: -6 },
  end: { originX: 'end', originY: 'center', overlayX: 'start', overlayY: 'center', offsetX: 6 },
};

const FALLBACK: Readonly<Record<TooltipPosition, TooltipPosition>> = {
  above: 'below',
  below: 'above',
  start: 'end',
  end: 'start',
};

/** Grace period that lets the pointer travel from the host onto the tooltip (WCAG 1.4.13). */
export const TOOLTIP_HIDE_DELAY = 120;

/** Visual bubble; hidden from assistive technology because the host is described instead. */
@Component({
  selector: 'app-tooltip-panel',
  template: '{{ text() }}',
  styleUrl: './tooltip.css',
  host: { 'aria-hidden': 'true' },
})
export class TooltipPanel {
  readonly text = input('');
}

/**
 * Short supplementary label shown on hover (after a delay) and on keyboard focus. The text is
 * also attached to the host through aria-describedby, so it is never the only accessible name:
 * icon-only buttons still need their own aria-label. Escape dismisses it; the pointer may move
 * onto the bubble without it closing.
 */
@Directive({
  selector: '[appTooltip]',
  host: {
    '(mouseenter)': 'scheduleShow()',
    '(mouseleave)': 'scheduleHide()',
    '(focusout)': 'hide()',
    '(click)': 'hide()',
  },
})
export class Tooltip {
  readonly text = input.required<string>({ alias: 'appTooltip' });
  readonly position = input<TooltipPosition>('above', { alias: 'appTooltipPosition' });
  readonly showDelay = input(500, { alias: 'appTooltipShowDelay', transform: numberAttribute });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly describer = inject(AriaDescriber);
  private overlayRef: OverlayRef | null = null;
  private panelRef: ComponentRef<TooltipPanel> | null = null;
  private showTimer: ReturnType<typeof setTimeout> | undefined;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  private described: string | null = null;

  constructor() {
    effect(() => {
      const text = this.text();
      this.describe(text);
      this.panelRef?.setInput('text', text);
    });
    const focusMonitor = inject(FocusMonitor);
    const focusSubscription = focusMonitor.monitor(this.host).subscribe((origin) => {
      if (origin === 'keyboard') {
        this.show();
      }
    });
    inject(DestroyRef).onDestroy(() => {
      focusSubscription.unsubscribe();
      focusMonitor.stopMonitoring(this.host);
      this.clearTimers();
      this.describe(null);
      this.overlayRef?.dispose();
    });
  }

  /** Whether the bubble is currently attached. */
  get visible(): boolean {
    return this.overlayRef?.hasAttached() ?? false;
  }

  protected scheduleShow(): void {
    this.clearTimers();
    this.showTimer = setTimeout(() => {
      this.show();
    }, this.showDelay());
  }

  protected scheduleHide(): void {
    this.clearTimers();
    this.hideTimer = setTimeout(() => {
      this.hide();
    }, TOOLTIP_HIDE_DELAY);
  }

  show(): void {
    this.clearTimers();
    if (this.visible || this.text().trim() === '') {
      return;
    }
    const overlayRef = this.overlayRef ?? this.createOverlay();
    const ref = overlayRef.attach(new ComponentPortal(TooltipPanel, null, this.injector));
    ref.setInput('text', this.text());
    this.panelRef = ref;
    const bubble = ref.location.nativeElement as HTMLElement;
    bubble.addEventListener('mouseenter', () => {
      this.clearTimers();
    });
    bubble.addEventListener('mouseleave', () => {
      this.scheduleHide();
    });
  }

  hide(): void {
    this.clearTimers();
    if (this.overlayRef?.hasAttached()) {
      this.overlayRef.detach();
    }
    this.panelRef = null;
  }

  private createOverlay(): OverlayRef {
    const preferred = this.position();
    const overlayRef = createOverlayRef(
      this.injector,
      Object.assign(new OverlayConfig(), {
        positionStrategy: createFlexibleConnectedPositionStrategy(this.injector, this.host)
          .withPositions([POSITIONS[preferred], POSITIONS[FALLBACK[preferred]]])
          .withFlexibleDimensions(false)
          .withViewportMargin(8),
        scrollStrategy: createRepositionScrollStrategy(this.injector),
        panelClass: 'lt-tooltip-pane',
      }),
    );
    overlayRef.keydownEvents().subscribe((event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.hide();
      }
    });
    this.overlayRef = overlayRef;
    return overlayRef;
  }

  private describe(text: string | null): void {
    if (this.described !== null) {
      this.describer.removeDescription(this.host, this.described);
    }
    this.described = text && text.trim() !== '' ? text : null;
    if (this.described !== null) {
      this.describer.describe(this.host, this.described);
    }
  }

  private clearTimers(): void {
    clearTimeout(this.showTimer);
    clearTimeout(this.hideTimer);
    this.showTimer = undefined;
    this.hideTimer = undefined;
  }
}
