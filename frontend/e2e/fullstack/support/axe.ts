import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';

import { expect } from './fixtures';

/** The WCAG 2.2 AA rule set every page is checked against. */
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export const SCHEMES = ['light', 'dark'] as const;

/**
 * Runs axe on the current page and returns one line per violation, optionally only the serious
 * and critical ones (spec 7: none of those may remain on any page).
 */
export async function axeViolations(
  page: Page,
  { seriousOnly = false }: { seriousOnly?: boolean } = {},
): Promise<string[]> {
  await settleAnimations(page);
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return results.violations
    .filter(
      (violation) =>
        !seriousOnly || violation.impact === 'serious' || violation.impact === 'critical',
    )
    .map(
      (violation) =>
        `${violation.id} (${violation.impact ?? 'n/a'}): ${violation.nodes
          .slice(0, 3)
          .map((node) => node.target.join(' '))
          .join(', ')}${detail(violation.nodes[0]?.any[0]?.message)}`,
    );
}

/** Fails with the list of findings when axe reports any violation on the page. */
export async function expectNoViolations(
  page: Page,
  label: string,
  options: { seriousOnly?: boolean } = {},
): Promise<void> {
  expect(await axeViolations(page, options), `axe violations on ${label}`).toEqual([]);
}

function detail(message: string | undefined): string {
  return message === undefined ? '' : ` [${message}]`;
}

/**
 * Waits for running finite CSS animations and transitions (a dialog fading in, colours easing
 * after a colour-scheme switch) to end, so contrast is checked on the final colours and not on
 * a frame in between. Endless animations (loading indicators) are not waited for.
 */
async function settleAnimations(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? 0));
    await Promise.all(finite.map((animation) => animation.finished.catch(() => undefined)));
  });
}
