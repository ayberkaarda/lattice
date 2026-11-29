import { InteractivityChecker } from '@angular/cdk/a11y';
import { Component, Injectable, signal, viewChild } from '@angular/core';
import { fireEvent, render, screen } from '@testing-library/angular';

import { ApiError } from '../../core/http/api-error';
import { ToastService } from '../../shared/ui';
import { MapExportLauncher } from './map-export-launcher';
import {
  type ExportFormat,
  MapExporter,
  NothingToExportError,
  type PngSourceProvider,
} from './map-exporter';

/** jsdom has no layout, so every element would count as invisible and untabbable. */
@Injectable()
class LayoutFreeChecker extends InteractivityChecker {
  override isVisible(): boolean {
    return true;
  }
}

class FakeExporter {
  readonly png = vi.fn((_provider: PngSourceProvider, title: string) =>
    Promise.resolve(`${title}.png`),
  );
  readonly text = vi.fn((_mapId: string, kind: string) =>
    Promise.resolve(kind === 'json' ? 'Plan.json' : 'Plan.md'),
  );
  readonly warmUp = vi.fn();
}

const provider: PngSourceProvider = () => null;

@Component({
  imports: [MapExportLauncher],
  template: `
    <button type="button" (click)="launcher().open()">Open export</button>
    <app-map-export
      [mapId]="'map-1'"
      [mapTitle]="'Plan'"
      [pngSource]="source"
      [shortcut]="shortcut()"
      (exported)="exported.push($event)"
    />
  `,
})
class Host {
  readonly launcher = viewChild.required(MapExportLauncher);
  readonly shortcut = signal(true);
  readonly source = provider;
  readonly exported: ExportFormat[] = [];
}

let stable: () => Promise<void> = () => Promise.resolve();

/** Lets timers, promises and change detection settle. */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve));
  await stable();
}

let onLine = true;

beforeEach(() => {
  vi.useRealTimers();
  onLine = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onLine);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  const exporter = new FakeExporter();
  const toasts = { show: vi.fn() };
  const view = await render(Host, {
    providers: [
      { provide: InteractivityChecker, useClass: LayoutFreeChecker },
      { provide: MapExporter, useValue: exporter },
      { provide: ToastService, useValue: toasts },
    ],
  });
  stable = () => view.fixture.whenStable();
  return { ...view, exporter, toasts, host: view.fixture.componentInstance };
}

async function openDialog(): Promise<HTMLElement> {
  const trigger = screen.getByRole('button', { name: 'Open export' });
  trigger.focus();
  fireEvent.click(trigger);
  await tick();
  return trigger;
}

function submit(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Export' });
}

describe('Export dialog', () => {
  it('opens with the image option chosen and describes every format', async () => {
    const { exporter } = await setup();
    await openDialog();

    const dialog = screen.getByRole('dialog', { name: 'Export map' });
    expect(dialog).toBeTruthy();
    const image = screen.getByRole('radio', { name: /Image/ });
    expect((image as HTMLInputElement).checked).toBe(true);
    expect(document.activeElement).toBe(image);
    expect(image.getAttribute('aria-describedby')).toBe('lt-export-hint-png');
    expect(screen.getByText(/as you see it, with your collapsed branches/)).toBeTruthy();
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(exporter.warmUp).toHaveBeenCalled();
  });

  it('exports the PNG, confirms with a toast and returns focus to the opener', async () => {
    const { exporter, toasts, host } = await setup();
    const trigger = await openDialog();

    fireEvent.click(submit());
    await tick();
    await tick();

    expect(exporter.png).toHaveBeenCalledWith(provider, 'Plan');
    expect(toasts.show).toHaveBeenCalledWith({ tone: 'success', message: 'Downloaded Plan.png.' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(host.exported).toEqual(['png']);
    expect(document.activeElement).toBe(trigger);
  });

  it('downloads Markdown and JSON through the server export', async () => {
    const { exporter, host } = await setup();
    await openDialog();
    fireEvent.click(screen.getByRole('radio', { name: /Markdown/ }));
    fireEvent.click(submit());
    await tick();
    expect(exporter.text).toHaveBeenCalledWith('map-1', 'markdown');
    expect(exporter.png).not.toHaveBeenCalled();
    expect(host.exported).toEqual(['markdown']);
  });

  it('opens on a requested format', async () => {
    const { exporter, host } = await setup();
    const closed = host.launcher().open('json');
    await tick();
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /JSON/ }).checked).toBe(true);
    fireEvent.click(submit());
    expect(await closed).toBe('json');
    expect(exporter.text).toHaveBeenCalledWith('map-1', 'json');
  });

  it('keeps the image available offline and explains why the others are not', async () => {
    const { exporter } = await setup();
    await openDialog();

    onLine = false;
    window.dispatchEvent(new Event('offline'));
    await tick();

    expect(screen.getByRole('status').textContent).toContain('You are offline');
    fireEvent.click(screen.getByRole('radio', { name: /Markdown/ }));
    await tick();
    expect(screen.getAllByText('Needs a connection.')).toHaveLength(2);
    expect(submit().disabled).toBe(true);
    fireEvent.submit(submit().form ?? document.body);
    expect(exporter.text).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: /Image/ }));
    await tick();
    expect(submit().disabled).toBe(false);

    onLine = true;
    window.dispatchEvent(new Event('online'));
    await tick();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows server and drawing errors and stays open', async () => {
    const { exporter } = await setup();
    exporter.text.mockRejectedValueOnce(
      new ApiError({ status: 403, reason: 'FORBIDDEN', title: 'x', detail: 'x' }),
    );
    exporter.png
      .mockRejectedValueOnce(new NothingToExportError())
      .mockRejectedValueOnce(new Error('canvas'));
    await openDialog();

    fireEvent.click(submit());
    await tick();
    expect(screen.getByRole('alert').textContent).toContain('The map is still loading');

    fireEvent.click(submit());
    await tick();
    expect(screen.getByRole('alert').textContent).toContain('The image could not be created');

    fireEvent.click(screen.getByRole('radio', { name: /JSON/ }));
    await tick();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(submit());
    await tick();
    expect(screen.getByRole('alert').textContent).toContain('You do not have permission');

    exporter.text.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(submit());
    await tick();
    expect(screen.getByRole('alert').textContent).toContain('The export failed');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('answers Ctrl/Cmd+E once at a time and can be switched off', async () => {
    const { host, fixture } = await setup();

    fireEvent.keyDown(document, { key: 'e', ctrlKey: true });
    await tick();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(host.launcher().isOpen).toBe(true);
    fireEvent.keyDown(document, { key: 'E', metaKey: true });
    await tick();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await tick();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(host.exported).toEqual([]);

    fireEvent.keyDown(document, { key: 'e', ctrlKey: true, shiftKey: true });
    await tick();
    expect(screen.queryByRole('dialog')).toBeNull();

    host.shortcut.set(false);
    fixture.detectChanges();
    fireEvent.keyDown(document, { key: 'e', ctrlKey: true });
    await tick();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
