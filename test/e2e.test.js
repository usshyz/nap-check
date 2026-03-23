import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const USERSCRIPT_PATH = resolve(__dirname, '..', 'nap-check.user.js');

function getUserscriptSource() {
  return readFileSync(USERSCRIPT_PATH, 'utf-8');
}

// GM_* API stubs + test helpers
function getGMStubs() {
  return `
    window.__gmStorage = {};
    window.__gmNotifications = [];
    window.__gmXhrRequests = [];

    function GM_setValue(key, value) {
      window.__gmStorage[key] = value;
    }
    function GM_getValue(key, defaultVal) {
      return key in window.__gmStorage ? window.__gmStorage[key] : defaultVal;
    }
    function GM_deleteValue(key) {
      delete window.__gmStorage[key];
    }
    function GM_notification(details) {
      window.__gmNotifications.push(details);
    }
    function GM_xmlhttpRequest(details) {
      window.__gmXhrRequests.push({
        method: details.method,
        url: details.url,
        headers: details.headers,
        data: details.data,
      });
      // For GET requests to nap-camp API, use fetch fallback
      if (details.method === 'GET' && details.url.includes('nap-camp.com')) {
        fetch(details.url, { headers: details.headers || {} })
          .then(r => r.text())
          .then(text => { if (details.onload) details.onload({ responseText: text }); })
          .catch(e => { if (details.onerror) details.onerror(e); });
        return;
      }
      // For POST (Discord), simulate success
      if (details.method === 'POST') {
        if (details.url.includes('discord.com') && !details.url.includes('/test/')) {
          fetch(details.url, {
            method: 'POST',
            headers: details.headers,
            body: details.data,
          }).catch(() => {});
        }
        if (details.onload) details.onload({ status: 200, responseText: '{}' });
      }
    }
    function GM_registerMenuCommand() {}
  `;
}

// Find a facility with online reservation
async function findTestFacility(page) {
  const envUrl = process.env.TEST_FACILITY_URL;
  if (envUrl) return envUrl;
  // Default known working facility
  return 'https://www.nap-camp.com/yamanashi/13955';
}

async function injectUserscript(page) {
  await page.evaluate(getGMStubs());
  const source = getUserscriptSource();
  await page.evaluate(source);
}

async function waitForPanel(page) {
  await page.waitForSelector('#nap-checker-panel', { timeout: 20000 });
}

// Wait for plans to load via API
async function waitForPlansLoaded(page) {
  await page.waitForFunction(() => {
    const panel = document.getElementById('nap-checker-panel');
    if (!panel) return false;
    const planList = panel.querySelector('#ncp-plan-list');
    return planList && planList.children.length > 0;
  }, { timeout: 20000 });
}

// ─── Tests ───

test.describe('parse - plan detection via API', () => {
  test('should fetch all plans via API and display in panel', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);
    await waitForPlansLoaded(page);

    const result = await page.evaluate(() => {
      const panel = document.getElementById('nap-checker-panel');
      const planItems = panel.querySelectorAll('.ncp-plan-item');
      const plans = [];
      planItems.forEach(item => {
        const nameEl = item.querySelector('.ncp-plan-name');
        const priceEl = item.querySelector('.ncp-plan-price');
        const checkbox = item.querySelector('input[type="checkbox"]');
        plans.push({
          name: nameEl?.textContent?.trim() || '',
          price: priceEl?.textContent?.trim() || '',
          id: checkbox ? parseInt(checkbox.dataset.planId) : 0,
        });
      });
      return { planCount: plans.length, plans };
    });

    console.log(`Detected ${result.planCount} plans via API`);
    result.plans.forEach(p => console.log(`  - [${p.id}] ${p.name} (${p.price})`));

    expect(result.planCount).toBeGreaterThan(0);
    // All plans should have valid names and IDs
    for (const plan of result.plans) {
      expect(plan.name.length).toBeGreaterThan(0);
      expect(plan.id).toBeGreaterThan(0);
      expect(plan.price).toMatch(/[\d,]+円/);
    }
  });

  test('should show all plans regardless of date selection', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);
    await waitForPlansLoaded(page);

    // Count plans in panel (from API - should be ALL plans)
    const apiPlanCount = await page.evaluate(() => {
      return document.querySelectorAll('#ncp-plan-list .ncp-plan-item').length;
    });

    // Now manually select a date on the site calendar to reduce visible plans
    await page.click('[class*="DateBox_date-box__"]');
    await page.waitForTimeout(1000);
    // Navigate to next month
    await page.click('[class*="Calendar_calendar-next__"]');
    await page.waitForTimeout(500);
    // Click a date
    await page.evaluate(() => {
      const items = document.querySelectorAll('[class*="Calendar_calendar-day-item__"]');
      for (const item of items) {
        if (!item.className.includes('is-disabled') && !item.className.includes('is-not-current-month')) {
          if (item.childNodes[0]?.textContent?.trim() === '11') { item.click(); break; }
        }
      }
    });
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const items = document.querySelectorAll('[class*="Calendar_calendar-day-item__"]');
      for (const item of items) {
        if (!item.className.includes('is-disabled') && !item.className.includes('is-not-current-month')) {
          if (item.childNodes[0]?.textContent?.trim() === '12') { item.click(); break; }
        }
      }
    });
    await page.waitForTimeout(3000);

    // Count visible plans on site (may be fewer)
    const sitePlanCount = await page.evaluate(() => {
      return document.querySelectorAll('[class*="CampsiteDetailPlan_plan-title__"]').length;
    });

    // The panel should STILL show all plans from the API
    const panelPlanCount = await page.evaluate(() => {
      return document.querySelectorAll('#ncp-plan-list .ncp-plan-item').length;
    });

    console.log(`API plans: ${apiPlanCount}, Site plans after date: ${sitePlanCount}, Panel plans: ${panelPlanCount}`);

    // Panel should show all plans (same as initial API load)
    expect(panelPlanCount).toBe(apiPlanCount);
    // Site should show fewer (or equal) plans after date selection
    expect(sitePlanCount).toBeLessThanOrEqual(apiPlanCount);
  });
});

