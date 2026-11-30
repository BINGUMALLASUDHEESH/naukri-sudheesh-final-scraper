# Naukri Job and Description Scraper

This project scrapes the Naukri search in `index.js` with one Playwright Chromium browser, one context, and one reusable page. It opens the original search URL once. For every later page, it scrolls the rendered **Next** link into view and clicks it; it never constructs a page-specific URL or opens a new page for pagination.

The scraper listens for Naukri's search response caused by each browser navigation and uses the existing job flattening and CSV field mappings. For each listing page, it opens the job detail URLs in separate tabs, up to 20 at a time by default, and reads the description from the detail API. Each job gets up to three attempts. The workers finish and their tabs close before the scraper saves that page and moves on. Set `DESCRIPTION_CONCURRENCY` to change the number of concurrent detail tabs.

Before saving a listing page, it checks that the response contains jobs, checks for CAPTCHA/access-denied text, and confirms that job titles from the response are present in the rendered page. It compares job IDs (or a title/company/location/experience/URL fingerprint when an ID is absent) with the preceding page. A transition with no new identities stops safely and saves a screenshot.

## Local run

Install once, then run one of the package commands:

```powershell
npm ci
npx playwright install chromium
npm run scrape:sample
```

`npm run scrape:sample` starts fresh, opens a visible browser, and scrapes up to five pages. It resets the consolidated CSV and checkpoint, so save existing results first if you need them. `npm run scrape:all` resumes from a valid checkpoint or starts at page 1, and continues until Naukri disables/removes **Next** or indicates the final page. Local runs have no time limit. GitHub Actions sets a 330-minute graceful-stop budget and has a 340-minute job timeout; each completed page is saved to the CSV and checkpoint before the next page starts.

Outputs are written next to `index.js`:

- `naukri_jobs_all.csv` - consolidated CSV with the existing columns plus `descriptionFromApi`, `descriptionStatus`, `descriptionAttempts`, and `pageScrapeStatus`. Description fields are blank when all attempts fail. `pageScrapeStatus` is `TOTAL_SCRAPED` or `PARTIAL_SCRAPED` for the listing page.
- `naukri_checkpoint.json` — search URL, last saved page, per-page fingerprints and IDs, processed identities, timestamp, and status.
- `raw_pages/page_N.json` — original search API payload for each processed page.
- `scrape_log.txt` — progress and error log.
- `screenshots/` — screenshot captured after a page-transition or fatal error.

If `naukri_jobs.csv` exists and the consolidated CSV does not, it is copied to `naukri_jobs_all.csv` before the run. Existing CSV IDs are loaded to prevent duplicate rows.

## Resume and fresh runs

Resume is the default. The scraper opens the original URL, verifies page 1 against the checkpoint, then reaches the last saved page by clicking and validating each **Next** transition in order. It extracts from the following page. If the URL, page fingerprint, or page sequence no longer matches, it stops safely. If the checkpoint says the run completed, it does nothing.

To intentionally start over, set `RESUME=false` (or select **resume: false** in GitHub Actions). This resets the consolidated CSV and checkpoint. Do not choose this if you need the previous CSV results.

## GitHub Actions

The repository has exactly two workflows:

1. **Start Naukri Scraping** - manually run from Actions. Choose `resume=true` to continue or `resume=false` to start fresh, and set `max_pages=5` for a five-page test (`0` means all pages). It uses Node.js 20, installs Chromium and Linux dependencies, runs one scraper process, stops cleanly after about 330 minutes, and uploads logs/checkpoint/CSV/raw pages/screenshots even if scraping fails. The CSV and checkpoint are saved locally after each page. With Actions write permission enabled, Git publishes progress in batches of 10 newly processed pages, with one final push for any remaining progress. If the runner is abruptly terminated before the final step can run, resume uses the last pushed checkpoint.
2. **Cleanup CSV and TXT files** — the existing manual cleanup workflow, including folder selection and dry-run mode.

The scrape workflow prevents overlapping runs. Pagination stays sequential; only job detail requests within the current listing page run concurrently. The workflow defaults to 20 concurrent detail tabs, with no matrix or shard jobs. `node_modules` is not included in the project ZIP.

## Validation notes

The live search was opened and the visible **Next** link was clicked in one browser tab. Naukri navigated from the first page (jobs 1–20) to page 2 (jobs 21–40), with different rendered job titles. The browser accessibility view did not expose the API job IDs, so those IDs are verified in the scraper through the `/jobapi/v3/search` response that the real Next click triggers. Live execution and checkpoint resume tests should be run from a network that can access Naukri; a CAPTCHA or access denial is logged and not bypassed.
