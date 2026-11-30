const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// ------------------------- CONFIG -------------------------
const CONFIG = {
  // FIRST_PAGE_URL: 'https://www.naukri.com/fresher-entry-level-jobs-in-hyderabad-secunderabad?k=fresher%2C%20entry%20level&l=hyderabad&experience=0',
   FIRST_PAGE_URL: 'https://www.naukri.com/walkin-jobs',
  JOBS_PER_PAGE_FALLBACK: 20,
  CSV_FILE: path.join(__dirname, 'naukri_jobs_all.csv'),
  LEGACY_CSV_FILE: path.join(__dirname, 'naukri_jobs.csv'),
  CHECKPOINT_FILE: path.join(__dirname, 'naukri_checkpoint.json'),
  LOG_FILE: path.join(__dirname, 'scrape_log.txt'),
  RAW_JSON_DIR: path.join(__dirname, 'raw_pages'),
  SCREENSHOT_DIR: path.join(__dirname, 'screenshots'),
  CHROMIUM_EXECUTABLE_PATH: process.env.CHROMIUM_EXECUTABLE_PATH || undefined,
  NAV_TIMEOUT_MS: 60000,
  DETAIL_NAV_TIMEOUT_MS: 45000,
  DETAIL_API_TIMEOUT_MS: 45000,
  DETAIL_RETRIES_PER_JOB: 3,
  DETAIL_CONCURRENCY: Math.max(1, Number.parseInt(process.env.DESCRIPTION_CONCURRENCY, 10) || 20),
  DETAIL_RETRY_DELAY_MS: 1500,
  WAIT_AFTER_LOAD_MS: 2000,
  RETRIES_PER_PAGE: 3,
  DELAY_BETWEEN_PAGES_MS: 2000,
  GIT_BATCH_PAGES: 10,
  RESUME: process.env.RESUME !== 'false',
  MAX_PAGES: process.env.MAX_PAGES ? Number.parseInt(process.env.MAX_PAGES, 10) : null,
  MAX_RUNTIME_MS: Number.parseInt(process.env.MAX_RUNTIME_MINUTES, 10) > 0
    ? Number.parseInt(process.env.MAX_RUNTIME_MINUTES, 10) * 60 * 1000
    : null,
};

// ------------------------- CSV COLUMNS -------------------------

const CSV_COLUMNS = [
  'pageNumber',
  'jobId',
  'title',
  'companyName',
  'groupId',
  'companyId',
  'isTopGroup',
  'tagsAndSkills',
  'jobDescription',
  'location',
  'salaryLabel',
  'currency',
  'minimumSalary',
  'maximumSalary',
  'hideSalary',
  'variablePercentage',
  'minSalaryPerMonth',
  'maxSalaryPerMonth',
  'experienceText',
  'minimumExperience',
  'maximumExperience',
  'footerPlaceholderLabel',
  'createdDateISO',
  'createdDateRaw',
  'mode',
  'board',
  'vacancy',
  'jobType',
  'walkinJob',
  'walkin_contactName',
  'walkin_contactPhone',
  'walkin_dailyTiming',
  'walkin_venueAddress',
  'walkin_startDate',
  'walkin_endDate',
  'companyApplyJob',
  'companyApplyUrl',
  'applyRedirectUrl',
  'applyByTime',
  'jdURL',
  'staticUrl',
  'ambitionBoxUrl',
  'ambitionBoxReviewsCount',
  'ambitionBoxRating',
  'roleCategoryGid',
  'todaysJob',
  'jobAgentEligle',
  'consultant',
  'hiringFor',
  'hideClientName',
  'clientTitleString',
  'brandedJDTemplateId',
  'questionnaireIdPresent',
  'exclusive',
  'diversityTagText',
  'logoPath',
  'descriptionFromApi',
  'descriptionStatus',
  'descriptionAttempts',
  'pageScrapeStatus',
];

let OUTPUT_COLUMNS = [...CSV_COLUMNS];
const CSV_ROWS = new Map();

// ------------------------- HELPERS -------------------------