test.describe('ui - settings panel', () => {
  test('should have all panel controls', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);

    const controls = await page.evaluate(() => ({
      hasMonitorButton: !!document.getElementById('ncp-monitor-toggle'),
      hasLoadPlansButton: !!document.getElementById('ncp-load-plans'),
      hasDiscordInput: !!document.getElementById('ncp-discord-url'),
      hasBrowserNotifyCheckbox: !!document.getElementById('ncp-browser-notify'),
      hasIntervalInput: !!document.getElementById('ncp-interval'),
      hasSaveButton: !!document.getElementById('ncp-save'),
      hasFilterRadios: document.querySelectorAll('input[name="ncp-filter-mode"]').length === 2,
      hasTestNotifyButton: !!document.getElementById('ncp-test-notify'),
      hasCheckinDate: !!document.getElementById('ncp-checkin-date'),
      hasCheckoutDate: !!document.getElementById('ncp-checkout-date'),
    }));

    for (const [key, value] of Object.entries(controls)) {
      expect(value, `Missing control: ${key}`).toBe(true);
    }
  });

  test('should save and restore all settings', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);
    await waitForPlansLoaded(page);

    // Set settings
    await page.fill('#ncp-checkin-date', '2026-05-01');
    await page.fill('#ncp-checkout-date', '2026-05-02');
    await page.fill('#ncp-discord-url', 'https://discord.com/api/webhooks/test/test');
    await page.fill('#ncp-interval', '5');
    await page.click('input[name="ncp-filter-mode"][value="exclude"]');

    // Check first plan
    const firstCheckbox = await page.$('#ncp-plan-list input[type="checkbox"]');
    if (firstCheckbox) await firstCheckbox.check();

    await page.click('#ncp-save');

    const saved = await page.evaluate(() => {
      const key = location.pathname.match(/^\/(\w+)\/(\d+)/);
      const facilityKey = key ? `${key[1]}/${key[2]}` : '';
      return {
        config: JSON.parse(window.__gmStorage['config_' + facilityKey] || '{}'),
        globalConfig: JSON.parse(window.__gmStorage['global_config'] || '{}'),
      };
    });

    expect(saved.config.checkinDate).toBe('2026-05-01');
    expect(saved.config.checkoutDate).toBe('2026-05-02');
    expect(saved.config.filterMode).toBe('exclude');
    expect(saved.config.selectedPlanIds.length).toBeGreaterThan(0);
    expect(saved.globalConfig.discordWebhookUrl).toBe('https://discord.com/api/webhooks/test/test');
    expect(saved.globalConfig.intervalMinutes).toBe(5);
  });

  test('select all / select none buttons', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);
    await waitForPlansLoaded(page);

    await page.click('#ncp-select-all');
    let allChecked = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#ncp-plan-list input[type="checkbox"]')).every(cb => cb.checked)
    );
    expect(allChecked).toBe(true);

    await page.click('#ncp-select-none');
    let noneChecked = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#ncp-plan-list input[type="checkbox"]')).every(cb => !cb.checked)
    );
    expect(noneChecked).toBe(true);
  });
});

