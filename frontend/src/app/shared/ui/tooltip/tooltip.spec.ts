import { Component, signal } from '@angular/core';
import { type ComponentFixture } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';

import { Tooltip, TOOLTIP_HIDE_DELAY } from './tooltip';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

@Component({
  imports: [Tooltip],
  template: `
    @if (shown()) {
      <button type="button" [appTooltip]="text()" appTooltipShowDelay="150">Share</button>
    }
    <button type="button" aria-label="Add node" appTooltip="Add node">+</button>
    <button type="button" [appTooltip]="''" [appTooltipPosition]="'end'">Empty</button>
  `,
})
class Host {
  readonly shown = signal(true);
  readonly text = signal('Invite collaborators');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bubble(): HTMLElement | null {
  return document.querySelector<HTMLElement>('app-tooltip-panel');
}

async function settle(fixture: ComponentFixture<Host>, ms = 0): Promise<void> {
  await sleep(ms);
  await fixture.whenStable();
}

async function focusByKeyboard(
  fixture: ComponentFixture<Host>,
  target: HTMLElement,
): Promise<void> {
  fireEvent.keyDown(document.body, { key: 'Tab' });
  target.focus();
  await settle(fixture);
}

describe('Tooltip', () => {
  it('describes its host for assistive technology', async () => {
    await render(Host);

    const share = screen.getByRole('button', { name: 'Share' });
    const describedBy = share.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(describedBy)?.textContent).toBe('Invite collaborators');
  });

  it('does not repeat a description equal to the accessible name', async () => {
    await render(Host);

    expect(screen.getByRole('button', { name: 'Add node' }).hasAttribute('aria-describedby')).toBe(
      false,
    );
  });

  it('shows after the hover delay and stays while the pointer moves onto it', async () => {
    const { fixture } = await render(Host);
    const share = screen.getByRole('button', { name: 'Share' });

    fireEvent.mouseEnter(share);
    expect(bubble()).toBeNull();
    await vi.waitFor(() => {
      expect(bubble()?.textContent).toBe('Invite collaborators');
    });
    await fixture.whenStable();
    expect(bubble()?.getAttribute('aria-hidden')).toBe('true');

    fireEvent.mouseLeave(share);
    const panel = bubble();
    if (panel) {
      fireEvent.mouseEnter(panel);
    }
    await settle(fixture, TOOLTIP_HIDE_DELAY + 30);
    expect(bubble()).not.toBeNull();

    if (panel) {
      fireEvent.mouseLeave(panel);
    }
    await settle(fixture, TOOLTIP_HIDE_DELAY + 30);
    expect(bubble()).toBeNull();
  });

  it('cancels a pending show when the pointer leaves first', async () => {
    const { fixture } = await render(Host);
    const share = screen.getByRole('button', { name: 'Share' });

    fireEvent.mouseEnter(share);
    fireEvent.mouseLeave(share);
    await settle(fixture, TOOLTIP_HIDE_DELAY + 30);

    expect(bubble()).toBeNull();
  });

  it('shows on keyboard focus but not on mouse focus', async () => {
    const { fixture } = await render(Host);
    const share = screen.getByRole('button', { name: 'Share' });

    // buttons/detail make it a real pointer press rather than a screen reader's synthetic one.
    fireEvent.mouseDown(share, { buttons: 1, detail: 1 });
    share.focus();
    await settle(fixture);
    expect(bubble()).toBeNull();
    share.blur();

    await focusByKeyboard(fixture, share);
    expect(bubble()?.textContent).toBe('Invite collaborators');

    fireEvent.focusOut(share);
    await settle(fixture);
    expect(bubble()).toBeNull();
  });

  it('is dismissed with Escape without moving focus', async () => {
    const { fixture } = await render(Host);
    const share = screen.getByRole('button', { name: 'Share' });
    await focusByKeyboard(fixture, share);
    expect(bubble()).not.toBeNull();

    fireEvent.keyDown(share, { key: 'Escape' });
    await settle(fixture);

    expect(bubble()).toBeNull();
    expect(document.activeElement).toBe(share);
  });

  it('hides on click and follows text changes', async () => {
    const { fixture } = await render(Host);
    const share = screen.getByRole('button', { name: 'Share' });
    await focusByKeyboard(fixture, share);

    fixture.componentInstance.text.set('Share with your team');
    await settle(fixture);
    expect(bubble()?.textContent).toBe('Share with your team');
    const describedBy = share.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(describedBy)?.textContent).toBe('Share with your team');

    fireEvent.click(share);
    await settle(fixture);
    expect(bubble()).toBeNull();
  });

  it('never shows an empty tooltip', async () => {
    const { fixture } = await render(Host);
    const empty = screen.getByRole('button', { name: 'Empty' });

    await focusByKeyboard(fixture, empty);

    expect(bubble()).toBeNull();
    expect(empty.hasAttribute('aria-describedby')).toBe(false);
  });

  it('cleans up its description and bubble when destroyed', async () => {
    const { fixture } = await render(Host);
    const share = screen.getByRole('button', { name: 'Share' });
    await focusByKeyboard(fixture, share);
    const describedBy = share.getAttribute('aria-describedby') ?? '';

    fixture.componentInstance.shown.set(false);
    await settle(fixture);

    expect(bubble()).toBeNull();
    expect(document.getElementById(describedBy)).toBeNull();
  });
});
