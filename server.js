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
const AUTH_STATE_PATH = process.env.AUTH_STATE_PATH || path.join('/app/data', 'auth.json');
const DEFAULT_LAT = process.env.GEOLOCATION_LAT !== undefined ? Number(process.env.GEOLOCATION_LAT) : NaN;
const DEFAULT_LNG = process.env.GEOLOCATION_LNG !== undefined ? Number(process.env.GEOLOCATION_LNG) : NaN;
const DEFAULT_ACCURACY = process.env.GEOLOCATION_ACCURACY !== undefined ? Number(process.env.GEOLOCATION_ACCURACY) : 10;

// URLs and DOM selectors — adjust form selectors if MagangHub's DOM uses different names
const CONFIG = {
  baseUrl: 'https://monev.maganghub.kemnaker.go.id/',
  attendanceUrl: 'https://monev.maganghub.kemnaker.go.id/dashboard/riwayat',
  selectors: {
    aktivitasInput: 'textarea[name="aktivitas"]',
    pembelajaranInput: 'textarea[name="pembelajaran"]',
    kendalaInput: 'textarea[name="kendala"]',
    submitFormButton: 'button[type="submit"]:has-text("Simpan")',
  },
};

function getJakartaToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    iso: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

function isLoginPage(url) {
  return /login|auth|siapkerja|account\.kemnaker/i.test(url);
}

async function loginIfRedirected(page, context) {
  const onLoginPage =
    isLoginPage(page.url()) ||
    (await page.getByRole('heading', { name: /^masuk$/i }).isVisible().catch(() => false));

  if (!onLoginPage) {
    return;
  }

  if (!EMAIL || !PASSWORD) {
    throw new Error('MAGANGHUB_EMAIL and MAGANGHUB_PASSWORD must be set to authenticate');
  }

  const emailField = page
    .getByLabel(/email atau nomor handphone/i)
    .or(page.getByPlaceholder(/masukkan email atau nomor handphone/i))
    .or(page.locator('input[name="username"], input[name="email"], input[type="email"], input[type="text"]'))
    .first();

  const passwordField = page
    .getByLabel(/^password$/i)
    .or(page.getByPlaceholder(/masukkan password/i))
    .or(page.locator('input[name="password"], input[type="password"]'))
    .first();

  const loginButton = page
    .getByRole('button', { name: /^masuk$/i })
    .or(page.locator('button[type="submit"]'))
    .first();

  await emailField.fill(EMAIL);
  await passwordField.fill(PASSWORD);
  await loginButton.click();

  const loginError = page.getByText(/tidak benar|salah|gagal/i).first();
  await Promise.race([
    page.waitForURL((url) => !isLoginPage(url.toString()), { timeout: 30000 }),
    loginError.waitFor({ state: 'visible', timeout: 30000 }).then(async () => {
      const msg = (await loginError.textContent())?.trim() || 'Login failed';
      throw new Error(`SIAPkerja login error: ${msg}`);
    }),
  ]);
  await page.waitForLoadState('networkidle');

  fs.mkdirSync(path.dirname(AUTH_STATE_PATH), { recursive: true });
  await context.storageState({ path: AUTH_STATE_PATH });

  if (!page.url().includes('monev.maganghub.kemnaker.go.id')) {
    await page.goto(CONFIG.baseUrl, { waitUntil: 'networkidle' });
  }
}

