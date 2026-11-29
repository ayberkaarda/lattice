import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/*
 * Layout check for the outline's hidden mode in a real browser. The component itself is
 * covered in jsdom (map-outline.spec.ts), which has no layout; here its stylesheet and the
 * design tokens are applied to the same markup the template renders, and focus moves into it.
 */

const STYLESHEETS = [
  new URL('../../../../styles/tokens.css', import.meta.url).href,
  new URL('../../../../styles/base.css', import.meta.url).href,
  new URL('./map-outline.css', import.meta.url).href,
];
const HOST = 'app-map-outline';

let fixture: HTMLElement;
let sheet: HTMLStyleElement;

/** Rewrites `:host` and `:host(...)` into selectors on the host element, as encapsulation does. */
function unscoped(css: string): string {
  let out = '';
  let rest = css;
  for (let at = rest.indexOf(':host'); at !== -1; at = rest.indexOf(':host')) {
    out += rest.slice(0, at) + HOST;
    rest = rest.slice(at + ':host'.length);
    if (!rest.startsWith('(')) {
      continue;
    }
    let depth = 0;
    let end = 0;
    for (; end < rest.length; end += 1) {
      depth += rest[end] === '(' ? 1 : rest[end] === ')' ? -1 : 0;
      if (depth === 0) {
        break;
      }
    }
    out += rest.slice(1, end);
    rest = rest.slice(end + 1);
  }
  return out + rest;
}

async function loadStyles(): Promise<void> {
  const sources = await Promise.all(
    STYLESHEETS.map(async (url) => {
      // `text/css` makes the dev server send the stylesheet itself, not a JS module.
      const response = await fetch(url, { headers: { accept: 'text/css' } });
      expect(response.ok).toBe(true);
      return response.text();
    }),
  );
  sheet = document.createElement('style');
  sheet.textContent = sources.map(unscoped).join('\n');
  document.head.append(sheet);
}

function frame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
}

/** One tree item with `depth` levels of single children below it, plus some siblings. */
function branch(label: string, depth: number): HTMLLIElement {
  const item = document.createElement('li');
  item.className = 'item';
  item.setAttribute('role', 'treeitem');
  item.tabIndex = -1;
  item.dataset['nodeId'] = label;
  const row = document.createElement('span');
  row.className = 'row';
  row.innerHTML = '<span class="twisty" aria-hidden="true"></span>';
  const text = document.createElement('span');
  text.className = 'label';
  text.textContent = label;
  row.append(text);
  item.append(row);
  if (depth > 0) {
    const group = document.createElement('ul');
    group.className = 'group';
    group.setAttribute('role', 'group');
    for (let index = 0; index < 3; index += 1) {
      group.append(branch(`${label}.${String(index + 1)}`, index === 2 ? depth - 1 : 0));
    }
    item.append(group);
  }
  return item;
}

/** The markup of map-outline.html for a map that is taller than the panel. */
function renderOutline(): { host: HTMLElement; section: HTMLElement; deep: HTMLElement } {
  const host = document.createElement(HOST);
  host.dataset['mode'] = 'hidden';
  host.innerHTML = `
    <section class="outline" aria-labelledby="lt-outline-title">
      <header class="head">
        <h2 id="lt-outline-title" class="title">Map outline</h2>
        <p id="lt-outline-help" class="help">
          Up and Down move between nodes, Right and Left open and close branches, Enter shows the
          node on the canvas.
        </p>
      </header>
      <ul class="tree" role="tree" aria-labelledby="lt-outline-title"></ul>
    </section>`;
  const tree = host.querySelector('.tree');
  const root = branch('Node 1', 12);
  tree?.append(root);
  fixture.append(host);
  const items = root.querySelectorAll<HTMLElement>('.item');
  const deep = items.item(items.length - 1);
  const section = host.querySelector<HTMLElement>('section.outline');
  if (section === null) throw new Error('no outline section');
  return { host, section, deep };
}

beforeEach(async () => {
  fixture = document.createElement('div');
  document.body.append(fixture);
  await loadStyles();
});

afterEach(() => {
  fixture.remove();
  sheet.remove();
});

describe('outline hidden mode in a real browser', () => {
  it('opens with its heading in view when focus lands on a deep item', async () => {
    const { section, deep } = renderOutline();
    await frame();
    // Hidden until focused: clipped to a single pixel.
    expect(section.closest(HOST)?.getBoundingClientRect().height).toBe(1);

    deep.focus();
    await frame();
    await frame();

    const tree = section.querySelector<HTMLElement>('.tree');
    const heading = section.querySelector<HTMLElement>('.title');
    if (tree === null || heading === null) throw new Error('outline markup missing');
    const box = section.getBoundingClientRect();
    const head = heading.getBoundingClientRect();
    const list = tree.getBoundingClientRect();
    const item = deep.getBoundingClientRect();

    // The panel is open with its heading at the top, not scrolled out of view.
    expect(box.height).toBeGreaterThan(100);
    expect(section.scrollTop).toBe(0);
    expect(head.top).toBeGreaterThanOrEqual(box.top);
    expect(head.bottom).toBeLessThanOrEqual(list.top);
    // Taller content scrolls inside the tree, which stays within the panel.
    expect(tree.scrollHeight).toBeGreaterThan(tree.clientHeight);
    expect(list.bottom).toBeLessThanOrEqual(box.bottom);
    // The focused item is scrolled into the tree's own viewport.
    expect(item.top).toBeGreaterThanOrEqual(list.top - 1);
    expect(item.bottom).toBeLessThanOrEqual(list.bottom + 1);
    expect(document.activeElement).toBe(deep);
  });
});
