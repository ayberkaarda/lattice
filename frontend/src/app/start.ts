import type { AppConfig } from './core/config/app-config';

export interface StartDependencies {
  readonly loadConfig: () => Promise<AppConfig>;
  readonly bootstrap: (config: AppConfig) => Promise<unknown>;
  readonly reportFailure: (error: unknown) => void;
}

/** Loads the runtime config first and only then bootstraps the application. */
export async function startApp(deps: StartDependencies): Promise<void> {
  try {
    const config = await deps.loadConfig();
    await deps.bootstrap(config);
  } catch (error: unknown) {
    deps.reportFailure(error);
  }
}

/** Replaces the page content with an accessible, localized startup error message. */
export function renderStartupFailure(doc: Document, error: unknown): void {
  console.error(error);
  const message = doc.createElement('p');
  message.setAttribute('role', 'alert');
  message.textContent = $localize`:@@startup.failure:Lattice could not start. Please reload the page.`;
  doc.body.replaceChildren(message);
}
