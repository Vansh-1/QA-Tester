# Fieldnote QA

An early-stage website QA agent. A run explores up to 8 pages on a public website in Playwright, captures screenshots, checks page titles and browser errors, and checks up to 40 link destinations. Findings are saved with severity, confidence, plain-language impact, suggested next steps, and evidence in a local report dashboard.

## Requirements

- Node.js 20.19+ or 22.12+
- npm
- Playwright Chromium browser

## Start locally

```powershell
npm install
npx playwright install chromium
npm run dev
```

Open the Vite URL printed in the terminal (normally `http://localhost:5173`). The API runs on port 4174. The app keeps at most 3 reports. Starting another run removes the oldest finished report and its screenshots; finished reports can also be deleted from the dashboard. Runs persist in `data/runs.json`; screenshots are saved under `artifacts/`.

Finished reports can be downloaded as a Word `.docx` document. The document includes the plain-language summary, findings, technical evidence, and available screenshots, so it can be sent to someone who does not have access to this local app.

For a production-style local preview:

```powershell
npm run build
npm start
```

Then open `http://localhost:4174`.

## What this first version checks

- Initial page response and HTTP status
- Missing document title
- Browser console and uncaught page errors
- Failed network requests
- Up to 8 same-site pages, discovered by following working links
- Up to 40 unique link destinations, including HTTP status
- HTTP 429 responses are reported as a scan limit, not a broken-page bug
- Page screenshots and browser error evidence

Runs are sequential, limited to 120 seconds, and pause at least 500 ms between link checks to the same website. If a website returns HTTP 429, the scanner records that the site asked it to slow down and stops checking that site. The run-creation API allows at most 3 starts per client IP every 5 minutes, plus a global cap of 3 queued/running jobs. These API limits are in-memory and reset when the server restarts; they suit a local MVP, not production multi-user enforcement. URL validation rejects private and local network targets. Do not expose the service publicly until browser network isolation, authentication, and distributed per-user quotas are added.

## Current boundaries

- A bounded crawl of up to 8 pages and 40 links; large websites may have pages outside the scan.
- It does not yet exercise forms and buttons.
- No LLM is connected yet. The first pass focuses on repeatable browser checks; AI-assisted exploration and report summaries can be added after the reporting flow is working.
- Run history and artifacts are local files for now.
- Start-run throttling is per IP and in-memory; production needs authenticated user quotas and a shared rate-limit store.
- No LLM provider API is called yet, so there is no model API quota or token-spend control in this version.
