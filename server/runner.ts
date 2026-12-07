import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { saveArtifact } from './store.js';
import { assertPublicHttpUrl } from './safety.js';
import type { Finding, QaRun, Severity } from './types.js';

const artifactDir = path.resolve('artifacts');
const MAX_PAGES = 8;
const MAX_LINKS = 40;
const MAX_SCROLL_STEPS = 24;
const MAX_LOAD_MORE_CLICKS = 5;
const RUN_TIMEOUT_MS = 120_000;
const MIN_ORIGIN_REQUEST_GAP_MS = 500;
const lastRequestAt = new Map<string, number>();

interface PageQualityIssue { title: string; details: string; suggestedAction: string; technicalDetails: string; severity?: Severity; confidence?: Finding['confidence'] }

interface LazyLoadResult { check: NonNullable<QaRun['lazyLoadChecks']>[number]; items: string[] }

async function revealLazyContent(page: Page, pageUrl: string): Promise<LazyLoadResult> {
  const initialUrl = page.url();
  const seenItems = new Map<string, string>();
  let itemSource = 'No repeated content pattern recognized';
  const collectItems = async () => {
    const inventory = await inspectContentItems(page);
    if (inventory.count && inventory.source) itemSource = inventory.source;
    for (const item of inventory.items) {
      const signature = createHash('sha256').update(item.toLowerCase()).digest('hex');
      if (!seenItems.has(signature)) seenItems.set(signature, item);
    }
    return inventory;
  };

  const initial = await collectItems();
  const initialItems = seenItems.size;
  let scrollSteps = 0;
  let loadMoreClicks = 0;
  let stableAtBottom = 0;
  let noGrowthClicks = 0;
  let reachedBottom = false;
  let stopReason: NonNullable<QaRun['lazyLoadChecks']>[number]['stopReason'] = 'scroll limit reached';

  for (let step = 0; step < MAX_SCROLL_STEPS; step++) {
    await page.evaluate(function advanceLazyPageScroll() {
      window.scrollBy(0, Math.max(350, window.innerHeight * 0.75));
    });
    scrollSteps++;
    await page.waitForTimeout(400);
    const beforeCount = seenItems.size;
    await collectItems();
    const metrics = await page.evaluate(function readLazyPageMetrics() {
      const height = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
      return { height, atBottom: window.scrollY + window.innerHeight >= height - 4 };
    });
    reachedBottom = metrics.atBottom;

    if (loadMoreClicks < MAX_LOAD_MORE_CLICKS && noGrowthClicks < 2) {
      const buttonIndex = await page.locator('button').evaluateAll((buttons) => {
        const labelPattern = /^(?:load|show|view|see)\s+(?:more|all)(?:\s+[a-z0-9 -]{1,35})?\s*[→›»]*$/i;
        for (let index = 0; index < buttons.length; index++) {
          const button = buttons[index] as HTMLButtonElement;
          const rect = button.getBoundingClientRect();
          const style = window.getComputedStyle(button);
          const label = (button.getAttribute('aria-label') || button.innerText || '').replace(/\s+/g, ' ').trim();
          if (button.disabled || button.type === 'submit' || button.form || !labelPattern.test(label)) continue;
          if (!rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') continue;
          return index;
        }
        return -1;
      }).catch(() => -1);
      if (buttonIndex >= 0) {
        const clickStartCount = seenItems.size;
        await page.locator('button').nth(buttonIndex).click({ timeout: 1_500 }).catch(() => undefined);
        loadMoreClicks++;
        await page.waitForTimeout(650);
        await page.waitForLoadState('networkidle', { timeout: 1_200 }).catch(() => undefined);
        await collectItems();
        if (seenItems.size === clickStartCount) noGrowthClicks++;
        else noGrowthClicks = 0;

        const now = new URL(page.url());
        const started = new URL(initialUrl);
        if (now.origin !== started.origin || now.pathname !== started.pathname) {
          stopReason = 'page navigation';
          break;
        }
      }
    }

    if (seenItems.size > beforeCount) stableAtBottom = 0;
    else if (reachedBottom) stableAtBottom++;
    else stableAtBottom = 0;

    if (reachedBottom && stableAtBottom >= 3) {
      await page.waitForLoadState('networkidle', { timeout: 1_500 }).catch(() => undefined);
      await page.waitForTimeout(300);
      const beforeFinalWait = seenItems.size;
      await collectItems();
      if (seenItems.size === beforeFinalWait) {
        stopReason = 'stable at bottom';
        break;
      }
      stableAtBottom = 0;
    }
  }

  const resultItems = Array.from(seenItems.values()).slice(0, 200);
  return {
    items: resultItems,
    check: {
      pageUrl,
      initialItems: Math.min(initialItems, 200),
      discoveredItems: resultItems.length,
      newItemsDuringScan: Math.max(0, resultItems.length - Math.min(initialItems, 200)),
      scrollSteps,
      loadMoreClicks,
      reachedBottom,
      stopReason,
      itemSource: initial.count ? initial.source : itemSource,
    },
  };
}

async function inspectPageQuality(page: Page): Promise<PageQualityIssue[]> {
  return page.evaluate(function inspectPageQualityInBrowser() {
    const issues: PageQualityIssue[] = [];
    const imagesWithoutAlt: HTMLImageElement[] = [];
    const brokenImages: HTMLImageElement[] = [];
    for (const image of Array.from(document.images)) {
      const imageRect = image.getBoundingClientRect();
      const imageStyle = window.getComputedStyle(image);
      if (!imageRect.width || !imageRect.height || imageStyle.display === 'none' || imageStyle.visibility === 'hidden') continue;
      if (!image.hasAttribute('alt')) imagesWithoutAlt.push(image);
      if (image.complete && image.naturalWidth === 0 && (image.currentSrc || image.src)) brokenImages.push(image);
    }
    if (imagesWithoutAlt.length) {
      const locations: string[] = [];
      for (const image of imagesWithoutAlt) locations.push(image.getAttribute('src') || '(image without a source)');
      issues.push({
        title: 'An image is missing its text description',
        details: `${imagesWithoutAlt.length} image${imagesWithoutAlt.length === 1 ? '' : 's'} on this page ${imagesWithoutAlt.length === 1 ? 'has' : 'have'} no alt text.`,
        suggestedAction: 'Add concise alt text for meaningful images. Use alt="" for images that are purely decorative.',
        technicalDetails: `Images without an alt attribute: ${locations.slice(0, 3).join(', ')}`,
      });
    }
    if (brokenImages.length) {
      const sources: string[] = [];
      for (const image of brokenImages) sources.push(image.currentSrc || image.src);
      issues.push({
        title: 'An image failed to load',
        details: `${brokenImages.length} visible image${brokenImages.length === 1 ? '' : 's'} on this page did not load.`,
        suggestedAction: 'Check that each image address is correct and that the image file is available to visitors.',
        technicalDetails: `Images that failed: ${sources.slice(0, 3).join(', ')}`,
        severity: 'medium', confidence: 'high',
      });
    }

    const unlabeledFields: Array<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement> = [];
    const candidates = document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea');
    for (const field of Array.from(candidates)) {
      const element = field as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
      const hasLabel = Boolean(element.labels?.length || element.getAttribute('aria-label')?.trim() || element.getAttribute('aria-labelledby')?.trim());
      if (!hasLabel) unlabeledFields.push(element);
    }
    if (unlabeledFields.length) {
      const selectors: string[] = [];
      for (const field of unlabeledFields) {
        const element = field as HTMLInputElement;
        selectors.push(`${element.tagName.toLowerCase()}${element.type ? `[type=${element.type}]` : ''}${element.name ? `[name=${element.name}]` : ''}`);
      }
      issues.push({
        title: 'A form field has no accessible label',
        details: `${unlabeledFields.length} form field${unlabeledFields.length === 1 ? '' : 's'} on this page ${unlabeledFields.length === 1 ? 'has' : 'have'} no label that assistive technology can identify.`,
        suggestedAction: 'Give each field a visible <label>, or connect it to a concise aria-label or aria-labelledby.',
        technicalDetails: `Form fields without an accessible label: ${selectors.slice(0, 3).join(', ')}`,
      });
    }

    const unnamedControls: Element[] = [];
    const controls = document.querySelectorAll('a[href], button, input[type="button"], input[type="submit"], [role="button"]');
    for (const control of Array.from(controls)) {
      const controlRect = control.getBoundingClientRect();
      const controlStyle = window.getComputedStyle(control);
      if (!controlRect.width || !controlRect.height || controlStyle.display === 'none' || controlStyle.visibility === 'hidden') continue;
      const ariaLabel = control.getAttribute('aria-label')?.trim() ?? '';
      const labelledBy = control.getAttribute('aria-labelledby')?.trim() ?? '';
      let referencedLabel = '';
      for (const id of labelledBy.split(/\s+/)) {
        if (!id) continue;
        referencedLabel += document.getElementById(id)?.textContent?.trim() ?? '';
      }
      const inputValue = control instanceof HTMLInputElement ? control.value.trim() : '';
      const title = control.getAttribute('title')?.trim() ?? '';
      const text = control.textContent?.trim() ?? '';
      let imageAlt = '';
      const childImages = control.querySelectorAll('img[alt]');
      for (const image of Array.from(childImages)) imageAlt += image.getAttribute('alt')?.trim() ?? '';
      if (!(ariaLabel || referencedLabel || inputValue || title || text || imageAlt)) unnamedControls.push(control);
    }
    if (unnamedControls.length) {
      const examples: string[] = [];
      for (const control of unnamedControls) examples.push(control.tagName.toLowerCase() + (control instanceof HTMLElement && control.id ? `#${control.id}` : ''));
      issues.push({
        title: 'A link or button has no accessible name',
        details: `${unnamedControls.length} visible link or button${unnamedControls.length === 1 ? '' : 's'} have no text or label to explain their purpose.`,
        suggestedAction: 'Add visible text or an accessible label that describes what each link or button does.',
        technicalDetails: `Unnamed controls: ${examples.slice(0, 3).join(', ')}`,
      });
    }

    let visibleH1Count = 0;
    for (const heading of Array.from(document.querySelectorAll('h1'))) {
      const headingRect = heading.getBoundingClientRect();
      const headingStyle = window.getComputedStyle(heading);
      if (headingRect.width && headingRect.height && headingStyle.display !== 'none' && headingStyle.visibility !== 'hidden') visibleH1Count++;
    }
    if (!visibleH1Count) issues.push({
      title: 'This page has no main heading',
      details: 'The page has no visible level-one heading to describe its main topic.',
      suggestedAction: 'Add one clear main heading near the start of the page.',
      technicalDetails: 'No <h1> element was found.',
    });

    const seenIds = new Set<string>();
    const duplicateIds = new Set<string>();
    for (const element of Array.from(document.querySelectorAll('[id]'))) {
      const id = element.id;
      if (!id) continue;
      if (seenIds.has(id)) duplicateIds.add(id);
      else seenIds.add(id);
    }
    if (duplicateIds.size) issues.push({
      title: 'The page repeats an element ID',
      details: `${duplicateIds.size} ID${duplicateIds.size === 1 ? ' is' : 's are'} used more than once on this page.`,
      suggestedAction: 'Give each element a unique ID so labels, links, and scripts point to the intended element.',
      technicalDetails: `Repeated IDs: ${Array.from(duplicateIds).slice(0, 5).join(', ')}`,
      severity: 'medium', confidence: 'high',
    });
    return issues;
  });
}

async function inspectMobileOverflow(page: Page): Promise<{ viewportWidth: number; pageWidth: number }> {
  const originalViewport = page.viewportSize() ?? { width: 1440, height: 960 };
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await page.waitForTimeout(150);
    return await page.evaluate(function readMobilePageWidth() {
      return { viewportWidth: document.documentElement.clientWidth, pageWidth: document.documentElement.scrollWidth };
    });
  } finally {
    await page.setViewportSize(originalViewport);
  }
}

