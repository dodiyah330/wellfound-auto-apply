/**
 * Auto-Apply Runner — drives the existing console auto-apply scripts with Playwright,
 * so no more F12 + paste: it injects indeed-auto-apply.js / wellfound-auto-apply.js
 * into the page automatically on every load (that IS the "paste again" step).
 *
 * Usage:
 *   node auto-apply-runner.js indeed login      one-time: visible Chrome opens — log in manually, then close the window
 *   node auto-apply-runner.js indeed            dry run: fills everything, never submits
 *   node auto-apply-runner.js indeed --live     applies for real
 *   node auto-apply-runner.js wellfound [login|--live]
 *
 * Each run picks a random target of 10–25 applications (2 sites ≈ 20–50/day),
 * runs off-screen, and stops after the target or 100 minutes.
 */
const path = require('path');
const fs = require('fs');
const { CV, geminiKey, projects } = require('./config'); // personal data from .env, injected into the console scripts
// stealth patches the fingerprint leaks reCAPTCHA uses to flag automation; falls back to plain playwright
let chromium;
try {
  const { addExtra } = require('playwright-extra');
  chromium = addExtra(require('playwright-core').chromium);
  chromium.use(require('puppeteer-extra-plugin-stealth')());
} catch (e) {
  ({ chromium } = require('playwright-core'));
}

// Page reloads (naukri clicking "Next") race the stealth plugin's CDP session and throw
// async rejections outside any await — swallow them so a normal navigation can't kill the run.
process.on('unhandledRejection', (e) => console.log(`[${new Date().toLocaleString()}] unhandledRejection (ignored): ${String(e && e.message || e).split('\n')[0]}`));
process.on('uncaughtException', (e) => console.log(`[${new Date().toLocaleString()}] uncaughtException (ignored): ${String(e && e.message || e).split('\n')[0]}`));

const SITE_ARG = process.argv[2];
const LOGIN_MODE = process.argv.includes('login');
const LIVE = process.argv.includes('--live');

const SITES = {
  indeed: {
    script: 'indeed-auto-apply.js',
    profile: '.indeed-chrome-profile',
    // sort=date → newest first; fromage=14 → only jobs posted in the last 14 days; no location filter
    searches: [
      'https://in.indeed.com/jobs?q=full+stack+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=software+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=backend+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=ai+engineer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=gen+ai+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=react+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=node+js+developer&sort=date&fromage=14',
    ],
    loginUrl: 'https://in.indeed.com/account/login',
    injectOn: (url) => /indeed\./.test(url),
    // count both real submits and dry-run "would submit" so pacing works in both modes
    submittedRe: /application submitted|would click: "Submit/i,
    storeKey: 'autoApply', // localStorage key the console script uses (seen jobs + submit count)
  },
  wellfound: {
    script: 'wellfound-auto-apply.js',
    profile: '.wellfound-chrome-profile',
    searches: ['https://wellfound.com/jobs'],
    loginUrl: 'https://wellfound.com/login',
    injectOn: (url) => /wellfound\.com/.test(url),
    // Only count GraphQL-confirmed submits (or dry-run). "application sent (panel-applied)" was a false positive.
    submittedRe: /application confirmed \(graphql\) op=CreateJobApplication|DRY_RUN — would click/i,
    storeKey: null, // wellfound script keeps no localStorage state
    // Account was restricted after high volume — keep this low.
    dailyCap: 10,
    perRunCap: 3,
    minDelayMs: 180000,  // 3 min
    maxDelayMs: 420000,  // 7 min
  },
  naukri: {
    script: 'naukri-auto-apply.js',
    // ponytail: own profile (copy of the refresh's login) so the long apply run never
    // collides with the hourly refresh on .naukri-chrome-profile. Re-copy if it logs out.
    profile: '.naukri-apply-profile',
    searches: [
      'https://www.naukri.com/full-stack-developer-jobs?experience=1',
      'https://www.naukri.com/software-developer-jobs?experience=1',
      'https://www.naukri.com/backend-developer-jobs?experience=1',
      'https://www.naukri.com/mern-stack-developer-jobs?experience=1',
      'https://www.naukri.com/react-js-developer-jobs?experience=1',
      'https://www.naukri.com/node-js-developer-jobs?experience=1',
    ],
    loginUrl: 'https://www.naukri.com/nlogin/login',
    // inject only on search pages (…-jobs…), never into the job popup the script drives itself
    injectOn: (url) => /naukri\.com\/[^?]*-jobs/.test(url),
    submittedRe: /✅ applied|DRY_RUN — would click/,
    storeKey: 'autoApplyNaukri',
    dailyCap: 20,
  },
};

