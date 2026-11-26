# ADR 0008: Build the UI kit in-house on headless primitives and design tokens

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

The app needs consistent, accessible controls (buttons, form fields, dialogs, menus, toasts, tooltips) in light and dark schemes. A styled third-party component library would impose its look and its release pace; writing focus management, keyboard handling, and overlay positioning from scratch is error-prone.

## Decision

Write the components in `src/app/shared/ui` ourselves, and take behavior (keyboard navigation, focus handling, overlays) from the headless `@angular/aria` and `@angular/cdk` primitives. All visual values come from CSS custom properties in `src/styles/tokens.css`, defined with `light-dark()` so one set serves both schemes. The user's choice (`system`, `light`, `dark`) is a local preference stored in `localStorage` and applied as `data-theme` on the root element. Fonts are self-hosted. Accessibility is checked automatically with axe in the full-stack tests, in both schemes.

## Consequences

- The look is ours and changes in one place (the tokens).
- Interaction behavior is shared with widely used primitives rather than reimplemented.
- We maintain every component, and new controls must be added to the kit before use in features.
- Theming needs a browser with `light-dark()` support.