function ensureDirs() {
  fs.mkdirSync(CONFIG.RAW_JSON_DIR, { recursive: true });
  fs.mkdirSync(CONFIG.SCREENSHOT_DIR, { recursive: true });
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';

  let s = String(value);
  s = s.replace(/\r?\n/g, ' ').trim();

  if (/[",]/.test(s)) {
    s = '"' + s.replace(/"/g, '""') + '"';
  }

  return s;
}

function parseCsvRecord(line) {
  const fields = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted && char === '"' && line[index + 1] === '"') {
      field += '"';
      index++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ',' && !quoted) {
      fields.push(field);
      field = '';
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

function csvTextForRows(rows) {
  const lines = [OUTPUT_COLUMNS.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(OUTPUT_COLUMNS.map((column) => csvEscape(row[column])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function writeAllCsv() {
  const temp = `${CONFIG.CSV_FILE}.tmp`;
  fs.writeFileSync(temp, csvTextForRows(CSV_ROWS.values()), 'utf8');
  fs.renameSync(temp, CONFIG.CSV_FILE);
}

function loadCsvStore() {
  CSV_ROWS.clear();
  if (!fs.existsSync(CONFIG.CSV_FILE)) {
    OUTPUT_COLUMNS = [...CSV_COLUMNS];
    writeAllCsv();
    return;
  }

  const lines = fs.readFileSync(CONFIG.CSV_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
  const oldColumns = lines.length ? parseCsvRecord(lines.shift()) : [];
  OUTPUT_COLUMNS = [...oldColumns, ...CSV_COLUMNS.filter((column) => !oldColumns.includes(column))];

  for (const line of lines) {
    const values = parseCsvRecord(line);
    const row = Object.fromEntries(oldColumns.map((column, index) => [column, values[index] ?? '']));
    const identity = row.jobId ? String(row.jobId).trim() : identityForJob(row);
    if (identity) CSV_ROWS.set(identity, row);
  }

  if (OUTPUT_COLUMNS.length !== oldColumns.length) writeAllCsv();
}

function appendCsvRows(rows) {
  if (!rows.length) return;
  const lines = rows.map((row) => OUTPUT_COLUMNS.map((column) => csvEscape(row[column])).join(','));
  fs.appendFileSync(CONFIG.CSV_FILE, `${lines.join('\n')}\n`, 'utf8');
}

function upsertCsvRows(rows) {
  const addedRows = [];
  let updatedExistingRow = false;
  for (const row of rows) {
    const identity = row._identity || (row.jobId ? String(row.jobId).trim() : identityForJob(row));
    const existing = CSV_ROWS.get(identity);
    const merged = { ...(existing || {}), ...row };
    if (existing?.descriptionStatus === 'COMPLETED' && merged.descriptionStatus !== 'COMPLETED') {
      merged.descriptionFromApi = existing.descriptionFromApi;
      merged.descriptionStatus = existing.descriptionStatus;
      merged.descriptionAttempts = existing.descriptionAttempts;
    }
    delete merged._identity;
    const changed = !existing || OUTPUT_COLUMNS.some((column) => String(existing[column] ?? '') !== String(merged[column] ?? ''));
    if (existing && !changed) continue;
    CSV_ROWS.set(identity, merged);
    if (existing) updatedExistingRow = true;
    else addedRows.push(merged);
  }

  if (updatedExistingRow) writeAllCsv();
  else appendCsvRows(addedRows);
  return addedRows.length;
}

function logLine(message) {
  const stamp = new Date().toISOString();
  const line = `[${stamp}] ${message}`;

  console.log(line);

  fs.appendFileSync(
    CONFIG.LOG_FILE,
    line + '\n',
    'utf8'
  );
}

function findPlaceholder(placeholders, type) {
  if (!Array.isArray(placeholders)) return '';

  const found = placeholders.find((p) => p.type === type);

  return found ? found.label : '';
}

// ------------------------- JOB FLATTENING -------------------------

function flattenJob(job, pageNumber) {
  const salaryDetail = job.salaryDetail || {};
  const walkin = job.walkInDetail || {};
  const ambition = job.ambitionBoxData || {};
  const branded = job.brandedJD || {};

  let createdDateISO = '';

  if (job.createdDate) {
    try {
      createdDateISO = new Date(job.createdDate).toISOString();
    } catch (e) {
      createdDateISO = '';
    }
  }

  return {
    pageNumber,
    jobId: job.jobId || '',
    title: job.title || '',
    companyName: job.companyName || '',
    groupId: job.groupId || '',
    companyId: job.companyId || '',
    isTopGroup: job.isTopGroup ?? '',
    tagsAndSkills: job.tagsAndSkills || '',
    jobDescription: job.jobDescription || '',

    location: findPlaceholder(job.placeholders, 'location'),
    salaryLabel: findPlaceholder(job.placeholders, 'salary'),

    currency: job.currency || salaryDetail.currency || '',
    minimumSalary: salaryDetail.minimumSalary ?? '',
    maximumSalary: salaryDetail.maximumSalary ?? '',
    hideSalary: salaryDetail.hideSalary ?? '',
    variablePercentage: salaryDetail.variablePercentage ?? '',
    minSalaryPerMonth: salaryDetail.minSalaryPerMonth ?? '',
    maxSalaryPerMonth: salaryDetail.maxSalaryPerMonth ?? '',

    experienceText: job.experienceText || '',
    minimumExperience: job.minimumExperience || '',
    maximumExperience: job.maximumExperience || '',

    footerPlaceholderLabel: job.footerPlaceholderLabel || '',

    createdDateISO,
    createdDateRaw: job.createdDate || '',

    mode: job.mode || '',
    board: job.board || '',
    vacancy: job.vacancy ?? '',
    jobType: job.jobType || '',

    walkinJob: job.walkinJob ?? '',
    walkin_contactName: walkin.contactName || '',
    walkin_contactPhone: walkin.contactPhone || '',
    walkin_dailyTiming: walkin.dailyTiming || '',
    walkin_venueAddress: walkin.venueAddress || '',
    walkin_startDate: walkin.walkinStartDate || '',
    walkin_endDate: walkin.walkinEndDate || '',

    companyApplyJob: job.companyApplyJob ?? '',
    companyApplyUrl: job.companyApplyUrl || '',
    applyRedirectUrl: job.applyRedirectUrl || '',
    applyByTime: job.applyByTime || '',

    jdURL: job.jdURL
      ? `https://www.naukri.com${job.jdURL}`
      : '',

    staticUrl: job.staticUrl || '',

    ambitionBoxUrl: ambition.Url || '',
    ambitionBoxReviewsCount: ambition.ReviewsCount ?? '',
    ambitionBoxRating: ambition.AggregateRating || '',

    roleCategoryGid: job.roleCategoryGid || '',
    todaysJob: job.todaysJob ?? '',
    jobAgentEligle: job.jobAgentEligle ?? '',
    consultant: job.consultant ?? '',
    hiringFor: job.hiringFor || '',
    hideClientName: job.hideClientName ?? '',
    clientTitleString: job.clientTitleString || '',

    brandedJDTemplateId: branded.templateId ?? '',
    questionnaireIdPresent: job.questionnaireIdPresent ?? '',
    exclusive: job.exclusive ?? '',
    diversityTagText: job.diversityTagText || '',
    logoPath: job.logoPath || '',
  };
}

// ------------------------- BROWSER HELPERS -------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function identityForJob(job) {
  if (job.jobId !== undefined && job.jobId !== null && String(job.jobId).trim()) {
    return String(job.jobId).trim();
  }
  const canonicalUrl = String(job.jdURL || '').replace(/^https?:\/\/(?:www\.)?naukri\.com/i, '');
  return crypto.createHash('sha256').update([
    job.title || '', job.companyName || '', job.location || findPlaceholder(job.placeholders, 'location') || '',
    job.experienceText || '', canonicalUrl,
  ].join('|')).digest('hex');
}

function jobIdsFor(data) {
  return [...new Set((data.jobDetails || []).map(identityForJob))];
}

function pageFingerprint(data) {
  const identities = jobIdsFor(data).sort();
  return crypto.createHash('sha256').update(identities.join('|')).digest('hex');
}

function snapshotFor(data, pageNumber, url) {
  return {
    pageNumber,
    url,
    jobIds: jobIdsFor(data),
    jobTitles: [...new Set((data.jobDetails || []).map((job) => String(job.title || '').trim()).filter(Boolean))],
    fingerprint: pageFingerprint(data),
  };
}

function resolveTotalPagesFromData(data) {
  const totalJobs = Number(data?.noOfJobs || 0);
  const pageSize = data?.jobDetails?.length || CONFIG.JOBS_PER_PAGE_FALLBACK;
  return totalJobs ? Math.max(1, Math.ceil(totalJobs / pageSize)) : null;
}

function readCheckpoint() {
  if (!fs.existsSync(CONFIG.CHECKPOINT_FILE)) return null;
  try {
    const checkpoint = JSON.parse(fs.readFileSync(CONFIG.CHECKPOINT_FILE, 'utf8'));
    if (checkpoint.schemaVersion !== 1 || checkpoint.searchUrl !== CONFIG.FIRST_PAGE_URL ||
        !Number.isInteger(checkpoint.lastProcessedPage) || checkpoint.lastProcessedPage < 1 ||
        !Array.isArray(checkpoint.pageHistory) || checkpoint.pageHistory.length < checkpoint.lastProcessedPage ||
        !Array.isArray(checkpoint.processedJobIds)) {
      throw new Error('checkpoint is missing required fields or belongs to another search');
    }
    for (let index = 0; index < checkpoint.lastProcessedPage; index++) {
      const snapshot = checkpoint.pageHistory[index];
      if (!snapshot || snapshot.pageNumber !== index + 1 || !snapshot.fingerprint || !Array.isArray(snapshot.jobIds)) {
        throw new Error(`checkpoint page history is invalid at page ${index + 1}`);
      }
    }
    if (!fs.existsSync(CONFIG.CSV_FILE)) {
      throw new Error('checkpoint exists but the consolidated CSV is missing');
    }
    return checkpoint;
  } catch (err) {
    throw new Error(`Invalid checkpoint: ${err.message}. Set resume=false to start a fresh run.`);
  }
}

function writeCheckpoint(checkpoint) {
  const temp = `${CONFIG.CHECKPOINT_FILE}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, CONFIG.CHECKPOINT_FILE);
}

function migrateLegacyCsv() {
  if (!fs.existsSync(CONFIG.CSV_FILE) && fs.existsSync(CONFIG.LEGACY_CSV_FILE)) {
    fs.copyFileSync(CONFIG.LEGACY_CSV_FILE, CONFIG.CSV_FILE);
    logLine('Migrated existing naukri_jobs.csv into naukri_jobs_all.csv');
  }
}

function readCsvJobIds() {
  return new Set(CSV_ROWS.keys());
}

function isChallengeText(text) {
  return /captcha|access denied|unusual traffic|verify you are human|robot check/i.test(text || '');
}

async function inspectPage(page, pageNumber, apiData) {
  if (!apiData || !Array.isArray(apiData.jobDetails)) {
    throw new Error(`Page ${pageNumber} did not return a jobDetails array`);
  }
  if (apiData.jobDetails.length === 0) {
    throw new Error(`Page ${pageNumber} returned an empty job list`);
  }
  const bodyText = await page.locator('body').innerText({ timeout: 10000 }).catch(() => '');
  if (isChallengeText(bodyText)) {
    throw new Error('Naukri showed a CAPTCHA or access-denied challenge; stopping without bypassing it');
  }
  const titles = [...new Set(apiData.jobDetails.map((job) => String(job.title || '').trim()).filter(Boolean))].slice(0, 3);
  let visibleTitles = 0;
  for (const title of titles) {
    const count = await page.getByText(title, { exact: true }).count().catch(() => 0);
    if (count > 0) visibleTitles += 1;
  }
  if (visibleTitles === 0) throw new Error(`Page ${pageNumber} has API data, but no job title from it is visible in the rendered page`);
  const ids = jobIdsFor(apiData);
  if (ids.length === 0) throw new Error(`Page ${pageNumber} has no usable job IDs or fallback fingerprints`);
  logLine(`[PAGE ${pageNumber}] Rendered job titles matched API data: ${visibleTitles}/${titles.length}`);
  return snapshotFor(apiData, pageNumber, page.url());
}

async function waitForSearchResponse(page) {
  const response = await page.waitForResponse(
    (candidate) => candidate.url().includes('/jobapi/v3/search'),
    { timeout: CONFIG.NAV_TIMEOUT_MS }
  );
  if (response.status() !== 200) {
    throw new Error(`Naukri search API returned HTTP ${response.status()}: ${response.url()}`);
  }
  const data = await response.json();
  if (!Array.isArray(data.jobDetails)) {
    throw new Error('Naukri search API response did not contain a jobDetails array');
  }
  logLine(`[API] Captured ${data.jobDetails.length} jobs from browser navigation`);
  return data;
}

function jobDetailUrl(job) {
  const value = String(job.jdURL || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  return new URL(value, 'https://www.naukri.com').toString();
}

function jobIdForDetail(job, url) {
  if (job.jobId !== undefined && job.jobId !== null && String(job.jobId).trim()) return String(job.jobId).trim();
  const match = String(url || '').match(/-(\d{9,})(?:$|[?#])/);
  return match ? match[1] : '';
}

async function fetchJobDescription(context, job) {
  const url = jobDetailUrl(job);
  const jobId = jobIdForDetail(job, url);
  if (!url) return { descriptionFromApi: '', descriptionStatus: 'SKIPPED_NO_URL', descriptionAttempts: 0 };

  let emptyDescriptionSeen = false;
  let lastError = '';
  for (let attempt = 1; attempt <= CONFIG.DETAIL_RETRIES_PER_JOB; attempt++) {
    let detailPage;
    try {
      logLine(`[DESCRIPTION ${jobId || 'unknown'}] Attempt ${attempt}/${CONFIG.DETAIL_RETRIES_PER_JOB}`);
      detailPage = await context.newPage();
      const responsePromise = detailPage.waitForResponse(
        (response) => response.url().includes('/jobapi/v4/job/'),
        { timeout: CONFIG.DETAIL_API_TIMEOUT_MS }
      );
      responsePromise.catch(() => {});
      await detailPage.goto(url, { waitUntil: 'domcontentloaded', timeout: CONFIG.DETAIL_NAV_TIMEOUT_MS });
      const response = await responsePromise;
      if (response.status() !== 200) throw new Error(`Detail API returned HTTP ${response.status()}`);
      const payload = await response.json();
      const description = String(payload?.jobDetails?.description || '').trim();
      if (description) {
        logLine(`[DESCRIPTION ${jobId || 'unknown'}] Completed (${description.length} characters)`);
        return { descriptionFromApi: description, descriptionStatus: 'COMPLETED', descriptionAttempts: attempt };
      }
      emptyDescriptionSeen = true;
      lastError = 'Detail API returned an empty description';
      logLine(`[DESCRIPTION ${jobId || 'unknown'}] Attempt ${attempt} returned an empty description`);
    } catch (err) {
      lastError = err.message;
      logLine(`[DESCRIPTION ${jobId || 'unknown'}] Attempt ${attempt} failed: ${err.message}`);
    } finally {
      if (detailPage) await detailPage.close().catch(() => {});
    }
    if (attempt < CONFIG.DETAIL_RETRIES_PER_JOB) await sleep(CONFIG.DETAIL_RETRY_DELAY_MS);
  }

  const status = emptyDescriptionSeen ? 'EMPTY_DESCRIPTION' : 'FAILED';
  logLine(`[DESCRIPTION ${jobId || 'unknown'}] ${status} after ${CONFIG.DETAIL_RETRIES_PER_JOB} attempts: ${lastError}`);
  return { descriptionFromApi: '', descriptionStatus: status, descriptionAttempts: CONFIG.DETAIL_RETRIES_PER_JOB };
}

async function enrichPageRows(context, data, pageNumber) {
  const jobs = data.jobDetails;
  const results = new Array(jobs.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= jobs.length) return;
      const job = jobs[index];
      try {
        const baseRow = flattenJob(job, pageNumber);
        const identity = identityForJob(job);
        const existing = CSV_ROWS.get(identity);

        if (existing?.descriptionStatus === 'COMPLETED' && existing.descriptionFromApi) {
          results[index] = {
            status: 'fulfilled',
            value: {
              ...baseRow,
              descriptionFromApi: existing.descriptionFromApi,
              descriptionStatus: 'COMPLETED',
              descriptionAttempts: Number(existing.descriptionAttempts || 0),
              _identity: identity,
            },
          };
          continue;
        }

        const description = await fetchJobDescription(context, job);
        results[index] = { status: 'fulfilled', value: { ...baseRow, ...description, _identity: identity } };
      } catch (error) {
        results[index] = { status: 'rejected', reason: error, job, index };
      }
    }
  }

  const workerCount = Math.min(CONFIG.DETAIL_CONCURRENCY, jobs.length);
  await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));

  const rows = results.map((result, index) => {
    if (result?.status === 'fulfilled') return result.value || result;
    const job = result?.job || jobs[index];
    const reason = result?.reason;
    logLine(`[DESCRIPTION ${jobIdForDetail(job, jobDetailUrl(job)) || 'unknown'}] Unexpected worker error: ${reason?.message || reason || 'worker returned no result'}`);
    return {
      ...flattenJob(job, pageNumber),
      descriptionFromApi: '',
      descriptionStatus: 'FAILED',
      descriptionAttempts: 0,
      _identity: identityForJob(job),
    };
  });

  const completed = rows.filter((row) => row.descriptionStatus === 'COMPLETED').length;
  const unresolved = rows.length - completed;
  const pageScrapeStatus = unresolved === 0 ? 'TOTAL_SCRAPED' : 'PARTIAL_SCRAPED';
  for (const row of rows) row.pageScrapeStatus = pageScrapeStatus;
  logLine(`[PAGE ${pageNumber}] Description batch finished: ${completed}/${rows.length} complete, ${unresolved} partial; ${pageScrapeStatus}`);
  return rows;
}

async function loadFirstPage(page) {
  const responsePromise = waitForSearchResponse(page);
  responsePromise.catch(() => {});
  logLine('[PAGE 1] Opening the original search URL');
  await page.goto(CONFIG.FIRST_PAGE_URL, { waitUntil: 'domcontentloaded', timeout: CONFIG.NAV_TIMEOUT_MS });
  const data = await responsePromise;
  await sleep(CONFIG.WAIT_AFTER_LOAD_MS);
  await inspectPage(page, 1, data);
  return data;
}

async function captureFailure(page, pageNumber, reason) {
  const safeReason = String(reason).replace(/[\r\n]+/g, ' ').slice(0, 300);
  const filename = `failure-page-${pageNumber}-${Date.now()}.png`;
  const fullPath = path.join(CONFIG.SCREENSHOT_DIR, filename);
  await page.screenshot({ path: fullPath, fullPage: true }).catch(() => {});
  logLine(`[ERROR] ${safeReason}; screenshot: ${filename}`);
}

async function goToNextPage(page, currentSnapshot, expectedSnapshot = null) {
  let lastError;
  for (let attempt = 1; attempt <= CONFIG.RETRIES_PER_PAGE; attempt++) {
    const next = page.getByRole('link', { name: /^Next$/i });
    const count = await next.count();
    if (!count) return { done: true };
    const enabled = await next.isEnabled().catch(() => false);
    const ariaDisabled = await next.getAttribute('aria-disabled').catch(() => null);
    if (!enabled || ariaDisabled === 'true') return { done: true };

    const previousUrl = page.url();
    try {
      logLine(`[PAGINATION] Page ${currentSnapshot.pageNumber}: clicking the rendered Next link (attempt ${attempt}/${CONFIG.RETRIES_PER_PAGE})`);
      await next.scrollIntoViewIfNeeded();
      const responsePromise = waitForSearchResponse(page);
      responsePromise.catch(() => {});
      await next.click({ timeout: 15000 });
      const data = await responsePromise;
      await sleep(CONFIG.WAIT_AFTER_LOAD_MS);
      const nextSnapshot = await inspectPage(page, currentSnapshot.pageNumber + 1, data);
      const newIds = nextSnapshot.jobIds.filter((id) => !currentSnapshot.jobIds.includes(id));
      if (nextSnapshot.fingerprint === currentSnapshot.fingerprint || newIds.length === 0) {
        throw new Error(`Page content did not change; new job IDs found: ${newIds.length}`);
      }
      if (expectedSnapshot && nextSnapshot.fingerprint !== expectedSnapshot.fingerprint) {
        throw new Error(`Resume validation failed at page ${nextSnapshot.pageNumber}: fingerprint differs from the checkpoint`);
      }
      logLine(`[PAGE ${nextSnapshot.pageNumber}] Transition validated; ${newIds.length} new job IDs; URL ${page.url()}`);
      return { done: false, data, snapshot: nextSnapshot };
    } catch (err) {
      lastError = err;
      const currentUrl = page.url();
      const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
      const previousTitlesStillVisible = currentSnapshot.jobTitles.filter((title) => bodyText.includes(title)).length;
      const stillShowsPreviousResults = previousTitlesStillVisible >= Math.min(3, currentSnapshot.jobTitles.length);
      if (currentUrl !== previousUrl || !stillShowsPreviousResults) {
        // Navigation or content changed, so never click again and risk skipping a page.
        throw new Error(`Page state changed but could not be validated: ${err.message}`);
      }
      logLine(`[PAGINATION] Page unchanged after attempt ${attempt}: ${err.message}`);
      if (attempt < CONFIG.RETRIES_PER_PAGE) await sleep(CONFIG.DELAY_BETWEEN_PAGES_MS);
    }
  }
  await captureFailure(page, currentSnapshot.pageNumber + 1, lastError?.message || 'Next button retry limit reached');
  throw new Error(`Could not validate the next page after ${CONFIG.RETRIES_PER_PAGE} attempts: ${lastError?.message || 'unknown error'}`);
}

function persistProgressToGit() {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const branch = process.env.GITHUB_REF_NAME;
  if (!branch) throw new Error('GITHUB_REF_NAME is missing; cannot persist scraper progress');
  const files = ['naukri_jobs_all.csv', 'naukri_checkpoint.json', 'scrape_log.txt'];
  const git = (args) => execFileSync('git', args, { cwd: __dirname, stdio: 'pipe' }).toString();
  git(['add', '--', ...files]);
  try {
    git(['diff', '--cached', '--quiet']);
    return;
  } catch (err) {
    if (err.status !== 1) throw err;
  }
  try {
    git(['config', 'user.name', 'github-actions[bot]']);
    git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
    git(['commit', '-m', `Scraper progress: page ${JSON.parse(fs.readFileSync(CONFIG.CHECKPOINT_FILE, 'utf8')).lastProcessedPage}`]);
    try {
      git(['push', 'origin', `HEAD:${branch}`]);
    } catch (pushError) {
      git(['fetch', 'origin', branch]);
      git(['rebase', '--autostash', 'FETCH_HEAD']);
      git(['push', 'origin', `HEAD:${branch}`]);
    }
    logLine('[GIT] Checkpoint and CSV progress committed and pushed');
  } catch (err) {
    throw new Error(`Could not persist page progress to GitHub: ${err.message}`);
  }
}

function savePage(data, rows, pageNumber, checkpoint, knownIds) {
  const rawPath = path.join(CONFIG.RAW_JSON_DIR, `page_${pageNumber}.json`);
  fs.writeFileSync(rawPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  const idsBefore = new Set(knownIds);
  const addedCount = upsertCsvRows(rows);
  for (const row of rows) knownIds.add(row._identity || String(row.jobId || '').trim());
  const snapshot = snapshotFor(data, pageNumber, checkpoint.currentUrl);
  checkpoint.pageHistory[pageNumber - 1] = snapshot;
  checkpoint.lastProcessedPage = pageNumber;
  checkpoint.lastPageFingerprint = snapshot.fingerprint;
  checkpoint.processedJobIds = [...knownIds];
  checkpoint.totalUniqueJobs = knownIds.size;
  checkpoint.lastSuccessfulAt = new Date().toISOString();
  checkpoint.status = 'in_progress';
  writeCheckpoint(checkpoint);
  const newIdentityCount = rows.filter((row) => !idsBefore.has(row._identity)).length;
  logLine(`[CSV] Saved page ${pageNumber}; ${newIdentityCount} new job rows, ${rows.length - newIdentityCount} existing rows updated or reused`);
  logLine(`[CHECKPOINT] Page ${pageNumber} saved with ${snapshot.jobIds.length} identities`);
  return addedCount;
}

async function runScrape() {
  ensureDirs();
  migrateLegacyCsv();
  loadCsvStore();

  let checkpoint = null;
  if (CONFIG.RESUME) {
    checkpoint = readCheckpoint();
    if (checkpoint?.status === 'completed') {
      const retryableRows = [...CSV_ROWS.values()].filter((row) =>
        !['COMPLETED', 'SKIPPED_NO_URL'].includes(String(row.descriptionStatus || '').toUpperCase())
      );
      if (retryableRows.length === 0) {
        logLine(`[RESUME] Previous run completed at page ${checkpoint.lastProcessedPage}; no pending descriptions to retry.`);
        return;
      }
      logLine(`[RESUME] Retrying descriptions for ${retryableRows.length} rows by traversing pages again.`);
      checkpoint = null;
    }
  } else {
    logLine('[START] resume=false: starting a fresh run and resetting the consolidated CSV/checkpoint');
    CSV_ROWS.clear();
    OUTPUT_COLUMNS = [...CSV_COLUMNS];
    fs.writeFileSync(CONFIG.CSV_FILE, `${CSV_COLUMNS.join(',')}\n`, 'utf8');
    if (fs.existsSync(CONFIG.CHECKPOINT_FILE)) fs.unlinkSync(CONFIG.CHECKPOINT_FILE);
    checkpoint = null;
  }

  const knownIds = new Set(readCsvJobIds());
  if (checkpoint) for (const id of checkpoint.processedJobIds) knownIds.add(String(id));
  let lastPublishedPage = checkpoint?.lastProcessedPage || 0;
  logLine(`[START] Starting Naukri scraper; resume=${Boolean(checkpoint)}; existing unique job IDs=${knownIds.size}`);

  const browser = await chromium.launch({
    headless: process.env.HEADLESS === 'true',
    executablePath: CONFIG.CHROMIUM_EXECUTABLE_PATH,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-setuid-sandbox'],
  });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 768 },
    locale: 'en-IN',
  });
  const page = await context.newPage();
  const runStart = Date.now();

  try {
    let data = await loadFirstPage(page);
    let currentSnapshot = await inspectPage(page, 1, data);
    logLine(`[PAGE 1] Loaded ${data.jobDetails.length} jobs; URL ${page.url()}`);

    if (checkpoint) {
      const expectedFirst = checkpoint.pageHistory[0];
      if (!expectedFirst || currentSnapshot.fingerprint !== expectedFirst.fingerprint) {
        throw new Error('Resume stopped safely: the first page no longer matches the saved checkpoint. Set resume=false to start a new run.');
      }
      for (let pageNumber = 2; pageNumber <= checkpoint.lastProcessedPage; pageNumber++) {
        const expected = checkpoint.pageHistory[pageNumber - 1];
        const transition = await goToNextPage(page, currentSnapshot, expected);
        if (transition.done) throw new Error(`Resume stopped safely: Next is unavailable before checkpoint page ${pageNumber}`);
        data = transition.data;
        currentSnapshot = transition.snapshot;
        logLine(`[RESUME] Sequentially verified checkpoint page ${pageNumber}/${checkpoint.lastProcessedPage}`);
      }
      logLine(`[RESUME] Reached saved page ${checkpoint.lastProcessedPage} through validated Next clicks; continuing at page ${checkpoint.lastProcessedPage + 1}`);
    } else {
      checkpoint = {
        schemaVersion: 1,
        searchUrl: CONFIG.FIRST_PAGE_URL,
        lastProcessedPage: 0,
        lastPageFingerprint: null,
        pageHistory: [],
        processedJobIds: [...knownIds],
        totalUniqueJobs: knownIds.size,
        lastSuccessfulAt: null,
        status: 'in_progress',
        csvFile: path.basename(CONFIG.CSV_FILE),
      };
      checkpoint.currentUrl = page.url();
      const pageRows = await enrichPageRows(context, data, 1);
      savePage(data, pageRows, 1, checkpoint, knownIds);
    }

    const totalPages = resolveTotalPagesFromData(data);
    let currentPage = currentSnapshot.pageNumber;
    while (true) {
      if (CONFIG.MAX_PAGES && currentPage >= CONFIG.MAX_PAGES) {
        logLine(`[STOP] MAX_PAGES=${CONFIG.MAX_PAGES} reached; checkpoint is ready to resume.`);
        break;
      }
      if (CONFIG.MAX_RUNTIME_MS && Date.now() - runStart >= CONFIG.MAX_RUNTIME_MS) {
        logLine(`[STOP] MAX_RUNTIME_MINUTES reached at page ${currentPage}; the last completed page is saved and ready to resume.`);
        break;
      }
      if (totalPages && currentPage >= totalPages) {
        checkpoint.status = 'completed';
        writeCheckpoint(checkpoint);
        logLine(`[DONE] Reached calculated final page ${totalPages}`);
        break;
      }
      const transition = await goToNextPage(page, currentSnapshot);
      if (transition.done) {
        checkpoint.status = 'completed';
        writeCheckpoint(checkpoint);
        logLine(`[DONE] Next button is disabled or unavailable on page ${currentPage}`);
        break;
      }
      if (currentPage - lastPublishedPage >= CONFIG.GIT_BATCH_PAGES) {
        persistProgressToGit();
        lastPublishedPage = currentPage;
      }
      currentPage += 1;
      data = transition.data;
      currentSnapshot = transition.snapshot;
      checkpoint.currentUrl = page.url();
      const pageRows = await enrichPageRows(context, data, currentPage);
      const newCount = savePage(data, pageRows, currentPage, checkpoint, knownIds);
      logLine(`[PAGE ${currentPage}] Saved ${newCount} new jobs; total unique jobs=${knownIds.size}`);
      await sleep(CONFIG.DELAY_BETWEEN_PAGES_MS);
    }
    logLine(`[DONE] Scrape status=${checkpoint.status}; last processed page=${checkpoint.lastProcessedPage}; unique jobs=${knownIds.size}`);
  } catch (err) {
    await captureFailure(page, checkpoint?.lastProcessedPage + 1 || 1, err.message);
    logLine(`[FATAL] ${err.message}`);
    process.exitCode = 1;
  } finally {
    await context.close();
    await browser.close();
  }
}

// ------------------------- ENTRY POINT -------------------------

runScrape().catch((err) => {
  logLine(`[FATAL] ${err.stack || err.message}`);
  process.exitCode = 1;
});