async function inspectContentItems(page: Page): Promise<{ count: number; source: string; items: string[] }> {
  return page.evaluate(function countSemanticContentItems() {
    const selectors = ['article, [role="article"]', '[role="listitem"]', 'li'];
    let bestCount = 0;
    let bestSource = 'semantic article or list items';
    let bestItems: string[] = [];
    for (const selector of selectors) {
      const candidates = document.querySelectorAll(selector);
      const items: string[] = [];
      for (const candidate of Array.from(candidates)) {
        const element = candidate as HTMLElement;
        if (element.closest('nav, header, footer')) continue;
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        if (!rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') continue;
        const text = element.innerText.replace(/\s+/g, ' ').trim();
        if (text.length < 30) continue;
        items.push(text.slice(0, 4000));
      }
      if (items.length > bestCount) {
        bestCount = items.length;
        bestSource = selector;
        bestItems = items;
      }
    }

    const parents = document.querySelectorAll('main, section, [role="main"], ul, ol, body, div');
    for (const parent of Array.from(parents)) {
      if (parent.closest('nav, header, footer')) continue;
      const groups = new Map<string, string[]>();
      for (const child of Array.from(parent.children)) {
        const element = child as HTMLElement;
        if (element.closest('nav, header, footer')) continue;
        const className = typeof element.className === 'string' ? element.className.trim().split(/\s+/).filter(Boolean).sort().join('.') : '';
        if (!className) continue;
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        if (!rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') continue;
        const text = element.innerText.replace(/\s+/g, ' ').trim();
        if (text.length < 30) continue;
        const key = element.tagName.toLowerCase() + '.' + className;
        const group = groups.get(key) ?? [];
        group.push(text.slice(0, 4000));
        groups.set(key, group);
      }
      for (const [key, items] of groups) {
        if (items.length > bestCount) {
          bestCount = items.length;
          bestSource = 'repeated sibling group ' + key;
          bestItems = items;
        }
      }
    }

    const items = bestItems.slice(0, 200);
    return { count: items.length, source: bestSource, items };
  });
}

function severityForStatus(status: number): Severity {
  if (status === 401 || status === 403 || status === 429) return 'info';
  return status >= 500 ? 'high' : status >= 400 ? 'medium' : 'low';
}

function statusText(status: number): string {
  if (status === 401) return 'This page requires a sign-in.';
  if (status === 403) return 'The website refused access to this page.';
  if (status === 404) return 'This page does not exist at that address.';
  if (status === 429) return 'The website asked the scan to slow down (HTTP 429 Too Many Requests).';
  if (status >= 500) return 'The website server failed while opening this page.';
  return `The website returned an error (HTTP ${status}).`;
}

function normalizedUrl(href: string): string | undefined {
  try {
    const url = new URL(href);
    if (!['http:', 'https:'].includes(url.protocol)) return undefined;
    url.hash = '';
    return url.href;
  } catch { return undefined; }
}

function explainScriptError(message: string): { title: string; details: string; impact: string; next: string } {
  const missingProperty = message.match(/Cannot read propert(?:y|ies) of (?:undefined|null) \(reading ['"]([^'"]+)['"]\)/i);
  if (missingProperty) return {
    title: 'Page code tried to use missing information',
    details: `The page tried to read “${missingProperty[1]}” from information that was missing.`,
    impact: 'The part of the page that needs this information may fail to load or respond.',
    next: 'Ask a developer to check why this information is missing when the page runs.',
  };
  const undefinedName = message.match(/\b([\w$]+) is not defined\b/);
  if (undefinedName) return {
    title: 'Page code used something that was not loaded',
    details: `The page tried to use “${undefinedName[1]}”, but the browser could not find it.`,
    impact: 'The code that depends on it may stop, so a page feature may not work.',
    next: 'Ask a developer to check that this value or script is loaded before it is used.',
  };
  if (/is not a function/i.test(message)) return {
    title: 'Page code tried to run an unavailable action',
    details: 'The page tried to run something as a function, but the browser could not run it.',
    impact: 'A feature connected to that action may not respond.',
    next: 'Ask a developer to check the function call shown in the technical evidence.',
  };
  if (/SyntaxError/i.test(message)) return {
    title: 'The browser could not understand part of the page code',
    details: 'A syntax error prevented the browser from reading a piece of the page’s code.',
    impact: 'The affected script may not run, which can leave a feature unavailable.',
    next: 'Ask a developer to correct the code shown in the technical evidence.',
  };
  return {
    title: 'Page code stopped unexpectedly',
    details: 'The page’s JavaScript crashed while it was open.',
    impact: 'A feature that depends on that code may stop loading or responding to clicks.',
    next: 'Ask a developer to review the technical evidence and fix the JavaScript error.',
  };
}

async function paceOrigin(url: URL): Promise<void> {
  const previous = lastRequestAt.get(url.origin) ?? 0;
  const waitMs = Math.max(0, MIN_ORIGIN_REQUEST_GAP_MS - (Date.now() - previous));
  if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
  lastRequestAt.set(url.origin, Date.now());
}

interface LinkCheckResult { status?: number; retryAfter?: string }

async function checkLink(context: BrowserContext, href: string): Promise<LinkCheckResult> {
  let current = href;
  for (let hop = 0; hop <= 5; hop++) {
    const target = await assertPublicHttpUrl(current);
    await paceOrigin(target);
    const response = await context.request.get(target.href, { timeout: 4_000, maxRedirects: 0, failOnStatusCode: false });
    if (response.status() >= 300 && response.status() < 400) {
      const location = response.headers().location;
      if (!location) return { status: response.status() };
      current = new URL(location, target).href;
      continue;
    }
    return { status: response.status(), retryAfter: response.headers()['retry-after'] };
  }
  return {};
}

export async function inspectWebsite(run: QaRun, update: (run: QaRun) => Promise<void>): Promise<void> {
  let browser: Browser | undefined;
  let activePageUrl = run.targetUrl;
  let activeScreenshot: string | undefined;
  const findings: Finding[] = [];
  const findingKeys = new Set<string>();
  const addFinding = (input: Omit<Finding, 'id'>) => {
    const key = `${input.pageUrl}|${input.title}|${input.technicalDetails ?? input.details}`;
    if (findingKeys.has(key)) return;
    findingKeys.add(key);
    findings.push({ ...input, id: randomUUID(), evidence: input.evidence ?? activeScreenshot });
  };
  const timeout = setTimeout(() => { void browser?.close(); }, RUN_TIMEOUT_MS);

  try {
    await mkdir(path.join(artifactDir, run.id), { recursive: true });
    const startUrl = await assertPublicHttpUrl(run.targetUrl);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ ignoreHTTPSErrors: false, serviceWorkers: 'block', viewport: { width: 1440, height: 960 } });
    await context.route('**/*', async (route) => {
      try { await assertPublicHttpUrl(route.request().url()); await route.continue(); }
      catch { await route.abort('blockedbyclient'); }
    });
    const page: Page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('console', (message) => {
      if (message.type() === 'error') addFinding({
        title: 'The page reported a browser error', severity: 'low', confidence: 'medium', pageUrl: activePageUrl,
        details: 'The website reported an error while the browser was displaying this page.',
        whyItMatters: 'Some parts of the page may not work as intended. The message alone does not confirm what a visitor can see or do.',
        suggestedAction: 'Ask a developer to review the browser message and check whether a visible feature is affected.',
        technicalDetails: message.text(),
      });
    });
    page.on('pageerror', (error) => {
      const explanation = explainScriptError(error.message);
      addFinding({
        title: explanation.title, severity: 'medium', confidence: 'high', pageUrl: activePageUrl,
        details: explanation.details, whyItMatters: explanation.impact, suggestedAction: explanation.next,
        technicalDetails: error.message,
      });
    });
    page.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText ?? '';
      if (!['net::ERR_ABORTED', 'net::ERR_BLOCKED_BY_CLIENT'].some((code) => failure.includes(code))) addFinding({
        title: 'A page file failed to load', severity: 'low', confidence: 'medium', pageUrl: activePageUrl,
        details: `The browser could not load ${new URL(request.url()).pathname || 'a required file'}.`,
        whyItMatters: 'Depending on the file, an image, style, or page feature may be missing. This can also be a temporary network issue.',
        suggestedAction: 'Open the page and check whether anything looks missing; if so, ask a developer to inspect the failed request.',
        technicalDetails: `${request.method()} ${request.url()} — ${failure || 'unknown network error'}`,
      });
    });

    const start = startUrl.href;
    const pagesToVisit = [start];
    const visitedPages = new Set<string>();
    const checkedLinks = new Set<string>();
    const rateLimitedOrigins = new Set<string>();
    let siteAskedToSlowDown = false;
    const siteOrigin = startUrl.origin;
    run.progress = 'Starting a safe crawl of this website'; await update(run);

    while (pagesToVisit.length && run.pagesChecked < MAX_PAGES && !siteAskedToSlowDown) {
      const next = pagesToVisit.shift()!;
      if (visitedPages.has(next)) continue;
      visitedPages.add(next);
      activePageUrl = next;
      activeScreenshot = undefined;
      run.progress = `Opening page ${run.pagesChecked + 1} of up to ${MAX_PAGES}`; await update(run);

      let response;
      try {
        await paceOrigin(new URL(next));
        response = await page.goto(next, { waitUntil: 'domcontentloaded', timeout: 18_000 });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The browser could not open the page.';
        addFinding({
          title: 'Page could not be opened', severity: 'high', confidence: 'high', pageUrl: next,
          details: 'The browser was unable to load this page.',
          whyItMatters: 'Visitors may see a blank page or an error instead of the content they expected.',
          suggestedAction: 'Open this address in a browser. If it also fails for you, check that the page is online and the address is correct.',
          technicalDetails: message,
        });
        run.pagesChecked++; run.linksChecked = checkedLinks.size;
        await update(run);
        continue;
      }

      run.pagesChecked++;
      activePageUrl = page.url() || next;
      if (!response) addFinding({
        title: 'Page did not return a response', severity: 'high', confidence: 'high', pageUrl: activePageUrl,
        details: 'The browser opened the address but did not receive a page response.',
        whyItMatters: 'Visitors may not be able to see the page content.',
        suggestedAction: 'Check that this page is online and that the address is correct.',
      });
      else if (response.status() >= 400 && response.status() !== 429) addFinding({
        title: `Page returned HTTP ${response.status()}`, severity: severityForStatus(response.status()), confidence: 'high', pageUrl: activePageUrl,
        details: statusText(response.status()),
        whyItMatters: 'A visitor who opens this page may not get the content they expected.',
        suggestedAction: 'Check the page address and the website’s access or server settings.',
        technicalDetails: `HTTP ${response.status()} for ${activePageUrl}`,
      });
      if (response?.status() === 429) {
        siteAskedToSlowDown = true;
        addFinding({
          title: 'The website asked the scan to slow down', severity: 'info', confidence: 'high', pageUrl: activePageUrl,
          details: 'The website returned “429 Too Many Requests,” so Fieldnote stopped sending it more page and link checks.',
          whyItMatters: 'This is a limit set by the website, not proof that the page itself is broken. Some pages and links were left unchecked.',
          suggestedAction: 'Wait before running another scan. If this is your site, lower the scan limits or allow a slower test window.',
          technicalDetails: `HTTP 429${response.headers()['retry-after'] ? `; Retry-After: ${response.headers()['retry-after']}` : ''}`,
        });
        run.progress = 'The website asked the scan to slow down'; await update(run);
        break;
      }

      await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => undefined);
      await page.waitForTimeout(300);
      run.progress = `Deep-scrolling page ${run.pagesChecked} and checking content-expansion buttons`; await update(run);
      const lazyLoadResult = await revealLazyContent(page, activePageUrl);
      run.lazyLoadChecks ??= [];
      run.lazyLoadChecks.push(lazyLoadResult.check);

      if (run.pagesChecked === 1) {
        run.contentItemsObserved = lazyLoadResult.items.length;
        run.contentItemsSource = lazyLoadResult.check.itemSource;
        run.contentItemSignatures = lazyLoadResult.items.map((item) => createHash('sha256').update(item.toLowerCase()).digest('hex'));
      }

      if (lazyLoadResult.check.stopReason === 'scroll limit reached') addFinding({
        title: 'The scan reached its lazy-content scroll limit', severity: 'info', confidence: 'medium', pageUrl: activePageUrl,
        details: `Fieldnote scrolled ${lazyLoadResult.check.scrollSteps} times but could not confirm the page reached a stable bottom. It detected ${lazyLoadResult.check.discoveredItems} content items${lazyLoadResult.check.loadMoreClicks ? ` and clicked a content-expansion button ${lazyLoadResult.check.loadMoreClicks} times` : ''}.`,
        whyItMatters: 'More content may still load farther down the page or after a longer wait, so this page inventory may be incomplete.',
        suggestedAction: 'Review the lazy-load evidence below. If content is still missing, increase the scroll budget or add a site-specific test for its load-more control.',
        technicalDetails: `Scroll steps: ${lazyLoadResult.check.scrollSteps}/${MAX_SCROLL_STEPS}; reached bottom: ${lazyLoadResult.check.reachedBottom}; content selector: ${lazyLoadResult.check.itemSource}.`,
      });
      if (lazyLoadResult.check.newItemsDuringScan > 0) addFinding({
        title: 'Additional content appeared during scrolling', severity: 'info', confidence: 'high', pageUrl: activePageUrl,
        details: `Fieldnote detected ${lazyLoadResult.check.initialItems} items at first, then discovered ${lazyLoadResult.check.discoveredItems} items after scrolling and checking content-expansion buttons.`,
        whyItMatters: 'This confirms the page adds content after the initial view. It does not by itself mean content is missing or broken.',
        suggestedAction: 'Compare the final detected count with what you see on the page. Save this run as a baseline if this content is the expected version.',
        technicalDetails: `${lazyLoadResult.check.newItemsDuringScan} additional unique content items; ${lazyLoadResult.check.scrollSteps} scroll steps; ${lazyLoadResult.check.loadMoreClicks} expansion-button clicks; stopped: ${lazyLoadResult.check.stopReason}.`,
      });

      if (!(await page.title()).trim()) addFinding({
        title: 'This page has no browser title', severity: 'low', confidence: 'high', pageUrl: activePageUrl,
        details: 'The page has no title to show in the browser tab.',
        whyItMatters: 'People may have trouble finding this tab, and search engines may have less information to show about the page.',
        suggestedAction: 'Add a short, descriptive title to the page.',
      });

      for (const issue of await inspectPageQuality(page)) addFinding({
        title: issue.title, severity: issue.severity ?? 'low', confidence: issue.confidence ?? 'medium', pageUrl: activePageUrl,
        details: issue.details,
        whyItMatters: 'People using screen readers or other assistive technology may miss the information or purpose of this page element.',
        suggestedAction: issue.suggestedAction,
        technicalDetails: issue.technicalDetails,
      });

      const screenshotName = `page-${String(run.pagesChecked).padStart(2, '0')}.png`;
      activeScreenshot = `/artifacts/${run.id}/${screenshotName}`;
      if (run.pagesChecked === 1) run.screenshot = activeScreenshot;
      const screenshotPath = path.join(artifactDir, run.id, screenshotName);
      const screenshotSaved = await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled', timeout: 10_000 }).then(() => true).catch(() => false);
      if (screenshotSaved) await saveArtifact(run.id, screenshotName);

      if (run.pagesChecked === 1 && run.baselineContentSignatures?.length) {
        const currentCounts = new Map<string, number>();
        for (const signature of run.contentItemSignatures ?? []) currentCounts.set(signature, (currentCounts.get(signature) ?? 0) + 1);
        let missingCount = 0;
        for (const signature of run.baselineContentSignatures) {
          const remaining = currentCounts.get(signature) ?? 0;
          if (!remaining) missingCount++;
          else currentCounts.set(signature, remaining - 1);
        }
        if (missingCount) addFinding({
          title: 'Content from the saved baseline is missing', severity: 'medium', confidence: 'high', pageUrl: activePageUrl,
          details: `Fieldnote could not find ${missingCount} content item${missingCount === 1 ? '' : 's'} that appeared in the saved good report. It detected ${run.contentItemsObserved ?? 0} items on this scan.`,
          whyItMatters: 'A poem or other content item that used to appear on the page may no longer be loading.',
          suggestedAction: 'Check whether the missing content was removed intentionally. If the page has changed by design, save the new correct report as the baseline.',
          technicalDetails: `Saved baseline: ${run.baselineContentSignatures.length} content items; current scan: ${run.contentItemsObserved ?? 0}; missing signatures: ${missingCount}. Baseline report: ${run.baselineRunId ?? 'unknown'}.`,
        });
      }

      const mobileLayout = await inspectMobileOverflow(page);
      if (mobileLayout.pageWidth > mobileLayout.viewportWidth + 8) addFinding({
        title: 'The page may overflow on a mobile screen', severity: 'low', confidence: 'medium', pageUrl: activePageUrl,
        details: `At a 390-pixel mobile width, the page content measures ${mobileLayout.pageWidth} pixels wide and may require sideways scrolling.`,
        whyItMatters: 'Visitors on phones may have to scroll sideways to read or use the page.',
        suggestedAction: 'Open the page at a phone-sized width and check whether any wide table, image, or element is intentionally scrollable.',
        technicalDetails: `Viewport width: ${mobileLayout.viewportWidth}px; document width: ${mobileLayout.pageWidth}px.`,
      });

      const hrefs = await page.locator('a[href]').evaluateAll((anchors) => anchors.map((a) => (a as HTMLAnchorElement).href)).catch(() => [] as string[]);
      const pageLinks = [...new Set(hrefs.map(normalizedUrl).filter((href): href is string => Boolean(href)))];
      for (const href of pageLinks) {
        if (checkedLinks.size >= MAX_LINKS) break;
        if (checkedLinks.has(href)) continue;
        const linkOrigin = new URL(href).origin;
        if (rateLimitedOrigins.has(linkOrigin)) continue;
        checkedLinks.add(href);
        let result: LinkCheckResult = {};
        try { result = await checkLink(context, href); } catch (error) {
          addFinding({
            title: 'A link could not be checked', severity: 'info', confidence: 'low', pageUrl: activePageUrl,
            details: `Fieldnote could not confirm whether ${new URL(href).pathname || href} is working.`,
            whyItMatters: 'The link may work normally; the check could have been blocked or interrupted by a network issue.',
            suggestedAction: 'Open the link yourself if it is important to this page.',
            technicalDetails: error instanceof Error ? error.message : 'Request failed before a status was received.',
          });
        }
        const status = result.status;
        if (status === 429) {
          rateLimitedOrigins.add(linkOrigin);
          addFinding({
            title: 'A website asked the scan to slow down', severity: 'info', confidence: 'high', pageUrl: activePageUrl,
            details: `The link at ${new URL(href).pathname || href} returned “429 Too Many Requests.” Fieldnote stopped checking other links on that website.`,
            whyItMatters: 'This is the destination website limiting automated requests, not proof that the link is broken.',
            suggestedAction: 'Wait before scanning that website again. The site asked for a slower request rate.',
            technicalDetails: `HTTP 429${result.retryAfter ? `; Retry-After: ${result.retryAfter}` : ''}`,
          });
          if (linkOrigin === siteOrigin) { siteAskedToSlowDown = true; break; }
          continue;
        }
        if (status !== undefined && status >= 400) addFinding({
          title: `A link leads to an error page (HTTP ${status})`, severity: severityForStatus(status), confidence: 'high', pageUrl: activePageUrl,
          details: `A link on this page points to ${new URL(href).pathname || href}. ${statusText(status)}`,
          whyItMatters: 'Visitors who click this link may not reach the information they expect.',
          suggestedAction: 'Update the link to the correct address or restore the missing page.',
          technicalDetails: `Link target: ${href} (HTTP ${status})`,
        });
        if (new URL(href).origin === siteOrigin && status !== undefined && status < 400 && !visitedPages.has(href) && !pagesToVisit.includes(href) && visitedPages.size + pagesToVisit.length < MAX_PAGES) {
          pagesToVisit.push(href);
        }
      }
      run.linksChecked = checkedLinks.size;
      run.progress = `Inspected ${run.pagesChecked} pages and checked ${run.linksChecked} links`;
      await update(run);
    }

    run.status = 'completed'; run.progress = 'QA report ready'; run.finishedAt = new Date().toISOString(); run.findings = findings;
    const issueCount = findings.filter((finding) => finding.severity !== 'info').length;
    const linkedSiteRateLimited = findings.some((finding) => finding.title === 'A website asked the scan to slow down');
    run.reportSummary = siteAskedToSlowDown
      ? `I stopped early because the website asked the scan to slow down. I checked ${run.pagesChecked} pages and ${run.linksChecked} link destinations before stopping. Wait before trying again; this scan may not cover the whole website.`
      : issueCount
        ? `I checked ${run.pagesChecked} pages and found ${issueCount} potential ${issueCount === 1 ? 'problem' : 'problems'}. ${run.contentItemsObserved === undefined ? '' : `I detected ${run.contentItemsObserved} article or list items on the starting page. `}This scan is limited to 8 pages and 40 links, so it may not cover the whole website. ${linkedSiteRateLimited ? 'A linked site also asked us to slow down, so some links may be unchecked. ' : ''}Each item explains what happened and what to check next.`
        : `I checked ${run.pagesChecked} pages and ${run.linksChecked} links. ${run.contentItemsObserved === undefined ? '' : `I detected ${run.contentItemsObserved} article or list items on the starting page. `}I did not find a clear problem in these checks. This scan covers up to 8 pages and 40 links, so it may not cover the whole website or every feature.${linkedSiteRateLimited ? ' A linked site asked us to slow down, so some links may be unchecked.' : ''}`;
  } catch (error) {
    run.status = 'failed'; run.progress = 'Run could not be completed'; run.error = error instanceof Error ? error.message : 'Unexpected browser error';
    run.findings = findings; run.finishedAt = new Date().toISOString();
  } finally {
    clearTimeout(timeout);
    await browser?.close().catch(() => undefined);
    await update(run);
  }
}
