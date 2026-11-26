import { bootstrapApplication } from '@angular/platform-browser';

import { App } from './app/app';
import { createAppConfig } from './app/app.config';
import { loadAppConfig } from './app/core/config/app-config';
import { renderStartupFailure, startApp } from './app/start';

void startApp({
  loadConfig: () => loadAppConfig(),
  bootstrap: (config) => bootstrapApplication(App, createAppConfig(config)),
  reportFailure: (error) => {
    renderStartupFailure(document, error);
  },
});