const site = SITES[SITE_ARG];
if (!site) {
  console.log('Usage: node auto-apply-runner.js <indeed|wellfound> [login|--live]');
  process.exit(1);
}

// Hard daily + per-run caps, tracked across runs in a state file.
const DAILY_CAP = site.dailyCap || 10;
const PER_RUN_CAP = site.perRunCap || DAILY_CAP;
const STATE_FILE = path.join(__dirname, `apply-state-${SITE_ARG}.json`);
const COOLDOWN_FILE = path.join(__dirname, `apply-cooldown-${SITE_ARG}.json`);
const todayKey = new Date().toDateString();
let dayState = { date: todayKey, count: 0 };
try { const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^﻿/, '')); if (s.date === todayKey) dayState = s; } catch (e) {}
const bumpDayCount = () => { dayState.count++; try { fs.writeFileSync(STATE_FILE, JSON.stringify(dayState)); } catch (e) {} };
const TARGET = Math.max(0, Math.min(PER_RUN_CAP, DAILY_CAP - dayState.count));
const MAX_RUNTIME_MS = 100 * 60 * 1000;
const IDLE_ROTATE_MS = 4 * 60 * 1000;

const RESTRICTED_RE = /access is temporarily restricted|account (has been )?restricted|temporarily restricted|too many applications|application limit|slow down|unusual activity|try again later|you've reached|rate limit|suspended|blocked from applying/i;

function setCooldown(hours, reason) {
  const until = Date.now() + hours * 60 * 60 * 1000;
  try { fs.writeFileSync(COOLDOWN_FILE, JSON.stringify({ until, reason, at: new Date().toISOString() })); } catch (e) {}
  log(`COOLDOWN set for ${hours}h — ${reason}`);
}
function cooldownActive() {
  try {
    const c = JSON.parse(fs.readFileSync(COOLDOWN_FILE, 'utf8'));
    if (c.until && Date.now() < c.until) {
      const hrs = ((c.until - Date.now()) / 3600000).toFixed(1);
      return `${c.reason || 'rate limit'} (${hrs}h left)`;
    }
  } catch (e) {}
  return null;
}

const log = (msg) => console.log(`[${new Date().toLocaleString()}] [${SITE_ARG}] ${msg}`);

// ======== CSV log of every submitted application (created once, appended forever) ========
const CSV_FILE = path.join(__dirname, 'applications.csv');
const SKILLS = ['JavaScript', 'TypeScript', 'Python', 'Java', 'React', 'Next.js', 'React Native', 'Node.js',
  'Express', 'FastAPI', 'MongoDB', 'PostgreSQL', 'Redis', 'GraphQL', 'WebSockets', 'Docker', 'Kubernetes',
  'GCP', 'AWS', 'CI/CD', 'LangChain', 'LangGraph', 'RAG', 'LLM', 'GenAI', 'Machine Learning', 'MCP', 'Pinecone', 'FAISS'];
