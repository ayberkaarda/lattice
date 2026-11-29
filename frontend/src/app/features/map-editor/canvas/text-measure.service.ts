import { DOCUMENT } from '@angular/common';
import {
  computed,
  DestroyRef,
  inject,
  Injectable,
  InjectionToken,
  type Signal,
  signal,
} from '@angular/core';

import {
  approximateWidth,
  canvasWidth,
  fontFor,
  NodeTextMeasurer,
  type NodeVariant,
  type TextWidth,
} from './text-measure';

/** Width function used for node labels; canvas text metrics in a browser. */
export const TEXT_WIDTH = new InjectionToken<TextWidth>('TEXT_WIDTH', {
  providedIn: 'root',
  factory: () => canvasWidth() ?? approximateWidth,
});

const FALLBACK_FAMILY = 'sans-serif';
const VARIANTS: readonly (NodeVariant | 'label')[] = ['root', 'branch', 'leaf', 'label'];

/**
 * The document-bound node text measurer. It waits for the interface font (every weight the
 * canvas uses) before reporting {@link ready}, and replaces its caches whenever more font
 * faces finish loading, so layout and rendering never mix fallback and final metrics.
 */
@Injectable({ providedIn: 'root' })
export class TextMeasureService {
  private readonly document = inject(DOCUMENT);
  private readonly width = inject(TEXT_WIDTH);
  private readonly readySignal = signal(false);
  private readonly revision = signal(0);

  /** CSS font family list the canvas renders node text with. */
  readonly family = this.readFamily();

  /** True once the fonts are loaded; measure only after this. */
  readonly ready: Signal<boolean> = this.readySignal.asReadonly();

  /** The current measurer; a new instance (with empty caches) after each font change. */
  readonly measurer: Signal<NodeTextMeasurer> = computed(() => {
    this.revision();
    return new NodeTextMeasurer(this.width, this.family);
  });

  constructor() {
    const fonts = this.document.fonts as FontFaceSet | undefined;
    if (fonts === undefined) {
      this.readySignal.set(true);
      return;
    }
    const loads = VARIANTS.map((variant) => fonts.load(fontFor(variant, this.family)));
    void Promise.allSettled(loads)
      .then(() => fonts.ready)
      .finally(() => {
        this.revision.update((value) => value + 1);
        this.readySignal.set(true);
      });
    const onLoaded = (): void => {
      if (this.readySignal()) {
        this.revision.update((value) => value + 1);
      }
    };
    fonts.addEventListener('loadingdone', onLoaded);
    inject(DestroyRef).onDestroy(() => {
      fonts.removeEventListener('loadingdone', onLoaded);
    });
  }

  private readFamily(): string {
    const root = this.document.documentElement;
    const view = this.document.defaultView;
    const value = view?.getComputedStyle(root).getPropertyValue('--font-sans').trim() ?? '';
    return value === '' ? FALLBACK_FAMILY : value;
  }
}
