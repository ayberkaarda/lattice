import {
  afterNextRender,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  type OnInit,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { uniqueId } from '../../../shared/id';
import { type NodeVariant, TYPOGRAPHY } from '../canvas/text-measure';
import { TextMeasureService } from '../canvas/text-measure.service';
import type { Rect } from '../layout/layout-tree';

/** Longest node text the server accepts. */
export const NODE_TEXT_MAX = 2000;
/** Smallest font size the editor shows, so text stays editable when zoomed out. */
const MIN_FONT_PX = 13;

/**
 * The text editor laid over the node being edited (spec 5.4: the only HTML over the SVG).
 * It matches the node's typography at the current zoom and grows with the draft. Enter saves,
 * Shift+Enter adds a line, Escape cancels; leaving the field saves. It emits exactly once.
 */
@Component({
  selector: 'app-node-editor',
  template: `
    <textarea
      #field
      class="field"
      rows="1"
      spellcheck="true"
      [attr.maxlength]="max"
      [attr.aria-label]="label"
      [attr.aria-describedby]="hintId"
      [value]="draft()"
      [style.font-size.px]="box().fontSize"
      [style.font-weight]="box().weight"
      [style.line-height.px]="box().lineHeight"
      [style.padding]="box().padding"
      [style.border-radius.px]="box().radius"
      (input)="onInput($event)"
      (keydown)="onKeydown($event)"
      (blur)="finish(true)"
    ></textarea>
    <span class="visually-hidden" [id]="hintId">{{ hint }}</span>
  `,
  styles: `
    :host {
      position: absolute;
      z-index: 3;
      display: block;
    }

    .field {
      display: block;
      inline-size: 100%;
      block-size: 100%;
      margin: 0;
      overflow: hidden;
      border: 2px solid var(--color-focus);
      background: var(--color-surface-raised);
      box-shadow: var(--shadow-2);
      color: var(--color-text);
      font-family: var(--font-sans);
      text-align: center;
      resize: none;
    }

    .field:focus {
      outline: none;
    }
  `,
  host: {
    '[style.left.px]': 'box().left',
    '[style.top.px]': 'box().top',
    '[style.width.px]': 'box().width',
    '[style.height.px]': 'box().height',
  },
})
export class NodeEditor implements OnInit {
  private readonly measure = inject(TextMeasureService);

  /** The node box on screen, in canvas-local CSS pixels. */
  readonly rect = input.required<Rect>();
  readonly zoom = input.required<number>();
  readonly variant = input.required<NodeVariant>();
  readonly icon = input(false);
  /** Text the editor opens with (the node text, or a kept draft). */
  readonly text = input('');
  /**
   * The node text a save would replace; saving the unchanged `original` is a cancel. Defaults to
   * `text`. Differs from it when a kept or conflicting draft is reopened.
   */
  readonly original = input<string | null>(null);

  /** The new text; only emitted when it differs from the starting text. */
  readonly commit = output<string>();
  /** Every change of the draft, so the page can keep it if the editor goes away. */
  readonly draftChange = output<string>();
  /** Editing ended without a change (Escape, or nothing typed). */
  readonly cancelled = output();

  protected readonly max = NODE_TEXT_MAX;
  protected readonly hintId = uniqueId('lt-node-editor-hint');
  protected readonly label = $localize`:@@mapEditor.editor.label:Node text`;
  protected readonly hint = $localize`:@@mapEditor.editor.hint:Enter saves, Shift+Enter adds a line, Escape cancels.`;
  protected readonly draft = signal('');
  private done = false;
  private started = false;
  /** The text the editor opened with; later input changes do not move it. */
  private initial = '';

  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');

  protected readonly box = computed(() => {
    const type = TYPOGRAPHY[this.variant()];
    const rect = this.rect();
    const k = this.zoom();
    const scale = Math.max(k, MIN_FONT_PX / type.size);
    const measured = this.measure.measurer().measure(this.draft() === '' ? ' ' : this.draft(), {
      variant: this.variant(),
      icon: this.icon(),
    });
    const width = Math.max(rect.w, measured.width * scale) + 4;
    const height = Math.max(rect.h, measured.height * scale) + 4;
    return {
      left: rect.x + rect.w / 2 - width / 2,
      top: rect.y + rect.h / 2 - height / 2,
      width,
      height,
      fontSize: type.size * scale,
      weight: type.weight,
      lineHeight: type.lineHeight * scale,
      padding: `${String(type.padY * scale)}px ${String(type.padX * scale)}px`,
      radius: (this.variant() === 'root' ? 22 : 9) * scale,
    };
  });

  constructor() {
    afterNextRender(() => {
      const field = this.field().nativeElement;
      field.focus();
      field.select();
    });
  }

  protected onInput(event: Event): void {
    this.started = true;
    this.draft.set((event.target as HTMLTextAreaElement).value);
    this.draftChange.emit(this.draft());
  }

  protected onKeydown(event: KeyboardEvent): void {
    // Keys typed here belong to the text, not to the canvas shortcuts.
    event.stopPropagation();
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.finish(false);
    }
  }

  /** Ends editing: saves the draft when `save` and it changed, otherwise cancels. */
  finish(save: boolean): void {
    if (this.done) {
      return;
    }
    this.done = true;
    const text = this.currentText();
    if (save && text !== this.initial) {
      this.commit.emit(text);
    } else {
      this.cancelled.emit();
    }
  }

  private currentText(): string {
    return this.started ? this.draft() : this.text();
  }

  /** Seeds the draft from the starting text (called by the host after inputs are set). */
  ngOnInit(): void {
    this.initial = this.original() ?? this.text();
    this.draft.set(this.text());
  }
}