const matchSkills = (t) => { const l = t.toLowerCase(); return SKILLS.filter((s) => l.includes(s.toLowerCase())).join('; '); };
const csvRow = (vals) => vals.map((v) => '"' + String(v || '').replace(/"/g, '""').replace(/\s+/g, ' ').trim() + '"').join(',') + '\n';
function logApplication(job) {
  // one-time migration: archive a CSV written before the Job Link column existed
  if (fs.existsSync(CSV_FILE) && !fs.readFileSync(CSV_FILE, 'utf8').split('\n')[0].includes('Job Link')) {
    fs.renameSync(CSV_FILE, path.join(__dirname, 'applications-old.csv'));
  }
  if (!fs.existsSync(CSV_FILE)) {
    // ﻿ BOM so Excel renders ₹/– correctly
    fs.writeFileSync(CSV_FILE, '﻿' + csvRow(['Date', 'Site', 'Role', 'Company', 'CTC/Salary', 'Skills', 'Job Link', 'Job Description']));
  }
  fs.appendFileSync(CSV_FILE, csvRow([new Date().toLocaleString(), SITE_ARG, job.title, job.company, job.salary, job.skills, job.link, job.jd]));
}

// Patch the console script: our DRY_RUN flag, our per-run target, and a busy-guard
// so a second injection while one is still running becomes a no-op.
function buildInjection() {
  const minD = site.minDelayMs || 180000;
  const maxD = site.maxDelayMs || 420000;
  const raw = fs
    .readFileSync(path.join(__dirname, site.script), 'utf8')
    .replace(/DRY_RUN: true/, `DRY_RUN: ${!LIVE}`)
    .replace(/MAX_APPLICATIONS: \d+/, `MAX_APPLICATIONS: ${TARGET}`)
    .replace(/MIN_DELAY_MS: \d+/, `MIN_DELAY_MS: ${minD}`)
    .replace(/MAX_DELAY_MS: \d+/, `MAX_DELAY_MS: ${maxD}`);
  // the console script reads its personal data from window.__APPLY_CONFIG (from .env),
  // so no PII lives in the injected script itself
  return `(async () => {
    if (window.__aaBusy) return; window.__aaBusy = true;
    window.__APPLY_CONFIG = ${JSON.stringify({ CV, geminiKey, projects })};
    try { await ${raw}
    } finally { window.__aaBusy = false; }
  })()`;
}

(async () => {
  if (!LOGIN_MODE) {
    const cool = cooldownActive();
    if (cool) {
      log(`Cooldown active — ${cool}. Not applying. Delete apply-cooldown-${SITE_ARG}.json to override.`);
      return;
    }
    if (TARGET <= 0) {
      log(`Daily/run cap reached (today=${dayState.count}/${DAILY_CAP}, perRun=${PER_RUN_CAP}) — exiting.`);
      return;
    }
  }
  const ctx = await chromium.launchPersistentContext(path.join(__dirname, site.profile), {
    channel: 'chrome',
    headless: false, // bot checks block headless; headed so Apply clicks are trusted
    viewport: { width: 1280, height: 900 },
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-popup-blocking',
    ],
  });

  // Wellfound: Playwright re-fills the note (so React state is real), clicks Apply,
  // and ONLY accepts CreateJobApplication — NOT JobApplicationModal (that was the false positive).
  if (SITE_ARG === 'wellfound') {
    const isCreateApply = (post, headers = {}) => {
      const blob = `${post || ''}\n${headers['x-operation-name'] || ''}\n${headers['x-apollo-operation-name'] || ''}`;
      // Must be the create mutation — never JobApplicationModal / JobApplicationSearch
      if (/JobApplicationModal/i.test(blob)) return false;
      return /"operationName"\s*:\s*"CreateJobApplication"|CreateJobApplication/i.test(blob) &&
             !/JobApplicationModal/i.test(blob);
    };

    await ctx.exposeBinding('__aaPwSubmitApply', async ({ page }) => {
      try {
        const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('textarea') }).last();
        await dialog.waitFor({ state: 'visible', timeout: 10000 });

        const note = await page.evaluate(() => window.__aaCoverLetter || '').catch(() => '');
        const textareas = dialog.locator('textarea');
        const taCount = await textareas.count();
        // Fill EVERY textarea (cover letter + screening) — React needs Playwright input events
        for (let i = 0; i < taCount; i++) {
          const ta = textareas.nth(i);
          const existing = ((await ta.inputValue().catch(() => '')) || '').trim();
          if (existing.length > 40) continue;
          const value = note || 'I am excited about this role and would welcome the chance to contribute.';
          await ta.click({ delay: 20 });
          await ta.fill('');
          await ta.pressSequentially(value.slice(0, 1200), { delay: 2 });
          await page.waitForTimeout(200);
        }

        // Fill empty visible text inputs
        const inputs = dialog.locator('input[type="text"], input:not([type])');
        const inputCount = await inputs.count();
        for (let i = 0; i < inputCount; i++) {
          const inp = inputs.nth(i);
          if (!(await inp.isVisible().catch(() => false))) continue;
          const v = ((await inp.inputValue().catch(() => '')) || '').trim();
          if (v) continue;
          const ph = ((await inp.getAttribute('placeholder')) || '').toLowerCase();
          const val = /email/.test(ph) ? (CV.email || '')
            : /phone|mobile/.test(ph) ? (CV.phone || '')
            : /name/.test(ph) ? (CV.name || '')
            : 'Yes';
          if (!val) continue;
          await inp.fill(val).catch(() => {});
        }

        // Check required-looking unchecked boxes (terms / authorize)
        const boxes = dialog.locator('input[type="checkbox"]');
        const boxCount = await boxes.count();
        for (let i = 0; i < boxCount; i++) {
          const cb = boxes.nth(i);
          if (await cb.isChecked().catch(() => true)) continue;
          await cb.check({ force: true }).catch(() => {});
        }

        await page.waitForTimeout(500);

        // Prefer an enabled Apply/Send in the dialog footer
        const candidates = dialog.locator('button');
        const nBtn = await candidates.count();
        const btnInfo = [];
        let btn = null;
        for (let i = 0; i < nBtn; i++) {
          const b = candidates.nth(i);
          const text = ((await b.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
          const disabled = await b.isDisabled().catch(() => true);
          const visible = await b.isVisible().catch(() => false);
          if (visible) btnInfo.push(`${disabled ? 'DIS' : 'OK'}:${text.slice(0, 40)}`);
          if (!visible || disabled) continue;
          if (/^(apply|send|submit|send application)$/i.test(text)) btn = b;
        }
        if (!btn) {
          await page.screenshot({ path: path.join(__dirname, 'blocked-step-wellfound.png') }).catch(() => {});
          return { ok: false, reason: 'no-enabled-Apply', buttons: btnInfo.slice(-12) };
        }

        const seenOps = [];
        const onReq = (req) => {
          if (req.method() !== 'POST') return;
          const post = req.postData() || '';
          const m = post.match(/"operationName"\s*:\s*"([^"]+)"/);
          if (m) seenOps.push(m[1]);
        };
        page.on('request', onReq);

        const waitCreate = () => page
          .waitForResponse((res) => {
            if (res.request().method() !== 'POST') return false;
            return isCreateApply(res.request().postData() || '', res.request().headers());
          }, { timeout: 15000 })
          .catch(() => null);

        let responsePromise = waitCreate();
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ delay: 80 });
        let res = await responsePromise;

        // Retries: keyboard submit, form.requestSubmit, force click
        if (!res) {
          await textareas.first().click().catch(() => {});
          responsePromise = waitCreate();
          await page.keyboard.press('Meta+Enter').catch(() => {});
          await page.keyboard.press('Control+Enter').catch(() => {});
          res = await responsePromise;
        }
        if (!res) {
          responsePromise = waitCreate();
          await dialog.locator('form').evaluate((f) => { try { f.requestSubmit(); } catch (e) { /* ignore */ } }).catch(() => {});
          res = await responsePromise;
        }
        if (!res) {
          responsePromise = waitCreate();
          await btn.click({ delay: 80, force: true }).catch(() => {});
          res = await responsePromise;
        }

        page.off('request', onReq);

        if (!res) {
          await page.screenshot({ path: path.join(__dirname, 'blocked-step-wellfound.png') }).catch(() => {});
          return {
            ok: false,
            reason: 'no-CreateJobApplication',
            seenOps: seenOps.slice(-10),
            buttons: btnInfo.slice(-12),
          };
        }

        let body = '';
        try { body = await res.text(); } catch (e) { body = ''; }
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (e) { /* ignore */ }
        const errs = parsed && parsed.errors;
        if (!res.ok() || (Array.isArray(errs) && errs.length)) {
          return {
            ok: false,
            reason: 'graphql-error',
            status: res.status(),
            body: (errs ? JSON.stringify(errs[0]) : body).slice(0, 240),
          };
        }

        return { ok: true, reason: 'CreateJobApplication', status: res.status() };
      } catch (e) {
        return { ok: false, reason: String(e && e.message || e).slice(0, 160) };
      }
    });
  }

  const mainPage = ctx.pages()[0] || (await ctx.newPage());

  if (LOGIN_MODE) {
    await mainPage.goto(site.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    log('Chrome is open — log in to the site, then CLOSE the browser window. The session is saved automatically.');
    await new Promise((res) => ctx.on('close', res));
    log('Login window closed. Session saved. Now test with: node auto-apply-runner.js ' + SITE_ARG);
    return;
  }

  log(`Starting. mode=${LIVE ? 'LIVE' : 'DRY RUN'} target=${TARGET} (today ${dayState.count}/${DAILY_CAP}, ≤${PER_RUN_CAP}/run), delays ${(site.minDelayMs || 180000) / 60000}–${(site.maxDelayMs || 420000) / 60000} min, max ${MAX_RUNTIME_MS / 60000} min`);
  const injection = buildInjection();
  const deadline = Date.now() + MAX_RUNTIME_MS;
  let submitted = 0;
  let lastActivity = Date.now();
  let searchIdx = 0;
  let pendingJob = null; // details of the job currently being applied to, for the CSV
  let stopReason = null;

  const isBusy = (p) => p.evaluate('!!window.__aaBusy').catch(() => false);

  function wire(page) {
    page.on('console', (msg) => {
      const text = msg.text();
      if (!/auto-apply/.test(text)) return;
      lastActivity = Date.now();
      const clean = text.replace(/%c\[auto-apply\]\s*\S*/, '').trim();
      log('  ' + clean.slice(0, 160));

      if (RESTRICTED_RE.test(clean) || /account restricted|too many applications/i.test(clean)) {
        stopReason = 'account-restricted';
        setCooldown(48, 'Wellfound restriction signal in page script');
      }

      // snapshot the wizard whenever it can't proceed, so the blocking field is visible
      if (/no Continue\/Submit button found|no Send button found/.test(clean)) {
        page.screenshot({ path: path.join(__dirname, `blocked-step-${SITE_ARG}.png`) }).catch(() => {});
      }

      // "▶ Applying: <title> @ <company>" (wellfound) / "▶ Opening: <title>" (indeed)
      const m = clean.match(/▶ (?:Applying|Opening): (.+)/);
      if (m) {
        const [main, link, cardSalary] = m[1].split(' | ');
        const atParts = main.split(' @ ');
        const company = atParts.length > 1 ? atParts.pop() : ''; // company is after the LAST ' @ ' — titles may contain '@'
        const title = atParts.join(' @ ');
        pendingJob = { title: title.trim(), company: (company || '').replace(/^\?$/, '').trim(), link: (link || '').trim(), salary: (cardSalary || '').trim(), skills: '', jd: '' };
        // scrape details once the job pane/description has rendered
        setTimeout(() => {
          page.evaluate(() => {
            const q = (s) => document.querySelector(s)?.textContent?.trim() || '';
            return {
              company: (document.body.innerText.match(/Apply to (.{2,60})/) || [])[1]?.trim() ||
                q('[data-testid="inlineHeader-companyName"]') || q('[data-company-name]') || q('a[href^="/company/"]'),
              salary: q('#salaryInfoAndJobType') || q('[data-testid*="salary" i]') ||
                (document.body.innerText.match(/(?:₹|\$)\s?[\d,.]+(?:\s?-\s?(?:₹|\$)?[\d,.]+)?[^\n]{0,30}/) || [''])[0],
              jd: (q('#jobDescriptionText') || q('[class*="jobDescription" i]') || q('[class*="description" i]')).slice(0, 1200),
            };
          }).then((d) => {
            if (!d || !pendingJob) return;
            pendingJob.company = pendingJob.company || d.company;
            pendingJob.salary = pendingJob.salary || d.salary;
            pendingJob.jd = d.jd;
            pendingJob.skills = matchSkills(pendingJob.title + ' ' + d.jd);
          }).catch(() => {});
        }, SITE_ARG === 'indeed' ? 6000 : 2000); // indeed pane loads slower; wellfound modal closes fast
      }

      if (site.submittedRe.test(text)) {
        submitted++;
        log(`==> ${submitted}/${TARGET} this run (${dayState.count + 1}/${DAILY_CAP} today)`);
        if (LIVE) { // dry runs don't pollute the CSV or the daily count
          bumpDayCount();
          try { logApplication(pendingJob || { title: 'unknown' }); } catch (e) { log('CSV write failed: ' + e.message); }
        }
        pendingJob = null;
      }
    });
    page.on('load', async () => {
      if (!site.injectOn(page.url())) return;
      // Wellfound: only the main tab may run the script — extra tabs cause restart loops
      if (SITE_ARG === 'wellfound' && page !== mainPage) return;
      lastActivity = Date.now();
      // daily reset of the console script's submit counter (persists in localStorage)
      if (site.storeKey) {
        await page.evaluate(([key, today]) => {
          try {
            const s = JSON.parse(localStorage.getItem(key) || '{}');
            if (s.day !== today) {
              s.day = today; s.submitted = 0; s.applied = 0; s.seen = (s.seen || []).slice(-2000);
              localStorage.setItem(key, JSON.stringify(s));
            }
          } catch (e) {}
        }, [site.storeKey, new Date().toDateString()]).catch(() => {});
      }
      await page.evaluate(injection).catch(() => {}); // navigation mid-run is normal
    });
  }

  // Wellfound job links sometimes open target=_blank — close extras immediately (one tab only).
  ctx.on('page', async (page) => {
    if (SITE_ARG === 'wellfound') {
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
        if (page === mainPage || page.isClosed()) return;
        const url = page.url();
        log(`Closing extra tab (keep single window): ${url.slice(0, 90)}`);
        await page.close().catch(() => {});
        // If a job URL escaped into a new tab, open it in the main tab instead
        if (/\/jobs\/\d/.test(url) && mainPage && !mainPage.isClosed()) {
          await mainPage.evaluate((href) => {
            try {
              const u = new URL(href, location.origin);
              if (window.next?.router?.push) window.next.router.push(u.pathname + u.search);
              else location.assign(href);
            } catch (e) { location.href = href; }
          }, url).catch(() => mainPage.goto(url).catch(() => {}));
        }
      } catch (e) { /* ignore */ }
      return;
    }
    wire(page);
  });
  wire(mainPage);
  ctx.pages().filter((p) => p !== mainPage).forEach((p) => {
    if (SITE_ARG === 'wellfound') p.close().catch(() => {});
    else wire(p);
  });

  await mainPage.goto(site.searches[0], { waitUntil: 'domcontentloaded', timeout: 60000 });
  // not logged in? every flow needs a session — bail with a clear message
  await mainPage.waitForTimeout(8000);
  const bodyText = await mainPage.evaluate('document.body.innerText.slice(0, 5000)').catch(() => '');
  if (/sign in|log in to continue|create an account|verify you are human/i.test(bodyText) && !/sign out/i.test(bodyText)) {
    log('WARNING: page looks logged-out or bot-checked. If runs keep finding 0 jobs, run: node auto-apply-runner.js ' + SITE_ARG + ' login');
  }
  if (RESTRICTED_RE.test(bodyText)) {
    log('STOP: Wellfound shows an account/application restriction. Not applying.');
    setCooldown(48, 'restriction banner on /jobs');
    await mainPage.screenshot({ path: path.join(__dirname, 'blocked-step-wellfound.png') }).catch(() => {});
    await ctx.close();
    return;
  }
  await mainPage.evaluate(injection).catch(() => {});

  // Supervisor: re-inject the search tab when idle, close finished form tabs,
  // rotate searches on inactivity, stop on target/time.
  while (submitted < TARGET && Date.now() < deadline && !stopReason) {
    await new Promise((r) => setTimeout(r, 45000));

    // Re-check page for restriction banners mid-run
    const bite = await mainPage.evaluate('document.body.innerText.slice(0, 4000)').catch(() => '');
    if (RESTRICTED_RE.test(bite)) {
      stopReason = 'account-restricted';
      setCooldown(48, 'restriction banner mid-run');
      log('STOP: restriction detected mid-run.');
      break;
    }

    const pages = ctx.pages();
    let anyBusy = false;
    for (const p of pages) {
      if (p === mainPage) {
        if (await isBusy(p)) anyBusy = true;
        continue;
      }
      // Wellfound: always keep a single tab
      if (SITE_ARG === 'wellfound') {
        await p.close().catch(() => {});
        continue;
      }
      if (await isBusy(p)) anyBusy = true;
      // finished smartapply/form tabs: close them so tabs don't pile up
      if (/smartapply|\/apply/.test(p.url()) && !(await isBusy(p))) {
        await p.close().catch(() => {});
      }
      // live mode: after submit the form tab returns to search — close that duplicate search tab
      if (site.injectOn(p.url()) && !/smartapply|\/apply/.test(p.url()) && !(await isBusy(p))) {
        await p.close().catch(() => {});
      }
    }

    if (!anyBusy) {
      if (Date.now() - lastActivity > IDLE_ROTATE_MS) {
        searchIdx++;
        if (searchIdx >= site.searches.length) { log('All searches exhausted for today.'); break; }
        log(`Rotating to next search: ${site.searches[searchIdx]}`);
        await mainPage.goto(site.searches[searchIdx], { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      } else if (SITE_ARG !== 'wellfound') {
        // Wellfound script loops itself; re-injecting here spawned parallel "Starting" runs
        await mainPage.evaluate(injection).catch(() => {});
      } else {
        // If the in-page loop died, revive once on the main tab only
        const busy = await isBusy(mainPage);
        if (!busy) await mainPage.evaluate(injection).catch(() => {});
      }
    }
  }

  log(`Finished: ${submitted}/${TARGET} applications ${LIVE ? 'submitted' : 'simulated (dry run)'}.`);
  await ctx.close();
})().catch((e) => { log('FATAL: ' + e.message.split('\n')[0]); process.exit(1); });
