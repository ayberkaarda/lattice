import { Component } from '@angular/core';
import { render, screen } from '@testing-library/angular';

import { App } from './app';

@Component({
  selector: 'app-test-page',
  template: '<h1>Routed page</h1>',
})
class TestPage {}

describe('App shell', () => {
  it('renders the header brand linking to the root route', async () => {
    await render(App);

    const brand = screen.getByRole('link', { name: 'Lattice' });
    expect(brand.getAttribute('href')).toBe('/');
    expect(screen.getByText('Collaborative mind mapping')).toBeTruthy();
    expect(screen.getByRole('banner')).toBeTruthy();
  });

  it('offers a skip link that targets the focusable main region', async () => {
    await render(App);

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    const main = screen.getByRole('main');
    expect(skipLink.getAttribute('href')).toBe(`#${main.id}`);
    expect(main.getAttribute('tabindex')).toBe('-1');
  });

  it('renders the routed page inside the main region', async () => {
    const { navigate } = await render(App, {
      routes: [{ path: '', component: TestPage }],
    });

    await navigate('/');

    const heading = await screen.findByRole('heading', { name: 'Routed page' });
    expect(screen.getByRole('main').contains(heading)).toBe(true);
  });
});
