# Canvas Open Source Auth Workspace Design

## Summary

This change removes Canvas's dependency on the company-internal auth service and replaces the current app-selection product flow with a user-owned workspace model backed by `better-auth`.

The open-source version should let a user:

- register with email and password
- sign in with email and password
- automatically receive a personal workspace on first registration
- enter that workspace without choosing an app
- navigate from the workspace into dashboards

The product surface no longer exposes `app` as a user-facing concept. Internally, this iteration incrementally renames platform boundaries toward `workspace` while keeping the existing tenant-backed persistence model compatible.

## Goals

- Remove the dependency on the internal auth API and `amtoken`-based flows.
- Use `better-auth` for email/password registration, login, logout, and session handling.
- Auto-create one personal workspace per user at registration time.
- Remove app inventory and app switching from the portal UX.
- Remove workbook from the primary product path.
- Route authenticated users into their workspace and then into dashboards.
- Prefer `workspace` naming for new or changed boundaries while preserving compatibility with existing `tenantId` persistence during this phase.

## Non-Goals

- Social sign-on
- Email verification
- Password reset / forgot password
- Removing all tenant-era naming or fields from the database in one pass
- Supporting multiple workspaces per user in this iteration
- Rebuilding unrelated dashboard, dataset, or ingestion behavior

## Current Problems

The current main branch is not suitable as an open-source baseline because:

- portal auth depends on an internal auth service
- portal requests depend on `Authorization: Bearer <amtoken>`
- the product requires app inventory and app selection before normal navigation
- many route and component surfaces expose `app` directly
- workbook still appears in the main navigation model even though the desired user journey is now workspace to dashboard

That makes local setup and external adoption harder than necessary and keeps the product model more complex than the open-source version needs.

## Chosen Approach

Use `better-auth` as the only portal authentication system and move Canvas to a single-workspace-per-user model.

At the product layer:

- users register and log in directly with Canvas
- each user owns one personal workspace
- there is no app inventory page or app switcher
- workbook is removed from the primary navigation path

At the persistence layer:

- existing tenant-backed storage remains in place for now
- a user's workspace maps to a dedicated tenant-like record
- request context and new contracts should speak in `workspace` terms
- repositories and stores may continue to accept `tenantId` internally during the migration period

This keeps the rollout focused on the two real blockers for open-source use: auth dependency and app-scoped product complexity.

## User Flow

### Registration

1. User opens `/portal/register`.
2. User submits email and password.
3. Canvas creates the auth user through `better-auth`.
4. Canvas creates a personal workspace for that user.
5. Canvas creates an owner membership from the user to that workspace.
6. Canvas establishes a logged-in session.
7. Canvas redirects:
   - to the selected/default dashboard if one exists
   - otherwise to the dashboard list

### Login

1. User opens `/portal/login`.
2. User signs in with email and password.
3. Canvas restores the authenticated session.
4. Canvas resolves the user's workspace.
5. Canvas redirects:
   - to the selected/default dashboard if one exists
   - otherwise to the dashboard list

### Authenticated navigation

- The user lands inside their own workspace implicitly.
- The user does not choose or switch apps.
- The primary journey is:
  - login
  - workspace
  - dashboard list or default dashboard

## Route Design

Portal routes should converge toward:

- `/portal/login`
- `/portal/register`
- `/portal`
- `/portal/dashboards`
- `/portal/dashboards/[dashboardId]`
- `/portal/datasets`
- `/portal/datasets/[datasetId]`

Workbook routes may remain in code temporarily for compatibility, but they are no longer part of the main product path and should not appear in primary navigation or entry flows.

Behavior:

- `/portal` acts as the authenticated entry point for the user's workspace.
- If the user has a default dashboard, redirect to `/portal/dashboards/[dashboardId]`.
- Otherwise, redirect or render `/portal/dashboards`.
- Unauthenticated requests redirect to `/portal/login`.

## Auth Design

`better-auth` becomes the source of truth for:

- user registration
- user login
- user logout
- session cookies / session validation

Canvas removes the following from the portal happy path:

- internal auth base URL dependencies
- external authorization resolver calls
- `amtoken`
- app inventory fetches
- session-selected app switching

The backend request pipeline should resolve the current user from the `better-auth` session, then load the user's workspace and inject it into request context.

## Workspace Model