test.describe('notify - notifications', () => {
  test('should trigger GM_notification on test', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);

    await page.check('#ncp-browser-notify');
    await page.click('#ncp-test-notify');

    const notifications = await page.evaluate(() => window.__gmNotifications);
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].title).toContain('テスト');
  });

  test('should send Discord webhook on test', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);

    const webhookUrl = process.env.TEST_DISCORD_WEBHOOK || 'https://discord.com/api/webhooks/test/test';
    await page.fill('#ncp-discord-url', webhookUrl);
    await page.click('#ncp-test-notify');

    const xhrRequests = await page.evaluate(() => window.__gmXhrRequests);
    const discordReq = xhrRequests.find(r => r.url.includes('discord.com'));
    expect(discordReq).toBeTruthy();
    expect(discordReq.method).toBe('POST');

    const payload = JSON.parse(discordReq.data);
    expect(payload.content).toContain('空き通知');
    expect(payload.content).toContain('テストプラン');
  });
});

test.describe('monitor - availability check via API', () => {
  test('should check availability using API with dates', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);
    await waitForPlansLoaded(page);

    // Set dates far in the future
    const future = new Date();
    future.setMonth(future.getMonth() + 2);
    const ciDate = `${future.getFullYear()}-${String(future.getMonth() + 1).padStart(2, '0')}-11`;
    const coDate = `${future.getFullYear()}-${String(future.getMonth() + 1).padStart(2, '0')}-12`;

    await page.fill('#ncp-checkin-date', ciDate);
    await page.fill('#ncp-checkout-date', coDate);

    // Select a specific plan
    const firstCb = await page.$('#ncp-plan-list input[type="checkbox"]');
    if (firstCb) await firstCb.check();
    await page.click('#ncp-save');

    // Start monitoring (does immediate check)
    await page.click('#ncp-monitor-toggle');
    await page.waitForTimeout(5000);

    // Verify API was called with dates
    const apiCalls = await page.evaluate(() =>
      window.__gmXhrRequests.filter(r => r.url.includes('/plans?check_in='))
    );
    console.log('API calls with dates:', apiCalls.map(r => r.url));
    expect(apiCalls.length).toBeGreaterThan(0);
    expect(apiCalls[0].url).toContain('check_in=');
    expect(apiCalls[0].url).toContain('check_out=');

    // Status should be updated
    const statusText = await page.evaluate(() => {
      const status = document.querySelector('.ncp-status');
      return status?.textContent || '';
    });
    console.log('Status:', statusText);
    expect(statusText).toContain('最終チェック');
  });

  test('should check all plans when no dates set', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);
    await waitForPlansLoaded(page);

    // Don't set dates - leave as "いつでも"
    // Select all plans
    await page.click('#ncp-select-all');
    await page.click('#ncp-save');

    // Start monitoring
    await page.click('#ncp-monitor-toggle');
    await page.waitForTimeout(5000);

    // Should call /plans without date params
    const apiCalls = await page.evaluate(() =>
      window.__gmXhrRequests.filter(r => r.url.includes('/plans') && r.method === 'GET')
    );

    // Should have at least one call without check_in param
    const noDateCalls = apiCalls.filter(r => !r.url.includes('check_in='));
    console.log('API calls without dates:', noDateCalls.map(r => r.url));
    expect(noDateCalls.length).toBeGreaterThan(0);
  });
});

test.describe('panel - collapse toggle', () => {
  test('should toggle collapse', async ({ page }) => {
    const facilityUrl = await findTestFacility(page);
    await page.goto(facilityUrl, { waitUntil: 'networkidle', timeout: 30000 });

    await injectUserscript(page);
    await waitForPanel(page);

    let collapsed = await page.evaluate(() =>
      document.getElementById('ncp-body').classList.contains('collapsed')
    );
    expect(collapsed).toBe(false);

    await page.click('#ncp-header');
    collapsed = await page.evaluate(() =>
      document.getElementById('ncp-body').classList.contains('collapsed')
    );
    expect(collapsed).toBe(true);

    // Header should have rounded corners when collapsed
    const headerRounded = await page.evaluate(() =>
      document.getElementById('ncp-header').classList.contains('ncp-collapsed')
    );
    expect(headerRounded).toBe(true);

    await page.click('#ncp-header');
    collapsed = await page.evaluate(() =>
      document.getElementById('ncp-body').classList.contains('collapsed')
    );
    expect(collapsed).toBe(false);
  });
});