async function selectTodayInCalendar(page) {
  const { day, iso } = getJakartaToday();

  const dateAttrCell = page
    .locator(
      `button[data-date="${iso}"], [data-date="${iso}"], button[data-day="${iso}"], td[data-date="${iso}"]`
    )
    .first();

  if (await dateAttrCell.isVisible().catch(() => false)) {
    await dateAttrCell.click();
    await page.waitForLoadState('networkidle');
    return;
  }

  const dayRegex = new RegExp(`^\\s*${day}\\s*$`);
  const dayButtons = page
    .locator('button:not([disabled]):not([aria-disabled="true"]), [role="gridcell"]:not([aria-disabled="true"])')
    .filter({ hasText: dayRegex });

  const count = await dayButtons.count();
  if (count > 0) {
    // Disambiguate leading/trailing month days: early days belong to current month first, late days last
    const targetDay = day <= 15 ? dayButtons.first() : dayButtons.last();
    await targetDay.click();
    await page.waitForLoadState('networkidle');
  }
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post('/submit', async (req, res) => {
  if (API_SECRET && req.headers['x-api-key'] !== API_SECRET) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const { aktivitas, pembelajaran, kendala, dryRun = false, latitude, longitude } = req.body || {};
  if (
    typeof aktivitas !== 'string' ||
    typeof pembelajaran !== 'string' ||
    typeof kendala !== 'string' ||
    !aktivitas.trim() ||
    !pembelajaran.trim() ||
    !kendala.trim()
  ) {
    return res.status(400).json({
      success: false,
      error: 'Missing required fields: aktivitas, pembelajaran, kendala',
    });
  }

  if (
    aktivitas.trim().length < 100 ||
    pembelajaran.trim().length < 100 ||
    kendala.trim().length < 100
  ) {
    return res.status(400).json({
      success: false,
      error: 'Each form needs at least 100 characters',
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

    const lat = latitude !== undefined ? Number(latitude) : DEFAULT_LAT;
    const lng = longitude !== undefined ? Number(longitude) : DEFAULT_LNG;
    const hasGeolocation = Number.isFinite(lat) && Number.isFinite(lng);
    if (hasGeolocation) {
      contextOptions.permissions = ['geolocation'];
      contextOptions.geolocation = {
        latitude: lat,
        longitude: lng,
        accuracy: Number.isFinite(DEFAULT_ACCURACY) ? DEFAULT_ACCURACY : 10,
      };
    }

    if (fs.existsSync(AUTH_STATE_PATH)) {
      contextOptions.storageState = AUTH_STATE_PATH;
    }

    const context = await browser.newContext(contextOptions);
    page = await context.newPage();
    page.setDefaultTimeout(30000);

    // 1. Navigate to MagangHub Beranda (redirects to SIAPkerja login if unauthenticated)
    await page.goto(CONFIG.baseUrl, { waitUntil: 'networkidle' });

    // 2. Authenticate on redirected SIAPkerja login page if needed and persist session
    await loginIfRedirected(page, context);

    // 3. On Beranda, click "Isi Laporan Hari Ini" to open Riwayat Kehadiran / today's form
    const fillTodayButton = page
      .getByRole('button', { name: /isi laporan hari ini/i })
      .or(page.getByRole('link', { name: /isi laporan hari ini/i }))
      .or(page.getByText(/isi laporan hari ini/i))
      .first();

    if (await fillTodayButton.isVisible().catch(() => false)) {
      await fillTodayButton.click();
      await page.waitForLoadState('networkidle');
    } else if (!page.url().includes('/riwayat')) {
      await page.goto(CONFIG.attendanceUrl, { waitUntil: 'networkidle' });
    }

    // 4. Select today's date (Asia/Jakarta) on the calendar in case the last filled day is active
    await selectTodayInCalendar(page);

    if (hasGeolocation) {
      const addLocationBtn = page
        .getByRole('button', { name: /tambahkan lokasi/i })
        .or(page.getByText(/tambahkan lokasi/i))
        .first();
      if (await addLocationBtn.isVisible().catch(() => false)) {
        await addLocationBtn.click();
        await page.waitForLoadState('networkidle');
      }
    }

    // 5. Fill form fields from n8n payload
    const aktivitasField = page
      .locator(CONFIG.selectors.aktivitasInput)
      .or(page.getByLabel(/aktivitas|kegiatan/i))
      .or(page.getByPlaceholder(/aktivitas|kegiatan/i))
      .first();

    const pembelajaranField = page
      .locator(CONFIG.selectors.pembelajaranInput)
      .or(page.getByLabel(/pembelajaran|ilmu/i))
      .or(page.getByPlaceholder(/pembelajaran/i))
      .first();

    const kendalaField = page
      .locator(CONFIG.selectors.kendalaInput)
      .or(page.getByLabel(/kendala|hambatan/i))
      .or(page.getByPlaceholder(/kendala/i))
      .first();

    await aktivitasField.fill(aktivitas);
    await pembelajaranField.fill(pembelajaran);
    if (kendala && (await kendalaField.isVisible().catch(() => false))) {
      await kendalaField.fill(kendala);
    }

    // 6. Submit and wait for confirmation table/toast to render (skipped in dryRun mode)
    if (!dryRun) {
      const submitButton = page
        .locator(CONFIG.selectors.submitFormButton)
        .or(page.getByRole('button', { name: /simpan|kirim|submit/i }))
        .first();

      await submitButton.click();
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(2000);
    }

    // 7. Capture confirmation/preview screenshot
    const screenshotBuffer = await page.screenshot({ type: 'png' });

    return res.json({
      success: true,
      dry_run: Boolean(dryRun),
      submitted_at: dryRun ? null : new Date().toISOString(),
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