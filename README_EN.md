<div align=center>
<img src="icon.png" style="width:100px;" width="100"/>
<h2>NewApiApp</h2>
</div>

### 1. Overview
- A desktop and mobile client for the [QuantumNous/new-api](https://github.com/QuantumNous/new-api) relay panel, connected through the panel REST API.
- Configure the relay root URL, username and password to sign in; the app adapts to the site's login password encryption (RSA-OAEP for short passwords, RSA-wrapped AES-256-GCM for longer ones).
- The new new-api login verification flow is supported: 2FA codes can be entered in-app, while other methods (passkeys and similar) still need one verification pass on the website first.
- Sessions are persisted locally and access tokens are refreshed automatically when expired; an expired session returns to the login screen.
- Multiple accounts can be saved locally and switched at any time: the login page, desktop dashboard and floating balance window all offer one-click account switching, while mobile switches accounts from a bottom sheet on the dashboard.
- Desktop: a dashboard for balance, usage, top-up, check-in, subscriptions and tokens, with one-click API key copying and an always-on-top floating balance window. Data is refreshed automatically after the host wakes from sleep, screen-off or lock.
- Mobile: a dashboard-style interface for checking balance, request statistics and token status at any time.
- Both clients pace themselves against new-api's built-in request frequency limits (360 requests / 180 s globally, 20 / 20 min for login and token routes, counted per IP): requests queue locally instead of being rejected, and if the site still answers 429 the previous data stays on screen while an explicit banner says the data is cached and when the next retry happens.

### 2. Features

#### Desktop dashboard

- Balance, usage, top-up, check-in, subscriptions and tokens at a glance.
- One-click API key copying, with paged token aggregation, enable/disable and delete.
- An always-on-top floating balance window that refreshes automatically after sleep, lock or screen-off.
- Switch accounts, add a new account or remove a saved account any time from the dashboard header.

#### Mobile

- Dashboard-style interface for checking balance, request statistics and token status at any time.
- Check-in, top-up history and subscription details are always available.
- A bottom sheet on the dashboard switches accounts, adds a new account or removes a saved account.
- Login address history: the last 10 relay addresses that signed in successfully are remembered automatically, and each entry can be removed individually or cleared entirely.
- Usage logs: recent records are paged, with search by model name and token name.
- Key management: copy the full key, create frequently used keys, enable/disable and delete.
- Channel management: administrators can list, create, edit, enable/disable, test and delete channels.
- Every new screen loads on demand with no background prefetching, and the site's request frequency limits are still respected.
- Tokens and refresh tokens live in the system secure store (Keychain/Keystore on mobile, the system keychain on desktop).

#### Sign-in and session

- Sign in with the relay root URL, username and password.
- When the site enables 2FA login verification, enter the code in-app to finish signing in; no browser round trip is needed.
- Adapts to the site's password encryption automatically; access tokens refresh on expiry.
- An expired session returns to the login screen with no manual cleanup.
- Saved accounts live on this device only; the login page offers one-click switching, and signing in to a new account never overwrites existing ones.

### 3. Installation & Downloads

Download the installer for your platform from [Releases](https://github.com/Mutantcat-Working-Group/NewApiApp/releases):

| Platform | Architecture | Format |
| --- | --- | --- |
| Windows | x86_64 | NSIS installer (`.exe`) |
| macOS | Apple Silicon | ad-hoc signed DMG |
| macOS | Intel | ad-hoc signed DMG |
| Linux | x86_64 / arm64 | AppImage |
| Android | all architectures | directly installable release APK (debug certificate) |

A `checksums.txt` ships alongside them for verification. Versions use plain date increments (for example `1.0.20261011`); pushing a tag that matches the desktop version (the `v` prefix is optional) makes GitHub Actions build and publish the release. The tag has to match the `version` in `desktop/src-tauri/tauri.conf.json`; the workflow checks that first and fails fast on a mismatch.

### 4. Quick Start

1. Install the app, enter the relay root URL, username and password, and sign in.
2. The dashboard shows balance, daily quota, RPM/TPM and token status.
3. Copy an API key with one click; top-up, check-in and subscription actions are all in-app.
4. The desktop edition enables the floating balance window to keep the remaining quota in view.
5. Switch between saved accounts any time from the login page, dashboard or floating window; account data stays on this device only.

### 5. API Surface

The app talks to the new-api panel REST API (panel endpoints under `/api`, relay endpoints under `/v1`):

- `GET /api/status`: site status, version and quota display configuration
- `GET /api/user/login/encryption-key`: login password encryption public key and key ID
- `POST /api/user/login`: password login
- `POST /api/user/login/verify`: submit the login verification code (2FA)
- `POST /api/user/auth/refresh`: refresh the access token
- `POST /api/user/auth/logout`: revoke the current login session
- `GET /api/user/self`: current user, quota and usage
- `GET /api/token/`: paged API token list
- `POST /api/token/`: create a token
- `PUT /api/token/?status_only=1`: enable or disable a token
- `POST /api/token/{id}/key`: fetch the full token key
- `DELETE /api/token/{id}`: delete a token
- `GET /api/channel/`: paged channel list
- `POST /api/channel/`: create a channel
- `PUT /api/channel/`: update a channel
- `POST /api/channel/{id}/status`: enable or disable a channel
- `GET /api/channel/test/{id}`: test channel connectivity
- `DELETE /api/channel/{id}`: delete a channel
- `GET /api/log/self/stat`: daily quota, RPM and TPM statistics
- `GET /api/log/self`: recent usage logs
- `GET /api/data/self`: daily usage trend
- `GET /api/notice`: site notice
- `GET /api/user/self/groups`: group information
- `GET /api/user/models`: available models
- `GET /api/user/topup/info`: top-up information
- `POST /api/user/topup`: redeem a top-up key
- `GET /api/user/topup/self`: top-up history
- `GET /api/user/checkin`: check-in status
- `POST /api/user/checkin`: perform a check-in
- `GET /api/user/aff`: invitation code
- `GET /api/subscription/plans`: subscription plans
- `GET /api/subscription/self`: current subscription

### 6. Tech Stack & Project Structure

- Mobile: React Native + TypeScript; AsyncStorage is used only for cache and login-address history
- Secure storage: Keychain/Keystore on mobile, the system keychain on desktop
- Desktop: Tauri 2 + React + TypeScript + antd
- API: new-api panel REST API

```text
NewApiApp/
├── desktop/   Tauri + React + antd desktop client
└── mobile/    React Native mobile client
```

Application IDs:

- Android / iOS package: `org.mutantcat.newapiapp`
- Desktop Tauri identifier: `org.mutantcat.newapi.desktop`
- Application name: `NewApiApp`

### 7. Known Limitations

- Accounts using other login verification methods (passkeys and similar) must complete one verification pass on the website first; 2FA codes can be entered in-app.
- Sites with Cloudflare Turnstile login checks cannot be used, since a third-party client cannot obtain a Turnstile token.
- Only username/password login is supported; OAuth, GitHub, OIDC and other third-party sign-in methods are out of scope.
- Channel management is visible to administrators only; regular users never see the channels tab.
- The Android release APK is still signed with the existing debug certificate.
- Native iOS builds require `pod install` first (new clipboard module).

### 8. Build from Source

Mobile:

```sh
cd mobile
npm install
npm start
```

Desktop:

```sh
cd desktop
npm install
npm run tauri dev
```

> macOS packaging note: DMG bundling calls `SetFile`, which resolves through the active Xcode developer directory. If Xcode is selected but its license has never been accepted, bundling fails at the last step; the build script then points `DEVELOPER_DIR` at Command Line Tools and finishes the job. Run `sudo xcodebuild -license accept` to switch back for good.

### 9. Roadmap

- [x] Project scaffolding for both clients
- [x] Unified application name and package IDs
- [x] Mobile new-api client
- [x] Mobile dashboard UI
- [x] Desktop login and dashboard UI
- [x] Desktop floating balance window
- [x] Login password encryption (RSA-OAEP / AES-256-GCM hybrid)
- [x] In-app login verification for new-api 2FA flows
- [x] Automatic access token refresh with session-expiry fallback to login
- [x] Paged token aggregation, enable/disable, delete and one-click key copying
- [x] Top-up history, check-in, subscription and daily usage dashboard
- [x] Automatic refresh after host sleep, lock or screen-off recovery
- [x] Multi-account local storage and switching (login page / dashboard / floating window)
- [x] Adapted to new-api's built-in request frequency limits: requests queue within the local budget, and a 429 falls back to cached data with an explicit degraded-state banner
- [x] Mobile bottom tabs, key/log/channel management and login address history
- [x] Both clients moved tokens to the system secure store
- [x] Desktop Vitest and GitHub Actions CI

---

中文版本: [README.md](README.md)
