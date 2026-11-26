# ADR 0001: Keep the project in a monorepo

- **Status:** Accepted
- **Date:** 2026-11-26

## Context

Lattice includes a Django backend, an Angular frontend, API contract tooling, generated API types, and development/test service configuration. Backend API definitions and frontend types are related: changes to one side can require changes to the shared OpenAPI contract and generated code. The project is currently foundation-only.

## Decision

Keep the backend, frontend, API contracts and code generator, task runner, and Compose configurations in one repository.

## Consequences

- Contributors can review related backend, frontend, and contract changes together.
- A single task runner provides shared lint, type-check, test, end-to-end, and contract-generation entry points.
- CI can regenerate the API contract and types and check that generated output matches the committed files.
- Backend, frontend, and code-generation dependencies remain independently managed in their respective project directories.
- The repository contains several toolchains and service configurations, so contributors need the relevant Python, Node.js, and Docker Compose prerequisites.
