import { chromium } from 'playwright';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent('<!doctype html><title>Fieldnote browser smoke</title><main>Browser ready</main>');
  if ((await page.title()) !== 'Fieldnote browser smoke') throw new Error('Playwright browser smoke check failed.');
  console.log('Playwright Chromium launched and rendered a page.');
} finally {
  await browser.close();
}
