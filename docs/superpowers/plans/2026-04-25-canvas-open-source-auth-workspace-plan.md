# Canvas Open Source Auth Workspace Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace internal auth and app-selection portal flows with `better-auth`, auto-created personal workspaces, and a dashboard-first workspace experience.

**Architecture:** Use `better-auth` as the single auth/session system for the open-source portal. Resolve the logged-in user to a personal workspace at the web/backend boundary, expose workspace-first routing and types, and keep existing tenant-backed repositories behind compatibility adapters during the first migration phase.

**Tech Stack:** Better Auth, Next.js App Router, Fastify, React, Vitest, TypeScript, Prisma-backed services

---

## Chunk 1: Auth foundation and workspace bootstrap

### Task 1: Add failing tests for auth-backed user and workspace bootstrap

**Files:**
- Modify: `packages/db/src/seed.test.ts`
- Create: `packages/db/src/user-workspace-bootstrap.test.ts`
- Modify: `apps/backend/package.json`
- Modify: `apps/web/package.json`

- [ ] **Step 1: Write the failing tests**

Add tests that prove:
- a new user registration flow requires creating a personal workspace
- the workspace bootstrap also creates an owner membership
- package manifests expose the dependencies needed for `better-auth` integration

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest packages/db/src/user-workspace-bootstrap.test.ts`
Expected: FAIL because no bootstrap helper or auth-backed user creation path exists yet.

- [ ] **Step 3: Write minimal implementation**

Add the smallest shared bootstrap primitives needed to support:
- user creation hook-in points for auth registration
- workspace creation for a new user
- owner membership creation

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest packages/db/src/user-workspace-bootstrap.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/db/src/user-workspace-bootstrap.test.ts packages/db/src/seed.test.ts apps/backend/package.json apps/web/package.json
git commit -m "test: define user workspace bootstrap behavior"
```

### Task 2: Add `better-auth` server configuration and failing session tests

**Files:**
- Create: `packages/auth/src/better-auth.ts`
- Create: `packages/auth/src/better-auth.test.ts`
- Modify: `packages/auth/src/index.ts`
- Modify: `packages/auth/package.json`

- [ ] **Step 1: Write the failing tests**

Add tests that prove:
- the auth package exports a `better-auth` configuration entrypoint
- registration and login flows can be wired through a shared server config
- session validation can identify a current user shape needed by Canvas

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest packages/auth/src/better-auth.test.ts`
Expected: FAIL because the package does not yet expose a `better-auth` integration.

- [ ] **Step 3: Write minimal implementation**

Implement a shared auth module that:
- configures `better-auth`
- exposes helpers for session lookup
- defines the minimal user/session interface Canvas needs

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest packages/auth/src/better-auth.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/auth/src/better-auth.ts packages/auth/src/better-auth.test.ts packages/auth/src/index.ts packages/auth/package.json
git commit -m "feat: add better auth server integration"
```

## Chunk 2: Backend workspace-aware auth flow

### Task 3: Replace app-oriented auth routes with session-backed workspace resolution

**Files:**
- Modify: `apps/backend/src/modules/auth/app.ts`
- Modify: `apps/backend/src/modules/auth/app.test.ts`
- Modify: `apps/backend/src/api/app.ts`
- Modify: `apps/backend/src/server.ts`
- Create: `apps/backend/src/modules/auth/workspace-context.ts`
- Create: `apps/backend/src/modules/auth/workspace-context.test.ts`

- [ ] **Step 1: Write the failing tests**

Add tests that prove:
- backend request auth resolves the current user from session instead of `amtoken`
- the current user resolves to exactly one personal workspace
- dashboard-facing requests receive workspace context without `appName` selection
- `/auth/apps` and `/auth/select-app` are removed from the primary backend auth path

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest apps/backend/src/modules/auth/app.test.ts apps/backend/src/modules/auth/workspace-context.test.ts`
Expected: FAIL because the backend still depends on app-oriented auth behavior.

- [ ] **Step 3: Write minimal implementation**

Implement backend auth changes:
- wire session lookup from `better-auth`
- add workspace resolution helper(s)
- inject workspace context into request handling
- remove or retire app inventory/switch behavior from the portal flow

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest apps/backend/src/modules/auth/app.test.ts apps/backend/src/modules/auth/workspace-context.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/backend/src/modules/auth/app.ts apps/backend/src/modules/auth/app.test.ts apps/backend/src/api/app.ts apps/backend/src/server.ts apps/backend/src/modules/auth/workspace-context.ts apps/backend/src/modules/auth/workspace-context.test.ts
git commit -m "feat: resolve backend auth through workspace sessions"
```

