/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = resolve(process.cwd(), 'src');

function read(path: string): string {
  return readFileSync(resolve(SRC, path), 'utf8');
}

describe('text control styles', () => {
  it('ship globally from the styles entry', () => {
    const entry = read('styles.css');
    expect(entry).toContain("@import './styles/controls.css';");
    expect(entry.indexOf('tokens.css')).toBeLessThan(entry.indexOf('controls.css'));
  });

  it('cover every control the appInput directive attaches to', () => {
    const controls = read('styles/controls.css');
    for (const selector of [
      '.lt-input {',
      'select.lt-input',
      'textarea.lt-input',
      'input.lt-input',
    ]) {
      expect(controls).toContain(selector);
    }
    expect(controls).toContain(".lt-input[aria-invalid='true']");
    expect(controls).toContain('.lt-input:disabled');
  });

  it('no longer depend on a form field being rendered', () => {
    const field = read('app/shared/ui/form-field/form-field.css');
    expect(field).not.toContain('.lt-input');
  });
});
