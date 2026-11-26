import { Component, ElementRef, inject } from '@angular/core';

import { Button } from '../button/button';
import { Icon } from '../icon/icon';
import { ToastService } from './toast.service';

/** Live region that renders the toast stack; created by `ToastService` on first use. */
@Component({
  selector: 'app-toaster',
  imports: [Button, Icon],
  templateUrl: './toaster.html',
  styleUrl: './toaster.css',
  host: {
    class: 'lt-toaster',
    'aria-live': 'polite',
    '(mouseenter)': 'onPointer(true)',
    '(mouseleave)': 'onPointer(false)',
    '(focusin)': 'onFocus(true)',
    '(focusout)': 'onFocusOut($event)',
  },
})
export class Toaster {
  protected readonly service = inject(ToastService);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private hovered = false;
  private focused = false;

  protected onPointer(inside: boolean): void {
    this.hovered = inside;
    this.sync();
  }

  protected onFocus(inside: boolean): void {
    this.focused = inside;
    this.sync();
  }

  protected onFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget;
    this.onFocus(next instanceof Node && this.element.contains(next));
  }

  private sync(): void {
    if (this.hovered || this.focused) {
      this.service.pause();
    } else {
      this.service.resume();
    }
  }
}