### Task 4: Convert portal API routes to derive scope from current workspace

**Files:**
- Modify: `apps/web/src/app/api/canvas/session/route.ts`
- Modify: `apps/web/src/app/api/canvas/session/route.test.ts`
- Modify: `apps/web/src/app/api/canvas/dashboards/route.ts`
- Modify: `apps/web/src/app/api/canvas/dashboards/route.test.ts`
- Modify: `apps/web/src/app/api/canvas/datasets/route.ts`
- Modify: `apps/web/src/app/api/canvas/datasets/route.test.ts`
- Modify: any other changed `apps/web/src/app/api/canvas/**/route.ts` files that still require `appName`

- [ ] **Step 1: Write the failing tests**

Add tests that prove:
- session APIs return current user plus workspace-oriented session data
- dashboard and dataset APIs work without app selection or `appName` URL inputs
- API handlers reject unauthenticated access with `401`

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest apps/web/src/app/api/canvas/session/route.test.ts apps/web/src/app/api/canvas/dashboards/route.test.ts apps/web/src/app/api/canvas/datasets/route.test.ts`
Expected: FAIL because the current BFF layer still reflects app-scoped assumptions.

- [ ] **Step 3: Write minimal implementation**

Refactor the web API layer to:
- read the current authenticated user/session
- resolve the workspace scope once
- call backend services with workspace-derived context

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest apps/web/src/app/api/canvas/session/route.test.ts apps/web/src/app/api/canvas/dashboards/route.test.ts apps/web/src/app/api/canvas/datasets/route.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app/api/canvas/session/route.ts apps/web/src/app/api/canvas/session/route.test.ts apps/web/src/app/api/canvas/dashboards/route.ts apps/web/src/app/api/canvas/dashboards/route.test.ts apps/web/src/app/api/canvas/datasets/route.ts apps/web/src/app/api/canvas/datasets/route.test.ts
git commit -m "refactor: derive portal api scope from workspace session"
```

## Chunk 3: Portal UX simplification

### Task 5: Add login/register pages and workspace entry redirects

**Files:**
- Modify: `apps/web/src/app/portal/login/page.tsx`
- Create: `apps/web/src/app/portal/register/page.tsx`
- Create: `apps/web/src/app/portal/register/page.test.tsx`
- Modify: `apps/web/src/app/portal/page.tsx`
- Modify: `apps/web/src/app/portal/page.test.tsx`
- Modify: `apps/web/src/components/portal/login-form.tsx`
- Modify: `apps/web/src/components/portal/login-form.test.tsx`
- Modify: `apps/web/src/lib/portal/session.ts`

- [ ] **Step 1: Write the failing tests**

Add tests that prove:
- users can see registration and login forms
- successful login/register flows redirect to default dashboard when present
- users without a default dashboard land on the dashboard list
- unauthenticated portal entry redirects to login

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest apps/web/src/app/portal/login/page.test.tsx apps/web/src/app/portal/register/page.test.tsx apps/web/src/app/portal/page.test.tsx apps/web/src/components/portal/login-form.test.tsx`
Expected: FAIL because the portal entry flow still depends on the old auth/session model.

- [ ] **Step 3: Write minimal implementation**

Implement the auth entry UX:
- register page
- login page updates
- workspace-aware portal entry redirect logic
- session helpers needed by the pages

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest apps/web/src/app/portal/login/page.test.tsx apps/web/src/app/portal/register/page.test.tsx apps/web/src/app/portal/page.test.tsx apps/web/src/components/portal/login-form.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app/portal/login/page.tsx apps/web/src/app/portal/register/page.tsx apps/web/src/app/portal/register/page.test.tsx apps/web/src/app/portal/page.tsx apps/web/src/app/portal/page.test.tsx apps/web/src/components/portal/login-form.tsx apps/web/src/components/portal/login-form.test.tsx apps/web/src/lib/portal/session.ts
git commit -m "feat: add workspace auth entry flow"
```

### Task 6: Remove app and workbook from the primary portal UI

