# CI, Version, and Release Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add automated dual-platform checks, align version numbers, and update user documentation without changing the current Android signing key.

**Architecture:** Add a pull-request workflow that runs the same commands used locally, add Vitest to the desktop package, and update version metadata and README feature lists in one release-preparation commit.

**Tech Stack:** GitHub Actions, npm, Vitest, Jest, TypeScript, Cargo, Tauri.

---

## File Structure

- Modify: `desktop/package.json` — add Vitest and test scripts.
- Create: `desktop/vitest.config.ts` — Node test environment.
- Create: `.github/workflows/ci.yml` — PR and main checks.
- Modify: `desktop/package.json` — version.
- Modify: `desktop/package-lock.json` — version and dependency lock.
- Modify: `desktop/src-tauri/tauri.conf.json` — version.
- Modify: `desktop/src-tauri/Cargo.toml` — version.
- Modify: `desktop/src-tauri/Cargo.lock` — package version.
- Modify: `mobile/package.json` — version.
- Modify: `mobile/package-lock.json` — version.
- Modify: `README.md` — mobile feature list and known limitations.
- Modify: `README_EN.md` — matching English updates.

### Task 1: Add desktop Vitest harness

**Files:**
- Modify: `desktop/package.json`
- Create: `desktop/vitest.config.ts`

- [ ] **Step 1: Install Vitest**

```bash
cd desktop && npm install -D vitest
```

- [ ] **Step 2: Add scripts**

```json
{
  "scripts": {
    "dev": "vite",
    "build": "tsc && vite build",
    "preview": "vite preview",
    "tauri": "node scripts/tauri.mjs",
    "test": "vitest run",
    "test:watch": "vitest"
  }
}
```

- [ ] **Step 3: Add config**

```ts
// desktop/vitest.config.ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    restoreMocks: true,
  },
});
```

- [ ] **Step 4: Verify**

```bash
cd desktop && npm test
```

Expected: PASS, including the session tests from the security plan.

- [ ] **Step 5: Commit**

```bash
git add desktop/package.json desktop/package-lock.json desktop/vitest.config.ts
git commit -m "test: add desktop Vitest harness"
```

### Task 2: Add CI workflow

**Files:**
- Create: `.github/workflows/ci.yml`

- [ ] **Step 1: Create workflow**

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  desktop:
    runs-on: macos-15
    defaults:
      run:
        working-directory: desktop
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
          cache-dependency-path: desktop/package-lock.json
      - run: npm ci
      - run: npm run build
      - run: npm test
      - uses: dtolnay/rust-toolchain@stable
      - run: cargo test --locked
        working-directory: desktop/src-tauri
      - run: cargo check --locked
        working-directory: desktop/src-tauri

  mobile:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: mobile
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
          cache-dependency-path: mobile/package-lock.json
      - run: npm ci
      - run: npm test -- --runInBand
      - run: npm run lint
      - run: npx tsc --noEmit
```

- [ ] **Step 2: Validate YAML locally**

```bash
python3 - <<'PY'
import yaml
with open('.github/workflows/ci.yml') as handle:
    yaml.safe_load(handle)
PY
```

Expected: no output, exit code 0.

- [ ] **Step 3: Commit**

```bash
git add .github/workflows/ci.yml
git commit -m "ci: test desktop and mobile changes"
```

### Task 3: Bump version to 1.0.20261211

**Files:**
- Modify: `desktop/package.json`
- Modify: `desktop/package-lock.json`
- Modify: `desktop/src-tauri/tauri.conf.json`
- Modify: `desktop/src-tauri/Cargo.toml`
- Modify: `desktop/src-tauri/Cargo.lock`
- Modify: `mobile/package.json`
- Modify: `mobile/package-lock.json`

- [ ] **Step 1: Update package manifests**

Set `"version": "1.0.20261211"` in both `package.json` files. Run:

```bash
cd desktop && npm install --package-lock-only
cd ../mobile && npm install --package-lock-only
```

- [ ] **Step 2: Update Tauri and Cargo versions**

Set `"version": "1.0.20261211"` in `tauri.conf.json` and `version = "1.0.20261211"` in `Cargo.toml`. Run:

```bash
cd desktop/src-tauri && cargo check --locked
```

If Cargo.lock still has the old local package version, run `cargo update -p newapi_desktop`.

- [ ] **Step 3: Verify consistency**

```bash
node -p "require('./desktop/package.json').version"
node -p "require('./mobile/package.json').version"
node -p "require('./desktop/src-tauri/tauri.conf.json').version"
```

Expected: all print `1.0.20261211`.

- [ ] **Step 4: Commit**

```bash
git add desktop/package.json desktop/package-lock.json desktop/src-tauri/tauri.conf.json desktop/src-tauri/Cargo.toml desktop/src-tauri/Cargo.lock mobile/package.json mobile/package-lock.json
git commit -m "chore: bump version to 1.0.20261211"
```

### Task 4: Update documentation

**Files:**
- Modify: `README.md`
- Modify: `README_EN.md`

- [ ] **Step 1: Update Chinese README**

Add under mobile features:

```md
- 登录地址历史：自动记住最近成功登录的 10 个中转站地址，可单条删除或清空。
- 使用日志：分页查看最近记录，支持按模型名和令牌名搜索。
- 密钥管理：复制完整密钥、创建常用密钥、启停和删除。
- 渠道管理：管理员可查看、创建、编辑、启停、测试和删除渠道。
- 所有新页面按需加载，不预取后台页面，继续遵守站点请求频率限制。
```

Update technical stack:

```md
- 安全存储：移动端 Keychain/Keystore，桌面端系统钥匙串。
```

- [ ] **Step 2: Update English README with matching text**

```md
- Login address history: remembers the ten most recent successful relay addresses with per-item delete and clear-all.
- Usage logs: paginated history with model and token-name search.
- Key management: copy full keys, create common keys, enable/disable, and delete.
- Channel management: administrators can list, create, edit, enable/disable, test, and delete channels.
- New screens load lazily and continue to respect relay rate limits.
```

- [ ] **Step 3: Verify docs and commit**

```bash
git diff --check
git add README.md README_EN.md
git commit -m "docs: describe mobile management and secure storage"
```

### Task 5: Final release-readiness verification

- [ ] **Step 1: Run all checks**

```bash
cd desktop && npm run build && npm test
cd ../desktop/src-tauri && cargo test --locked && cargo check --locked
cd ../../mobile && npm test -- --runInBand && npm run lint && npx tsc --noEmit
```

Expected: all PASS.

- [ ] **Step 2: Confirm clean diff**

```bash
git status --short --branch
git log -5 --oneline
```

Expected: clean working tree and the planned commits present.
