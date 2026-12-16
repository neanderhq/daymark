# Development and verification

Daymark targets Neander and its native managed services. Keep the Compose v2
contract, declared function, migrations and code together when features change.
Never add provider-selection fallbacks or per-project cloud setup scripts.

Use Node and pnpm from `mise.toml`, then `pnpm install --frozen-lockfile`.
`pnpm verify` runs source checks, unit tests, repository policy and the production
build. `pnpm test:production` exercises the built image with an explicitly
isolated PostgreSQL database and the official Firebase Auth emulator.
Install libjpeg-turbo's `djpeg` command for local profile-photo uploads and
their regression tests. The production image installs it with the app.
The suite supplies fictional credentials and cleans up its own app/emulator.
See `docs/testing.md` and `docs/native-service-test-mapping.md` for coverage.

`.env.example` contains only loopback test-fixture names. Production and preview
bindings are supplied by Neander; do not copy operator credentials into it.
Generate application-schema changes using Drizzle. Preserve existing migration
history and application data when changing authentication. The user/session
metadata tables do not authorize a password sign-in without native verification.

Use feature branches and PRs. Preserve app/runtime/security checks, read-only
public CI credentials and immutable tool/image pins. Keep raw captures, database
URLs and runtime credentials out of Git.

## User interface

Daymark uses the **shadcn fallback** path of the Clone Lab user interface
framework skill. It is built on Neander's shadcn foundation (`shadcn@1.0.0`) and
has no recorded framework. The product owner chose stock shadcn over the
Scheduling framework for this template.

- Main job: hosts publish availability and invitees book, reschedule or cancel
  meetings.
- Theme: the Neander template family spec — the stock shadcn `neutral` theme
  (new-york-v4, upstream `4aaea19d`), Inter at 14px/20px and a `0.625rem` radius. The tokens live at the top of
  the app-owned `app/style.css`. The foundation's `app/globals.css` and
  `components/ui/*` stay unchanged.
- Daymark's own color names (`--green`, `--green-dark`, `--green-soft`, `--ink`,
  `--paper`, `--line`, `--danger`) point at stock tokens, so existing classes keep
  working. Daymark's sage (`--logo`, `#48685b`) appears only in the logo mark. Do not
  add other brand colors or raw color values in app code.
- Status shows as text in a stock `Badge`. `destructive` is the only color.
- Page titles are 24px/32px, section titles 16px/24px, body 14px/20px, nothing is
  smaller than 12px, and text is sentence case.
- Buttons and inputs are 36px (32px small), cards have a 14px radius and 24px
  padding, dialogs a 16px radius. The header is 56px with a 28px logo mark and a
  15px name. Pages use 24px side padding (16px on phones).
- On phones (under 768px), buttons, inputs and tabs are at least 44px tall.
  Calendar days, month arrows and checkboxes get an invisible 44px touch area.
- Exception: the landing page hero title is 36px (30px on phones).
