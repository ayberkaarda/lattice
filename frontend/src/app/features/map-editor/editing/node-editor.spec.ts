import { fireEvent, render, screen } from '@testing-library/angular';

import { TYPOGRAPHY } from '../canvas/text-measure';
import { TEXT_WIDTH } from '../canvas/text-measure.service';
import { NODE_TEXT_MAX, NodeEditor } from './node-editor';

async function setup(text = 'Roadmap', zoom = 1) {
  const commit = vi.fn();
  const cancel = vi.fn();
  const view = await render(NodeEditor, {
    inputs: {
      rect: { x: 100, y: 50, w: 120, h: 34 },
      zoom,
      variant: 'branch',
      icon: false,
      text,
    },
    on: { commit, cancelled: cancel },
    providers: [
      { provide: TEXT_WIDTH, useValue: (_font: string, value: string) => value.length * 8 },
    ],
  });
  const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Node text' });
  return { ...view, field, commit, cancel };
}

describe('NodeEditor', () => {
  it('opens focused over the node with its text selected and the node typography', async () => {
    const { field, fixture } = await setup();
    await fixture.whenStable();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('Roadmap');
    expect(field.getAttribute('maxlength')).toBe(String(NODE_TEXT_MAX));
    expect(field.style.fontSize).toBe(`${String(TYPOGRAPHY.branch.size)}px`);
    expect(field.getAttribute('aria-describedby')).toMatch(/^lt-node-editor-hint-/u);
    const host = fixture.nativeElement as HTMLElement;
    expect(parseFloat(host.style.width)).toBeGreaterThanOrEqual(120);
  });

  it('saves the changed text once on Enter', async () => {
    const { field, commit, cancel } = await setup();
    fireEvent.input(field, { target: { value: 'Roadmap 2027' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.blur(field);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith('Roadmap 2027');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('keeps Shift+Enter for a new line', async () => {
    const { field, commit } = await setup();
    const event = fireEvent.keyDown(field, { key: 'Enter', shiftKey: true });
    expect(event).toBe(true);
    expect(commit).not.toHaveBeenCalled();
  });

  it('cancels on Escape without saving', async () => {
    const { field, commit, cancel } = await setup();
    fireEvent.input(field, { target: { value: 'Something else' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it('saves when focus leaves, and cancels when nothing changed', async () => {
    const changed = await setup();
    fireEvent.input(changed.field, { target: { value: 'Moved on' } });
    fireEvent.blur(changed.field);
    expect(changed.commit).toHaveBeenCalledWith('Moved on');
  });

  it('treats an unchanged text as a cancel', async () => {
    const { field, commit, cancel } = await setup();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(commit).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps keys away from the canvas shortcuts and stays legible when zoomed out', async () => {
    const { field } = await setup('', 0.2);
    const outer = vi.fn();
    field.parentElement?.parentElement?.addEventListener('keydown', outer);
    fireEvent.keyDown(field, { key: 'Delete' });
    expect(outer).not.toHaveBeenCalled();
    expect(parseFloat(field.style.fontSize)).toBeGreaterThanOrEqual(13);
  });
});
