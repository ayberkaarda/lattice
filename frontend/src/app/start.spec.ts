import type { AppConfig } from './core/config/app-config';
import { renderStartupFailure, startApp, type StartDependencies } from './start';

const config: AppConfig = { apiUrl: '/api/v1', wsUrl: '/ws' };

function createDeps(overrides: Partial<StartDependencies> = {}): StartDependencies {
  return {
    loadConfig: vi.fn<StartDependencies['loadConfig']>().mockResolvedValue(config),
    bootstrap: vi.fn<StartDependencies['bootstrap']>().mockResolvedValue(undefined),
    reportFailure: vi.fn<StartDependencies['reportFailure']>(),
    ...overrides,
  };
}

describe('startApp', () => {
  it('bootstraps with the loaded config only after loading finished', async () => {
    const order: string[] = [];
    const deps = createDeps({
      loadConfig: () => {
        order.push('load');
        return Promise.resolve(config);
      },
      bootstrap: (loaded) => {
        order.push('bootstrap');
        expect(loaded).toBe(config);
        return Promise.resolve();
      },
    });

    await startApp(deps);

    expect(order).toEqual(['load', 'bootstrap']);
    expect(deps.reportFailure).not.toHaveBeenCalled();
  });

  it('does not bootstrap when the config cannot be loaded', async () => {
    const failure = new Error('config missing');
    const deps = createDeps({
      loadConfig: vi.fn<StartDependencies['loadConfig']>().mockRejectedValue(failure),
    });

    await startApp(deps);

    expect(deps.bootstrap).not.toHaveBeenCalled();
    expect(deps.reportFailure).toHaveBeenCalledWith(failure);
  });

  it('reports a bootstrap failure', async () => {
    const failure = new Error('bootstrap failed');
    const deps = createDeps({
      bootstrap: vi.fn<StartDependencies['bootstrap']>().mockRejectedValue(failure),
    });

    await startApp(deps);

    expect(deps.reportFailure).toHaveBeenCalledWith(failure);
  });
});

describe('renderStartupFailure', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('replaces the page with an alert and logs the error', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('boom');
    document.body.innerHTML = '<app-root></app-root>';

    renderStartupFailure(document, failure);

    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('Lattice could not start. Please reload the page.');
    expect(document.body.querySelector('app-root')).toBeNull();
    expect(consoleError).toHaveBeenCalledWith(failure);
  });
});
