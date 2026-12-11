# Desktop Account-Store Locking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serialize every desktop account-store mutation and refresh coordination across WebView windows with fail-closed Web Locks behavior.

**Architecture:** Add a mandatory shared Web Lock around the synchronous account-store mutation bodies, preserve synchronous reads and legacy migration, and remove the module-local refresh fallback when the per-account Web Lock cannot be entered.

**Tech Stack:** TypeScript, React, Vitest, Web Locks API, Tauri WebViews

---

### Task 1: Account-store transaction and fail-closed coordination

**Files:**
- Modify: `desktop/src/api.ts`
- Modify: `desktop/src/__tests__/session.test.ts`

- [x] **Step 1: Update existing tests to await mutations and stub Web Locks by default.**
- [x] **Step 2: Replace the fallback test with unavailable/rejected-before-entry tests that assert `SessionNetworkError` and zero fetches.**
- [x] **Step 3: Add tests proving shared-lock serialization and refresh/re-login/removal race safety.**
- [x] **Step 4: Run the focused suite and confirm the new tests fail for the missing behavior.**
- [x] **Step 5: Implement `withAccountStoreLock`, wrap all four mutation bodies, remove refresh fallback, and await all mutation callers.**
- [x] **Step 6: Run the focused suite until green.**

### Task 2: UI callers and full verification

**Files:**
- Modify: `desktop/src/App.tsx`
- Modify: `desktop/src/components/FloatingBalance.tsx`

- [x] **Step 1: Await store mutations in UI handlers and make those handlers async where required.**
- [x] **Step 2: Run desktop tests, TypeScript check, and production build.**
- [x] **Step 3: Run mobile tests and TypeScript check.**
- [x] **Step 4: Run `git diff --check`, review the final diff, and commit with the requested message.**