**Files:**
- Modify: `apps/web/src/components/portal/portal-shell.tsx`
- Modify: `apps/web/src/components/portal/app-switcher.tsx`
- Modify: `apps/web/src/components/portal/app-switcher.test.tsx`
- Modify: `apps/web/src/components/portal/app-inventory.tsx`
- Modify: `apps/web/src/components/portal/dashboard-list.tsx`
- Modify: `apps/web/src/components/portal/dashboard-list.test.tsx`
- Modify: `apps/web/src/components/portal/create-dashboard-dialog.tsx`
- Modify: any remaining portal files found by `rg "app|workbook" apps/web/src/app/portal apps/web/src/components/portal apps/web/src/lib/portal`

- [ ] **Step 1: Write the failing tests**

Add tests that prove:
- app-switching UI is gone from the shell
- workbook does not appear in the primary navigation
- dashboard navigation and actions remain reachable in a workspace-first shell

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest apps/web/src/components/portal/app-switcher.test.tsx apps/web/src/components/portal/dashboard-list.test.tsx apps/web/src/app/portal/page.test.tsx`
Expected: FAIL because app/workbook-era UI is still present.

- [ ] **Step 3: Write minimal implementation**

Refactor the portal shell and related components to:
- remove app inventory/switch behavior
- remove workbook as primary navigation
- update copy and props toward workspace semantics

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest apps/web/src/components/portal/app-switcher.test.tsx apps/web/src/components/portal/dashboard-list.test.tsx apps/web/src/app/portal/page.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/portal/portal-shell.tsx apps/web/src/components/portal/app-switcher.tsx apps/web/src/components/portal/app-switcher.test.tsx apps/web/src/components/portal/app-inventory.tsx apps/web/src/components/portal/dashboard-list.tsx apps/web/src/components/portal/dashboard-list.test.tsx apps/web/src/components/portal/create-dashboard-dialog.tsx
git commit -m "refactor: remove app and workbook from portal shell"
```

## Chunk 4: Workspace naming and verification

### Task 7: Introduce workspace-first boundary types and adapters

**Files:**
- Modify: `packages/contracts/src/session.ts`
- Modify: `packages/contracts/src/app-context.ts`
- Modify: any changed route/helper files that still expose app terminology at the boundary
- Modify: related tests in `packages/contracts/src/*.test.ts` and touched web/backend tests

- [ ] **Step 1: Write the failing tests**

Add tests that prove:
- session and context contracts can describe a workspace-first authenticated user
- changed boundaries no longer require app-selection semantics

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest packages/contracts/src/session.ts packages/contracts/src/dashboard-editor.test.ts`
Expected: FAIL because the contracts still encode old naming assumptions.

- [ ] **Step 3: Write minimal implementation**

Update shared contracts and boundary types to prefer `workspace` terminology while preserving internal adapters to `tenantId` where needed.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest packages/contracts/src/dashboard-editor.test.ts packages/contracts/src/charts.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src/session.ts packages/contracts/src/app-context.ts packages/contracts/src/dashboard-editor.test.ts packages/contracts/src/charts.test.ts
git commit -m "refactor: add workspace-first portal contracts"
```

### Task 8: Run verification for the new open-source auth flow

**Files:**
- No code changes required unless failures are found

- [ ] **Step 1: Run targeted auth and portal suites**

Run:
- `pnpm vitest packages/auth/src/better-auth.test.ts`
- `pnpm vitest packages/db/src/user-workspace-bootstrap.test.ts`
- `pnpm vitest apps/backend/src/modules/auth/app.test.ts apps/backend/src/modules/auth/workspace-context.test.ts`
- `pnpm vitest apps/web/src/app/portal/login/page.test.tsx apps/web/src/app/portal/register/page.test.tsx apps/web/src/app/portal/page.test.tsx`

Expected: PASS

- [ ] **Step 2: Run dashboard and dataset route slices**

Run:
- `pnpm vitest apps/web/src/app/api/canvas/session/route.test.ts`
- `pnpm vitest apps/web/src/app/api/canvas/dashboards/route.test.ts`
- `pnpm vitest apps/web/src/app/api/canvas/datasets/route.test.ts`

Expected: PASS

- [ ] **Step 3: Run a broader touched-scope regression command**

Run:
- `pnpm vitest apps/web/src/components/portal`
- `pnpm vitest packages/contracts/src`

Expected: PASS or a narrow set of directly related failures to fix before completion.

- [ ] **Step 4: Summarize verification**

Record the exact commands run, note any residual risk, and call out any intentionally deferred cleanup around internal `tenantId` naming or legacy workbook code paths.
