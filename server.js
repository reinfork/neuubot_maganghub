const express = require('express');
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 5050;
const API_SECRET = process.env.API_SECRET;
const EMAIL = process.env.MAGANGHUB_EMAIL;
const PASSWORD = process.env.MAGANGHUB_PASSWORD;
const AUTH_STATE_PATH = path.join('/app/data', 'auth.json');

// URLs and DOM selectors — update these after inspecting MagangHub in Chrome DevTools
const CONFIG = {
  loginUrl: 'https://monev.maganghub.kemnaker.go.id/',
  attendanceUrl: 'https://monev.maganghub.kemnaker.go.id/dashboard/riwayat',
  selectors: {
    emailInput: 'input[name="username"], input[type="email"]',
    passwordInput: 'input[name="password"], input[type="password"]',
    loginButton: 'button[type="submit"]',
    addLogbookButton: 'button:has-text("Tambah"), a:has-text("Tambah")',
    aktivitasInput: 'textarea[name="aktivitas"]',
    pembelajaranInput: 'textarea[name="pembelajaran"]',
    kendalaInput: 'textarea[name="kendala"]',
    submitFormButton: 'button[type="submit"]:has-text("Simpan")',
  },
};

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post('/submit', async (req, res) => {
  if (API_SECRET && req.headers['x-api-key'] !== API_SECRET) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const { aktivitas, pembelajaran, kendala } = req.body;
  if (!aktivitas || !pembelajaran || !kendala) {
    return res.status(400).json({
      success: false,
      error: 'Missing required fields: aktivitas, pembelajaran, kendala',
    });
  }

  if (aktivitas.length() < 100 || pembelajaran.length() < 100 || kendala.length() < 100 ) {
    return res.status(400).json({
      success: false,
      error: 'Each form need at least 100 charachers',
    });
  }

  let browser;
  let page;

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage', '--no-sandbox'],
    });

    const contextOptions = {
      viewport: { width: 1280, height: 800 },
      locale: 'id-ID',
      timezoneId: 'Asia/Jakarta',
    };

    if (fs.existsSync(AUTH_STATE_PATH)) {
      contextOptions.storageState = AUTH_STATE_PATH;
    }

    const context = await browser.newContext(contextOptions);
    page = await context.newPage();
    page.setDefaultTimeout(30000);

    // 1. Navigate to MagangHub attendance page
    await page.goto(CONFIG.attendanceUrl, { waitUntil: 'networkidle' });

    // 2. If redirected to SIAPkerja login, authenticate and save cookies
    if (page.url().includes('login') || page.url().includes('auth')) {
      await page.fill(CONFIG.selectors.emailInput, EMAIL);
      await page.fill(CONFIG.selectors.passwordInput, PASSWORD);
      await page.click(CONFIG.selectors.loginButton);
      await page.waitForLoadState('networkidle');

      await context.storageState({ path: AUTH_STATE_PATH });

      if (!page.url().includes('maganghub')) {
        await page.goto(CONFIG.attendanceUrl, { waitUntil: 'networkidle' });
      }
    }

    // 3. Open the daily logbook modal/form if required
    const addBtn = page.locator(CONFIG.selectors.addLogbookButton).first();
    if (await addBtn.isVisible()) {
      await addBtn.click();
    }

    // 4. Fill form fields from n8n payload
    await page.fill(CONFIG.selectors.aktivitasInput, aktivitas);
    await page.fill(CONFIG.selectors.pembelajaranInput, pembelajaran);
    if (kendala) {
      await page.fill(CONFIG.selectors.kendalaInput, kendala);
    }

    // 5. Submit and wait for confirmation table/toast to render
    await page.click(CONFIG.selectors.submitFormButton);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(2000);

    // 6. Capture confirmation screenshot
    const screenshotBuffer = await page.screenshot({ type: 'png' });

    return res.json({
      success: true,
      submitted_at: new Date().toISOString(),
      screenshot_base64: screenshotBuffer.toString('base64'),
    });
  } catch (err) {
    let errorScreenshot = null;
    if (page) {
      try {
        const buf = await page.screenshot({ type: 'png' });
        errorScreenshot = buf.toString('base64');
      } catch (_) {}
    }

    return res.status(500).json({
      success: false,
      error: err.message,
      screenshot_base64: errorScreenshot,
    });
  } finally {
    if (browser) {
      await browser.close();
    }
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Playwright attendance service listening on port ${PORT}`);
});