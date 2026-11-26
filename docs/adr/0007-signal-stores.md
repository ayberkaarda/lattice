# ADR 0007: Hold client state in signal stores

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

The Angular app keeps server data (workspaces, members, invitations) and session state that several components read and that change from several places: user actions, navigation, and other tabs. Scattered component fields and ad-hoc observables make loading, error, paging, and stale-response handling inconsistent.

## Decision

Keep shared client state in stores built with `@ngrx/signals`. A store owns its state, exposes it as signals and computed values, and changes it only through its own methods. Components read signals and call store methods; they do not call the API clients directly for shared data. Stores guard against out-of-order responses (a newer request supersedes an older one). Purely local view state stays in the component.

## Consequences

- Loading, error, and paging behavior is written once per store and tested without rendering.
- Change detection follows signals, so components need no manual subscriptions for store data.
- One more library is a dependency of the app and must be kept in step with Angular.
- Contributors must decide per piece of state whether it is shared (store) or local (component).
