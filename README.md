# Fieldnote QA

Fieldnote is an early-stage website QA agent. A run explores up to 8 pages on a public website with Playwright, captures screenshots, checks page titles and browser errors, and checks up to 40 link destinations. Findings include severity, confidence, a plain-language impact, suggested next steps, and evidence.

## Requirements

- Node.js 22.12+ or 24.22.1
- npm
- Playwright Chromium browser

## Start locally

~~~powershell
npm install
npx playwright install chromium
npm run dev
~~~

Open the Vite URL printed in the terminal (normally http://localhost:5173). The API runs on port 4174. The app keeps at most 3 reports; starting another run removes the oldest finished report. Finished reports can also be deleted. Without Supabase environment variables, runs persist in data/runs.json and screenshots in artifacts/.

Finished reports can be downloaded as a Word .docx document, including the summary, findings, technical evidence, and available screenshots. A finished scan that detected content items can be marked “Save as baseline”. Later scans of the same page compare detected item text with that saved report and flag missing items. A baseline is protected from automatic removal so future scans can use it; delete or replace it manually when it is no longer needed.

For a production-style local preview:

~~~powershell
npm run build
npm start
~~~

Then open http://localhost:4174.

## Hosted demo: Render and Supabase

1. In the Supabase SQL Editor, run supabase/migrations/202612050001_fieldnote.sql. It creates the reports table, a private screenshot bucket, and the shared rate-limit function. Row Level Security is enabled; the server uses the service-role key.
2. In Render, create a Web Service from this GitHub repository.
3. Set the build command to npm ci && PLAYWRIGHT_BROWSERS_PATH=0 npx playwright install --with-deps --only-shell chromium && npm run build and the start command to npm start.
4. Set these environment variables in Render. Use the Supabase service_role key only on the server; never put it in frontend code or commit it.

| Variable | Value |
| --- | --- |
| NODE_ENV | production |
| SUPABASE_URL | Your Supabase project URL |
| SUPABASE_SERVICE_ROLE_KEY | The server-only service-role key |
| APP_USERNAME | A username for the shared demo login |
| APP_PASSWORD | A long, unique password for the shared demo login |
| PLAYWRIGHT_BROWSERS_PATH | 0 |

The hosted app refuses to start in production if Supabase or the access password is missing. Reports and screenshots are stored in Supabase. The per-IP limit allows 3 starts every 5 minutes and is shared across server restarts. The login is shared by everyone who can access the demo; reports are not separated by user.

## What this first version checks

- Initial page response and HTTP status
- Missing document title or main heading
- Images that fail to load or have no alt attribute, plus form fields and controls without accessible names
- Duplicate element IDs
- Waits briefly for network activity to settle, scrolls each page up to 24 steps, and records how many unique content items appear as the page loads
- Clicks up to 5 visible, non-form buttons clearly labeled “Load more”, “Show more”, “View more”, or similar; it never submits a form or clicks arbitrary controls
- Reports whether it reached a stable bottom, how many scroll steps and expansion clicks it used, and which content pattern it detected
- Compares the full starting-page inventory gathered across scrolling with an optional saved baseline
- Compares detected starting-page content with an optional user-approved baseline report
- Checks whether the page overflows a 390-pixel-wide mobile viewport
- Browser console errors, uncaught page errors, and failed network requests
- Up to 8 same-site pages discovered through working links
- Up to 40 unique link destinations and their HTTP status
- HTTP 429 responses as a scan limit, not a broken-page bug
- Page screenshots and browser error evidence

Runs are sequential, limited to 120 seconds, and pause at least 500 ms between checks to the same website. When a website returns HTTP 429, the scanner stops checking that site. The API allows 3 starts per IP every 5 minutes and at most 3 queued or running jobs. Local mode keeps the start limit in memory; hosted mode stores it in Supabase. URL checks reject private and local network destinations, and browser service workers are disabled.

## Current boundaries

- The crawl is limited to 8 pages and 40 links; larger sites may have pages outside the scan.
- Lazy-content checks are bounded to 24 scroll steps and 5 obvious content-expansion button clicks per page. A page that keeps extending, requires a different control, or delays content longer than the wait window may remain incomplete; the report calls out when it cannot confirm a stable bottom.
- Content detection uses semantic articles/list items and repeated sibling cards. Custom layouts may not be recognized, and text changes can make a baseline item appear missing. Treat baseline findings as a prompt to review the page, not proof that content was intentionally removed.
- A baseline is scoped to the same origin and path; query strings and URL fragments are ignored. It compares detected text on the starting page, not every page or feature.
- Fieldnote does not click arbitrary buttons or submit forms. App-specific workflows and form submissions need explicit test steps; this avoids sending messages, placing orders, or changing site data during a scan.
- The image and form-label checks are a small set of automated accessibility checks, not a full WCAG audit. An empty alt attribute can be valid for a decorative image.
- No LLM is connected. The first pass focuses on repeatable browser checks; AI-assisted exploration can be added later.
- Hosted reports, screenshots, and start quotas persist in Supabase. The in-memory scan queue supports one server instance only; keep Render at one instance.
- The demo uses one shared password, not individual accounts. Anyone with that password can see and delete the same reports.
- Chromium runs in the web-service container. Keep the hosted demo password-protected and limited to trusted testers; before opening it to the general public, move browser runs to a separately network-isolated worker.
- The run limit is per IP, not per user. A restart does not reset the hosted quota, but accounts and per-user quotas are not implemented.
- The scanner does not call an LLM provider, so there is no model API quota or token spend in this version.
- GitHub Actions builds the app and launches Chromium in a browser smoke check.
