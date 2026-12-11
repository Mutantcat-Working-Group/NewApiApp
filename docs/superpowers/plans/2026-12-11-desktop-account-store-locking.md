# Desktop Account-Store Locking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serialize every desktop account-store mutation and refresh coordination across WebView windows while keeping synchronous reads migrated in memory and never writing migrations without the shared lock.

**Architecture:** All runtime account-store mutations use the mandatory `newapi-account-store` Web Lock. Synchronous reads return the migrated in-memory store and schedule best-effort migration persistence through the same lock; the locked callback re-reads the raw account and legacy-session values and writes only when they still match the snapshot that produced the migration. If Web Locks is unavailable or rejected, migration remains memory-only. Mobile mirrors the snapshot-rechecked migration behavior through its serialized account-write queue. Refresh persistence compares authentication state separately from profile data, and desktop logout removes only the captured session.

**Tech Stack:** TypeScript, React, Vitest, Jest, Web Locks API, Tauri WebViews, React Native AsyncStorage

---

### Task 1: Account-store transaction and fail-closed coordination

**Files:**
- Modify: `desktop/src/api.ts`
- Modify: `desktop/src/__tests__/session.test.ts`

- [x] **Step 1: Update existing tests to await mutations and stub Web Locks by default.**
- [x] **Step 2: Replace the fallback test with unavailable/rejected-before-entry tests that assert `SessionNetworkError` and zero fetches.**
- [x] **Step 3: Add tests proving shared-lock serialization, snapshot-checked migration persistence, and refresh/re-login/removal race safety.**
- [x] **Step 4: Run the focused suite and confirm the new tests fail for the missing behavior.**
- [x] **Step 5: Implement `withAccountStoreLock`, wrap all mutation bodies, schedule migration writes through the lock with raw-snapshot rechecks, remove the refresh fallback, and await all mutation callers.**
- [x] **Step 6: Run the focused suite until green.**

### Task 2: UI callers and full verification

**Files:**
- Modify: `desktop/src/App.tsx`
- Modify: `desktop/src/components/FloatingBalance.tsx`

- [x] **Step 1: Await store mutations in UI handlers and make those handlers async where required.**
- [x] **Step 2: Run desktop tests, TypeScript check, and production build.**
- [x] **Step 3: Run mobile tests and TypeScript check.**
- [x] **Step 4: Run `git diff --check`, review the final diff, and commit with the requested message.**

### Task 3: Close remaining migration, refresh, and logout races

**Files:**
- Modify: `desktop/src/api.ts`
- Modify: `desktop/src/__tests__/session.test.ts`
- Modify: `mobile/src/api.ts`
- Modify: `mobile/src/__tests__/session.test.ts`
- Modify: `docs/superpowers/plans/2026-12-11-desktop-account-store-locking.md`

- [x] **Step 1: Add failing regressions proving desktop reads do not write migrations inline, stale scheduled migrations do not overwrite newer state, and mobile migration writes wait behind the serialized queue and recheck their snapshot.**
- [x] **Step 2: Keep desktop reads synchronous and memory-migrated while scheduling persistence under `newapi-account-store`; skip persistence when Web Locks cannot be entered. Apply the same raw-snapshot guard inside mobile's serialized write queue.**
- [x] **Step 3: Add failing profile-only refresh regressions on desktop and mobile, then compare CAS authentication state by normalized site, access token, refresh token, and session id. Merge the latest user profile into refreshed credentials when authentication is unchanged; return the newer session unchanged when authentication changed.**
- [x] **Step 4: Add deferred-logout regressions for explicit and implicit desktop account ids, then pass the captured session as `expected` to `removeAccount` and use `accountIdOf(session)` for implicit clients.**
- [x] **Step 5: Run desktop and mobile tests, both TypeScript checks, the desktop production build, and `git diff --check`.**
