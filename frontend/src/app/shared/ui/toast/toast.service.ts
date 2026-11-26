import { DOCUMENT } from '@angular/common';
import {
  ApplicationRef,
  type ComponentRef,
  createComponent,
  DestroyRef,
  type ElementRef,
  EnvironmentInjector,
  inject,
  Injectable,
  signal,
} from '@angular/core';

import { Toaster } from './toaster';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastOptions {
  readonly message: string;
  readonly tone?: ToastTone;
  /** Label of an optional action button, for example "Undo". */
  readonly actionLabel?: string;
  readonly action?: () => void;
  /**
   * Milliseconds before the toast leaves on its own; null keeps it until dismissed.
   * Defaults: 5 s, 8 s with an action, and errors stay until dismissed.
   */
  readonly duration?: number | null;
}

export interface Toast {
  readonly id: number;
  readonly message: string;
  readonly tone: ToastTone;
  readonly actionLabel: string | null;
  readonly action: (() => void) | null;
  readonly duration: number | null;
}

interface Timer {
  remaining: number;
  startedAt: number;
  handle: ReturnType<typeof setTimeout> | undefined;
}

/** At most this many toasts are visible; older ones leave first. */
export const MAX_TOASTS = 3;

const DEFAULT_DURATION = 5000;
const ACTION_DURATION = 8000;

/**
 * Brief, non-blocking notifications. The region is created on first use inside a polite live
 * region (errors use role="alert"). Timers pause while the pointer or focus is inside the
 * region, so people can read and reach the action button.
 */
@Injectable({ providedIn: 'root' })
export class ToastService {
  private readonly appRef = inject(ApplicationRef);
  private readonly environmentInjector = inject(EnvironmentInjector);
  private readonly document = inject(DOCUMENT);
  private readonly items = signal<readonly Toast[]>([]);
  private readonly timers = new Map<number, Timer>();
  private host: ComponentRef<Toaster> | null = null;
  private hostElement: HTMLElement | null = null;
  private nextId = 1;
  private paused = false;

  /** Toasts currently shown, oldest first. */
  readonly toasts = this.items.asReadonly();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      for (const id of this.timers.keys()) {
        this.clearTimer(id);
      }
      if (this.host) {
        this.appRef.detachView(this.host.hostView);
        this.host.destroy();
        this.hostElement?.remove();
        this.host = null;
        this.hostElement = null;
      }
    });
  }

  show(options: ToastOptions): number {
    this.ensureHost();
    const tone = options.tone ?? 'info';
    const action = options.action ?? null;
    const actionLabel = action ? (options.actionLabel ?? null) : null;
    const fallback =
      tone === 'error' ? null : actionLabel !== null ? ACTION_DURATION : DEFAULT_DURATION;
    const toast: Toast = {
      id: this.nextId++,
      message: options.message,
      tone,
      actionLabel,
      action,
      duration: options.duration === undefined ? fallback : options.duration,
    };
    const overflow = [...this.items(), toast];
    while (overflow.length > MAX_TOASTS) {
      const removed = overflow.shift();
      if (removed) {
        this.clearTimer(removed.id);
      }
    }
    this.items.set(overflow);
    if (toast.duration !== null) {
      this.timers.set(toast.id, { remaining: toast.duration, startedAt: 0, handle: undefined });
      if (!this.paused) {
        this.startTimer(toast.id);
      }
    }
    return toast.id;
  }

  dismiss(id: number): void {
    this.clearTimer(id);
    this.items.update((items) => items.filter((toast) => toast.id !== id));
  }

  /** Runs a toast's action and dismisses it. */
  runAction(id: number): void {
    const toast = this.items().find((item) => item.id === id);
    toast?.action?.();
    this.dismiss(id);
  }

  /** Freezes every countdown (pointer or focus entered the region). */
  pause(): void {
    if (this.paused) {
      return;
    }
    this.paused = true;
    const now = Date.now();
    for (const timer of this.timers.values()) {
      if (timer.handle !== undefined) {
        clearTimeout(timer.handle);
        timer.handle = undefined;
        timer.remaining = Math.max(0, timer.remaining - (now - timer.startedAt));
      }
    }
  }

  resume(): void {
    if (!this.paused) {
      return;
    }
    this.paused = false;
    for (const id of this.timers.keys()) {
      this.startTimer(id);
    }
  }

  private startTimer(id: number): void {
    const timer = this.timers.get(id);
    if (!timer) {
      return;
    }
    timer.startedAt = Date.now();
    timer.handle = setTimeout(() => {
      this.dismiss(id);
    }, timer.remaining);
  }

  private clearTimer(id: number): void {
    const timer = this.timers.get(id);
    if (timer?.handle !== undefined) {
      clearTimeout(timer.handle);
    }
    this.timers.delete(id);
  }

  private ensureHost(): void {
    if (this.host) {
      return;
    }
    const host = createComponent(Toaster, { environmentInjector: this.environmentInjector });
    this.appRef.attachView(host.hostView);
    const element = (host.location as ElementRef<HTMLElement>).nativeElement;
    this.document.body.appendChild(element);
    host.changeDetectorRef.detectChanges();
    this.host = host;
    this.hostElement = element;
  }
}