This iteration intentionally separates user-facing semantics from persistence compatibility.

User-facing model:

- every user has one personal workspace
- the workspace is the main isolation boundary exposed in product behavior

Implementation model:

- a workspace maps to the existing tenant-like scope
- changed route handlers, contracts, helpers, and component props should prefer `workspace` naming
- underlying storage code may temporarily continue using `tenantId`

This allows an incremental migration:

- external API and UI become workspace-first now
- low-level persistence naming can be cleaned up later without blocking open-source release

## Backend Changes

### Replace auth integration

- Remove portal-facing dependence on the current internal auth module behavior.
- Add `better-auth` integration for user/session management.
- Resolve the current authenticated user from the auth session in backend and web BFF routes.

### Add workspace resolution

- Introduce a workspace resolver that maps the current user to their personal workspace.
- Ensure dashboard, dataset, and related portal APIs derive scope from the current user's workspace rather than URL `appName` or selected app session state.

### Remove app-oriented auth endpoints from the main flow

These paths should be removed or retired from the portal primary flow:

- `/auth/apps`
- `/auth/select-app`

If any compatibility layer remains temporarily, it should not be used by the new portal.

## Web Changes

### Auth pages

- Add or update registration and login pages for email/password auth.
- Add logout affordance using the new auth system.

### Portal shell

- Remove app switcher UI and app-related copy.
- Remove workbook from primary navigation.
- Reframe shell copy around the user's workspace and dashboards.

### Portal entry

- Replace app inventory landing behavior with workspace entry behavior.
- Resolve the authenticated session and redirect users to their default dashboard or dashboard list.

### Dashboard-focused navigation

- Keep dashboard management as the primary post-login experience.
- Continue to support datasets where already implemented, but not as the primary landing flow.

## Data and Migration Strategy

Use a staged migration strategy.

### Stage 1: Product boundary migration

- switch auth to `better-auth`
- create users and sessions locally
- auto-create a personal workspace on registration
- remove app inventory and switching from web and backend boundaries
- remove workbook from primary navigation

### Stage 2: Naming migration

- use `workspace` terminology for new or touched route handlers, helpers, types, and UI props
- keep internal repository/store adapters compatible with existing `tenantId` naming until a later cleanup pass

### Existing data

For compatibility, existing tenant-scoped records should be treated as workspace-scoped records during this iteration.

For local open-source bootstrap, a clean seed path is sufficient. The system does not need to preserve complex migration behavior from internal auth-era production data as part of this initial open-source baseline.

## Error Handling

- Unauthenticated portal page requests redirect to `/portal/login`.
- Unauthenticated API requests return `401`.
- Authenticated users without a workspace should trigger explicit workspace initialization handling; auto-repair is acceptable if safe.
- If registration succeeds but workspace creation fails, the flow should roll back rather than leaving a partially initialized account.
- If a dashboard is missing or outside the current user's workspace, return `404`.
- If the user has no default dashboard, show the dashboard list empty state instead of treating it as an error.

## Testing Strategy

Backend:

- registration creates auth user, workspace, and owner membership
- login/session resolution identifies the current user
- workspace resolution injects the correct scope for dashboard and dataset routes
- removed app-selection endpoints are no longer part of the portal flow

Web:

- register page and login page happy paths
- unauthenticated portal access redirects to login
- authenticated user with default dashboard is redirected to that dashboard
- authenticated user without default dashboard lands on dashboard list
- portal shell no longer renders app switcher or workbook navigation

Integration:

- register -> workspace creation -> authenticated redirect
- login -> workspace resolution -> dashboard/list redirect

Naming:

- changed tests and boundary types should use `workspace` terminology where practical
- do not require a full repository-wide `tenantId` rename in this iteration

## Risks

- Current auth assumptions are spread across backend and web helper layers.
- Many existing tests and contracts still use app- or tenant-oriented naming.
- Workbook references may be entangled with dashboard creation or navigation copy.
- Session integration across Next.js and backend needs a clear ownership model to avoid duplicate auth logic.

## Mitigations

- Keep the first phase focused on auth replacement and portal path simplification.
- Introduce workspace adapters at the boundaries instead of rewriting all persistence code at once.
- Remove workbook from the UX before attempting deeper data-model cleanup.
- Prefer targeted migration with strong route, auth, and redirect tests over broad refactoring.
