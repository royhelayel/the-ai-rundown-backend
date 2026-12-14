import {TRIAL_DAY,readTrial,permitsTrial,claimTrial} from './generation-trial.js';
import {createEveningCheckpoints} from './evening-checkpoints.js';
import {createPaidAPIGuard} from './paid-api-guard.js';
import {audioRetentionPlan} from './tts-retention.js';
import {generationCosts} from './generation-costs.js';
import {normalizeCurrencyText} from './currency-speech.js';
import {createDailyIllustrations} from './daily-illustrations/service.js';
import {createIllustrationPilot} from './illustration-pilot/pilot.js';
import {createTerraFirstPass} from './remotion-compare/terra-first-pass.js';
import {createSonnetFirstPass} from './remotion-compare/sonnet-first-pass.js';
import {createHaikuRefinement} from './remotion-compare/haiku-refinement.js';
import {createDirectTest} from './remotion-compare/direct-test.js';
import {createDailyMotion} from './daily-motion/service.js';
import {storyEvidence} from './daily-motion/evidence.js';
import {createShortComparison} from './remotion-compare/short/experiment.js';
import {createComparisonRepair} from './remotion-compare/repair.js';
import {createRemotionComparison} from './remotion-compare/experiment.js';
import{createStagedPilot}from'./storyboard-pilot/staged-run.js';
import {createRepairV3} from './storyboard-pilot/repair-v3.js';
import { createWorldPilot } from './storyboard-pilot/run.js';
import { createStoryAnimations } from './story-animations.js';
import { createUsageWriter, createTrackedAnthropicFetch, addAnthropicUsage, searchUsageRow, readAllUsage, summarizeUsage, withUsageContext, currentUsageContext } from './usage-accounting.js';
import { registerAudioProgressRoutes } from './audio-progress.js';
import { SPOKEN_SUMMARY_STYLE } from './spoken-summary-style.js';
import { confineCoverageLinks } from './coverage-links.js';
import { readabilityText, headlineShare } from './article-text.js';
import { sigTokens, groupTokens, joinsStory } from './story-grouping.js';
import { parseAuditJSON, sentencesOf, validateRecap, attributionMap, provenRecapIssues, describeIssue, parseRecapLines, provenStoryFindings } from './recap-validation.js';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

dotenv.config({ override: true });

const app = express();
app.use(cors());
app.use(express.json());



// Constants
const DEFAULT_CATEGORIES = [
  'World News',
  'Technology',
  'Business',
  'Politics',
  'Sports',
  'Entertainment',
  'Science',
  'Health',
  'UAE',
  'KSA',
  'QAT',
  'LEB',
  // Subcategories — their own generation unit (own search + own digest), same as any
  // category above, not a filter on Technology/Sports. English-only for now: no entry
  // in ARABIC_CATEGORY_QUERIES, and generateAllNewsForTimeSlot's default category list
  // for language='ar' filters to categories that DO have one, so these are skipped
  // automatically on Arabic runs rather than falling through to a broken query.
  'AI',
  'Crypto',
  'Football',
  'Basketball',
];

const TIME_SLOTS = [
  { value: 'morning', label: 'Morning', time: '6 AM', cronTime: '0 6 * * *' },
  { value: 'evening', label: 'Evening', time: '6 PM', cronTime: '0 18 * * *' },
];


// === Authentication & Email Imports ===
import { createClient } from '@supabase/supabase-js';
import { TIER1_SOURCES, GOOGLE_SECTIONS, sourcesFor, mayFetchBody, sourceForUrl, isPaywalledDomain, worthReading, relatedCategories, belongsToChild, ourCategoriesFor, categoriesFromFeedUrl, TOPICAL_CATEGORIES, parentOf, childrenOf } from './tier1-sources.js';
import { Resend } from 'resend';

// === Initialize Supabase Admin Client ===
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Capture native transport once. All existing modules/SDKs resolve guarded fetch.
const paidAPIGuard=createPaidAPIGuard({fetchImpl:globalThis.fetch.bind(globalThis),
 storageHost:new URL(process.env.SUPABASE_URL).hostname,
 control:async()=>{
   if(process.env.PAID_API_ENABLED!=='true')return false; // Separate server-side kill switch; cannot be enabled by a public UI request.
   const {data,error}=await supabaseAdmin.from('app_settings').select('value').eq('key','generation_enabled').maybeSingle();
   if(error||!(data?.value===true||data?.value?.enabled===true))return false;
   const trial=await readTrial(supabaseAdmin);
   return trial?permitsTrial(trial,currentUsageContext()):true;
 },
 healthy:async()=>{
   const {error:readError}=await supabaseAdmin.from('api_usage').select('id').limit(1);
   if(readError)throw Error('Paid API blocked: accounting unavailable');
   const {error:writeError}=await supabaseAdmin.from('app_settings').upsert({key:'paid_api_health',value:{checked_at:new Date().toISOString()},updated_at:new Date().toISOString()});
   if(writeError)throw Error('Paid API blocked: database not writable');
   const {error:storageError}=await supabaseAdmin.storage.listBuckets();
   if(storageError)throw Error('Paid API blocked: file storage unavailable');
 }
});
globalThis.fetch=paidAPIGuard.fetch;

// === Initialize Resend ===
const resend = new Resend(process.env.RESEND_API_KEY);

console.log('✓ Supabase Admin Client Initialized');
console.log('✓ Resend Email Service Initialized');



// Function to get today's date in YYYY-MM-DD format (UAE timezone)
// Uses Intl API directly to avoid the new Date(localeString).toISOString() timezone bug
function getTodayDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
}

function markdownToEmailHtml(content) {
  const getDomain = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };

  // 1. Split sources section
  const sourcesIdx = content.search(/^#{1,3} (?:\[)?Sources(?:\]|\()?/im);
  const beforeSources = sourcesIdx > -1 ? content.slice(0, sourcesIdx).trim() : content.trim();
  const sourcesSection = sourcesIdx > -1 ? content.slice(sourcesIdx) : '';
  const sourceLinks = [...sourcesSection.matchAll(/[-*\d.]\s*\[([^\]]+)\]\(([^)\s]+)\)/g)]
    .map(m => ({ title: m[1], url: m[2] }))
    .filter((s, i, arr) => arr.findIndex(x => x.url === s.url) === i);

  // 2. Extract top note (italic disclaimer before first ## heading)
  const firstHeadingIdx = beforeSources.search(/^#{1,3} /m);
  const topNote = firstHeadingIdx > 0 ? beforeSources.slice(0, firstHeadingIdx).trim() : '';
  const mainContent = firstHeadingIdx > 0 ? beforeSources.slice(firstHeadingIdx).trim() : beforeSources;

  // 3. Normalize headings — strip any embedded URL so headlines are always plain text
  const normalizeHeading = (line) => {
    const m = line.match(/^(#{1,3} )(.+)$/);
    if (!m) return line;
    const [, hashes, text] = m;
    // ## [Title](URL) → ## Title
    const linkedMatch = text.match(/^\[(.+?)\]\(https?:\/\/[^)]+\)\s*$/);
    if (linkedMatch) return `${hashes}${linkedMatch[1]}`;
    // Strip bare URL anywhere in heading
    const stripped = text.replace(/(https?:\/\/[^\s)]+)/g, '').replace(/[()[\]]/g, '').replace(/\s+/g, ' ').trim();
    return `${hashes}${stripped || text}`;
  };

  const processedLines = mainContent
    .split('\n')
    .reduce((acc, line) => {
      const trimmed = line.trim();
      // Merge bare URL lines onto preceding heading (backward compat)
      if (/^https?:\/\/\S+$/.test(trimmed) && acc.length > 0) {
        const prev = acc[acc.length - 1];
        const m = prev.match(/^(#{1,3} )(.+)$/);
        if (m && !m[2].includes('](')) { acc[acc.length - 1] = `${m[1]}[${m[2].trim()}](${trimmed})`; return acc; }
      }
      acc.push(/^#{1,3} /.test(line) ? normalizeHeading(line) : line);
      return acc;
    }, [])
    .join('\n')
    .replace(/^https?:\/\/\S+$/gm, '');

  // 4. Split into per-story chunks and build URL → story-index map
  //    (same approach as the website's urlToStoryIdx)
  const chunks = [];
  const urlToStoryIdx = {};
  let cur = null;
  processedLines.split('\n').forEach(line => {
    if (/^#{1,3} /.test(line)) {
      if (cur) chunks.push(cur);
      cur = { heading: line.replace(/^#{1,3} /, '').trim(), lines: [], idx: chunks.length };
    } else if (cur) {
      cur.lines.push(line);
    }
    // Record every URL in this line against the current story index
    [...line.matchAll(/\((https?:\/\/[^)\s]+)\)/g)].forEach(([, url]) => {
      if (urlToStoryIdx[url] === undefined && cur) urlToStoryIdx[url] = cur.idx ?? chunks.length;
    });
  });
  if (cur) chunks.push(cur);

  // 5. Render a single body line into HTML
  const renderBodyLine = (line) => {
    if (!line.trim()) return '';
    // Coverage — extract URLs for story mapping but don't render the line itself
    if (/^\*\*Coverage:\*\*/.test(line)) return '';
    // "Perspectives differ" and "Why this matters" are not part of a story any more (Roy,
    // 2026-10-15); older digests that still carry them show neither.
    if (/^\*\*(Perspectives differ|Why this matters):\*\*/.test(line)) return '';
    // Bullet point — left-border style matching website
    const bulletMatch = line.match(/^[-*] (.+)$/);
    if (bulletMatch) {
      const text = bulletMatch[1].replace(/\*\*(.+?)\*\*/g, '<strong style="font-weight:700;color:#111827;">$1</strong>');
      return `<div style="margin:4px 0;padding-left:9px;border-left:2px solid #e5e7eb;color:#374151;font-size:13px;line-height:1.5;">${text}</div>`;
    }
    // Italic lines
    if (/^_.*_$/.test(line.trim())) {
      return `<div style="font-size:12px;color:#9ca3af;font-style:italic;margin:4px 0;">${line.trim().replace(/^_+|_+$/g, '')}</div>`;
    }
    return '';
  };

  // Helper: render source cards for a given list of sources (2-column table for email clients)
  const renderSourceCards = (sources) => {
    if (!sources.length) return '';
    const rows = [];
    for (let i = 0; i < sources.length; i += 2) {
      const pair = [sources[i], sources[i + 1]].filter(Boolean);
      const cells = pair.map(s => {
        const domain = getDomain(s.url);
        return `<td width="50%" style="padding:3px;vertical-align:top;">
          <a href="${s.url}" target="_blank" rel="noopener noreferrer" style="display:block;padding:8px 10px;background:white;border:1px solid #e8e8ee;border-radius:10px;text-decoration:none;">
            <div style="display:flex;align-items:center;gap:5px;margin-bottom:5px;">
              <img src="https://www.google.com/s2/favicons?domain=${domain}&sz=32" width="11" height="11" style="border-radius:2px;opacity:0.85;vertical-align:middle;" />
              <span style="font-size:9px;font-weight:700;color:#9ca3af;text-transform:uppercase;letter-spacing:0.04em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">${domain}</span>
              <span style="font-size:9px;color:#c4c9d4;">↗</span>
            </div>
            <div style="font-size:12px;font-weight:600;color:#1e293b;line-height:1.35;">${s.title}</div>
          </a>
        </td>`;
      }).join('');
      rows.push(`<tr>${cells}</tr>`);
    }
    return `<div style="margin-top:10px;"><table width="100%" cellpadding="0" cellspacing="0" border="0">${rows.join('')}</table></div>`;
  };

  // 6. Render all story cards — each with its own per-story source cards below (matches website)
  const storiesHtml = chunks.map(chunk => {
    const bodyHtml = chunk.lines.map(renderBodyLine).filter(Boolean).join('');
    const storySources = sourceLinks.filter(s => urlToStoryIdx[s.url] === chunk.idx);
    const storySourcesHtml = renderSourceCards(storySources);
    return `<div style="background:#fafafa;border:1px solid #f0f0f0;border-radius:12px;padding:16px 20px;margin-bottom:12px;">
      <div style="font-size:15px;font-weight:800;color:#111827;line-height:1.3;margin-bottom:8px;">${chunk.heading}</div>
      ${bodyHtml}${storySourcesHtml}
    </div>`;
  }).join('');

  // 7. Top note
  const topNoteHtml = topNote
    ? `<p style="font-style:italic;color:#9ca3af;font-size:12px;margin:0 0 14px;line-height:1.5;">${topNote.replace(/^_+|_+$/g, '').replace(/\*\*(.+?)\*\*/g, '<strong style="color:#6b7280;font-weight:700;">$1</strong>')}</p>`
    : '';

  return topNoteHtml + storiesHtml;
}

// Function to generate news using Claude API (with retry on 429)
// Map broad category names to richer search queries that surface fresh results
const CATEGORY_SEARCH_QUERIES = {
  'Technology':    'latest technology news AI Apple Google Meta Microsoft startups gadgets announcements',
  'Business':      'latest business markets economy finance stocks corporate earnings news',
  'Politics':      'latest politics news US UK Europe government elections parliament congress policy',
  'Sports':        'latest sports results scores transfers breaking news football basketball tennis',
  'Entertainment': 'latest entertainment movies music celebrity film television streaming news',
  'Science':       'latest science research discoveries space climate environment health news',
  'Health':        'latest health medicine medical research treatment disease wellness news',
  'World News':    'top breaking world news today US UK Europe Middle East Asia major stories',
  'UAE':           'UAE Dubai Abu Dhabi news today',
  'KSA':           'Saudi Arabia Riyadh news today',
  'QAT':           'Qatar Doha news today',
  'LEB':           'Lebanon Beirut news today',
  'AI':            'latest artificial intelligence news OpenAI Anthropic Google DeepMind Meta models research funding launches',
  'Crypto':        'latest cryptocurrency news bitcoin ethereum blockchain crypto market regulation',
  'Football':      'latest football soccer news Premier League Champions League La Liga transfers results',
  'Basketball':    'latest NBA basketball news games results trades playoffs',
};

// Arabic search queries — pure Arabic terms for each category, used when language='ar'.
// These replace the English CATEGORY_SEARCH_QUERIES so Serper fetches Arabic-language articles.
const ARABIC_CATEGORY_QUERIES = {
  'World News':    'أبرز أخبار العالم السياسة الاقتصاد الأمن اليوم عاجل',
  'Technology':    'أخبار التكنولوجيا والذكاء الاصطناعي والتقنية والابتكار',
  'Business':      'أخبار الاقتصاد والأسواق المالية والاستثمار والأعمال',
  'Politics':      'أخبار السياسة الدولية والدبلوماسية والمفاوضات والحكومات',
  'Sports':        'أخبار الرياضة والكرة والبطولات والنتائج',
  'Entertainment': 'أخبار الفن والترفيه والسينما والموسيقى والمشاهير',
  'Science':       'أخبار العلوم والفضاء والاكتشافات والتكنولوجيا الحيوية',
  'Health':        'أخبار الصحة والطب والأبحاث الطبية والأوبئة',
  // Regional: city names + political, diplomatic, economic, security — same breadth as LEB
  'UAE':           'أخبار الإمارات السياسة الاقتصاد الدبلوماسية دبي أبوظبي اليوم',
  'KSA':           'أخبار السعودية السياسة الاقتصاد الدبلوماسية الأمن الرياض اليوم',
  'QAT':           'أخبار قطر السياسة الاقتصاد الدبلوماسية الدوحة اليوم',
  'LEB':           'أخبار لبنان السياسة الدبلوماسية الاقتصاد الأمن اليوم',
};

async function generateEmbedding(text) {
  try {
    const res = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.VOYAGE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: [text], model: 'voyage-3-lite' })
    });
    if (!res.ok) return null;
    const data = await res.json();
    await trackVoyageUsage(data);
    return data.data?.[0]?.embedding || null;
  } catch { return null; }
}

// Regional categories: always use gl='us' so Serper hits Google's main English index.
// Country-specific gl codes (ae/sa/qa/lb) route to sparse regional indexes that return
// unrelated content. The country name in the query is enough to surface local news.
const REGIONAL_CATEGORIES_SET = new Set(['UAE', 'KSA', 'QAT', 'LEB']);

// ── Article freshness ────────────────────────────────────────────────────────
// Serper labels every result with its age — "3 hours ago", "4 months ago" — and until now
// nothing read it, because the date pin was believed to handle freshness upstream. It does
// not: Google's cdr filter matches on when it last CRAWLED a page, not when the page was
// published. Evergreen explainers get re-crawled whenever current coverage links to them, so
// on 2026-09-11 a World News pool pinned to Sep 10–11 contained eight articles from May —
// Reuters, NYT and Al Jazeera pieces on Ukraine and Iran, ranked 13th to 42nd, displacing
// fresher coverage of that day's actual top story.
//
// This is the second time this filter has existed. It was added on 14 May and removed eight
// minutes later as "redundant — date pinning handles it", which was wrong for the reason
// above. It stayed out because a strict window was starving the sparse regional categories:
// LEB and QAT were coming back with 0–2 articles. That has since been fixed a better way —
// the site:-targeted regional queries and the RSS feeds — so on the run that prompted this,
// regional pools were LEB 49, QAT 46, KSA 39, and the filter removes nothing from any of
// them. It removes 8 articles from one category out of sixteen.
//
// No "fall back to unfiltered if nothing survives" escape. That pattern is what hid this bug,
// the Killeen Daily Herald attribution and the mobile/desktop settings desync: all three
// failed quietly and were found months later. A category that filters down to nothing should
// be loud.
const MAX_ARTICLE_AGE_DAYS = 2;   // the pin covers day-1..day, so 2 days is the same window
function isArticleFresh(dateStr) {
  if (!dateStr) return true;                       // unlabelled — keep, the pin is still first line
  const d = String(dateStr).toLowerCase().trim();
  if (/\b(minute|hour)s?\s+ago/.test(d)) return true;
  const days = d.match(/(\d+)\s*days?\s+ago/);
  if (days) return parseInt(days[1], 10) <= MAX_ARTICLE_AGE_DAYS;
  if (/\b(week|month|year)s?\s+ago/.test(d)) return false;
  const parsed = new Date(dateStr);                // absolute date, e.g. "Sep 10, 2026"
  if (isNaN(parsed.getTime())) return true;        // unparseable — keep rather than guess
  return (Date.now() - parsed.getTime()) < (MAX_ARTICLE_AGE_DAYS + 1) * 86400000;
}

// ── Serper spending ───────────────────────────────────────────────────────────
// Serper is paid per request, and two things were spending it unseen: finding the real link for
// every Google News story we tried to open — around a hundred a category — and the scheduled runs
// that kept doing that every day while they failed for lack of Anthropic credit. Each category now
// gets a fixed number of lookups, spent on the highest-ranked stories first, and once Serper says
// the account is empty we stop asking for a while instead of sending hundreds of doomed requests.
const SERPER_BUDGET_PER_CATEGORY = 30;
const SERPER_EMPTY_PAUSE_MS = 15 * 60 * 1000;
let serperBudget = { used: 0, skipped: 0 };
let serperEmptyUntil = 0;
const resetSerperBudget = () => { serperBudget = { used: 0, skipped: 0 }; };
function takeSerperLookup() {
  if (Date.now() < serperEmptyUntil || serperBudget.used >= SERPER_BUDGET_PER_CATEGORY) { serperBudget.skipped++; return false; }
  serperBudget.used++;
  return true;
}
function noteSerperFailure(status, body) {
  if (status === 400 && /not enough credits/i.test(body || '')) {
    if (Date.now() >= serperEmptyUntil) console.warn('⚠️  Serper says the account has no credits — pausing Serper lookups for 15 minutes');
    serperEmptyUntil = Date.now() + SERPER_EMPTY_PAUSE_MS;
  }
}

async function serperSearch(query, num = 10, day = null, gl = 'us', hl = 'en') {
  // Build day-pinned tbs: cover the target day plus the day before, so articles published
  // that day and any pieces filed just before midnight are both included.
  let tbs = 'qdr:2d'; // fallback when no day is provided
  if (day) {
    const d  = new Date(day + 'T12:00:00Z');
    const d1 = new Date(d); d1.setUTCDate(d1.getUTCDate() - 1);
    const fmt = x => `${String(x.getUTCMonth()+1).padStart(2,'0')}/${String(x.getUTCDate()).padStart(2,'0')}/${x.getUTCFullYear()}`;
    tbs = `cdr:1,cd_min:${fmt(d1)},cd_max:${fmt(d)}`;
  }
  if (!takeSerperLookup()) {
    lastSerperError = Date.now() < serperEmptyUntil ? 'skipped — the Serper account has no credits' : `skipped — this category's ${SERPER_BUDGET_PER_CATEGORY}-lookup budget is spent`;
    return { news: [] };
  }
  const res = await fetch('https://google.serper.dev/news', {
    method: 'POST',
    headers: { 'X-API-KEY': process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, num, gl, hl, tbs })
  });
  if (!res.ok) {
    // Keep Serper's own words. "HTTP 400" alone looked like a bad query; the body says whether
    // it is a bad query, a bad key or an empty account, and those need different people.
    const body = (await res.text().catch(() => '')).slice(0, 200);
    noteSerperFailure(res.status, body);
    lastSerperError = `HTTP ${res.status}${body ? ` — ${body}` : ''}`;
    console.warn(`⚠️  Serper non-OK for "${query}": ${lastSerperError}`);
    return { news: [] };
  }
  await trackUsage(searchUsageRow());
  lastSerperError = null;
  return res.json();
}
let lastSerperError = null;

// Tier-1 news outlets — articles from these domains are sorted to the top of the
// context so Claude prioritises major stories over niche/low-authority sources.
const TIER1_DOMAINS = new Set([
  'reuters.com', 'apnews.com', 'bbc.com', 'bbc.co.uk',
  'nytimes.com', 'cnn.com', 'theguardian.com', 'washingtonpost.com',
  'wsj.com', 'bloomberg.com', 'ft.com', 'economist.com',
  'nbcnews.com', 'abcnews.go.com', 'cbsnews.com', 'npr.org',
  'politico.com', 'axios.com', 'theatlantic.com', 'time.com',
  'forbes.com', 'businessinsider.com', 'techcrunch.com', 'wired.com',
  'arstechnica.com', 'theverge.com', 'engadget.com',
  'espn.com', 'skysports.com', 'bbc.com/sport',
  'sciencenews.org', 'nature.com', 'scientificamerican.com',
  'healthline.com', 'webmd.com', 'statnews.com',
  'variety.com', 'hollywoodreporter.com', 'deadline.com',
  'aljazeera.com', 'dw.com', 'france24.com',
  // Pan-Arab
  'alarabiya.net', 'skynewsarabia.com', 'rt.com/arabic',
  // Regional — Gulf & Levant (English)
  'khaleejtimes.com', 'gulfnews.com', 'thenationalnews.com', 'arabianbusiness.com',
  'arabnews.com', 'saudigazette.com.sa', 'argaam.com',
  'gulf-times.com', 'thepeninsulaqatar.com',
  'dailystar.com.lb', 'lorientlejour.com', 'naharnet.com',
  // Regional — Gulf & Levant (Arabic)
  'al-akhbar.com', 'annahar.com', 'lbci.com.lb', 'lbcgroup.tv', 'mtv.com.lb', 'nna-leb.gov.lb',
  'albayan.ae', 'alkhaleej.ae', 'emaratalyoum.com', 'wam.ae',
  'alyaum.com', 'okaz.com.sa', 'sabq.org', 'aleqt.com',
  'al-sharq.com', 'peninsulaqatar.com',
  // National news agencies
  'spa.gov.sa', 'qna.org.qa',
]);

function isGoogleRedirect(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host === 'google.com' || host.startsWith('news.google.');
  } catch { return false; }
}

// Strips punctuation, "the", "news", and TLDs so "AP News" and OUTLET_NAMES' "AP" (or
// "Sky Sports" and a derived "Skysports") normalize to the same token. Needed because every
// search result now arrives via a Google News redirect (see isGoogleRedirect below) — the
// true publisher domain is hidden inside the redirect, so cleanOutletName can never resolve
// it through OUTLET_NAMES and just keeps whatever label Google itself shows, which routinely
// differs from this file's own display strings for the same outlet.
function normalizeOutletName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/\.(com|net|org|ae|sa|qa|lb|tr)\b/g, '')
    .replace(/\bnews\b/g, '')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]/g, '');
}

// Normalized display names for every TIER1_DOMAINS entry — OUTLET_NAMES' string where one
// exists, else a name derived straight from the domain. Built from TIER1_DOMAINS rather than
// OUTLET_NAMES: a lot of tier-1 domains (techcrunch.com, espn.com, forbes.com, theverge.com…)
// have no OUTLET_NAMES entry at all, so building this set from OUTLET_NAMES alone silently
// excluded them from ever matching. Built lazily; used only when the URL is a Google redirect.
let _tier1NormalizedNames = null;
function tier1DisplayNames() {
  if (!_tier1NormalizedNames) {
    _tier1NormalizedNames = new Set(
      [...TIER1_DOMAINS]
        .map(domain => normalizeOutletName(OUTLET_NAMES[domain] || deriveOutletName(domain)))
        .filter(Boolean)
    );
  }
  return _tier1NormalizedNames;
}

// sourceName is optional; only consulted when the URL is a Google News redirect so that
// tier-1 outlets whose links arrive as google.com/goto?url=… are not misclassified.
function isTier1(url, sourceName = '') {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (TIER1_DOMAINS.has(host) || [...TIER1_DOMAINS].some(d => host.endsWith('.' + d))) return true;
  } catch {}
  if (sourceName && isGoogleRedirect(url)) {
    return tier1DisplayNames().has(normalizeOutletName(sourceName));
  }
  return false;
}

// ── Regional local-source layer ──────────────────────────────────────────────
// Used ONLY for regional categories (UAE/KSA/QAT/LEB) to rank local coverage
// above international coverage. These domains stay in TIER1_DOMAINS as well, so
// non-regional categories still treat them (and Al Jazeera) as international tier-1.
const NATIONAL_AGENCIES = {
  UAE: ['wam.ae'],
  KSA: ['spa.gov.sa'],
  QAT: ['qna.org.qa'],
  LEB: ['nna-leb.gov.lb'],
};
// Local tier-1 outlets per region. An outlet counts as local regardless of the
// language it publishes in — the per-article language gate (titleIsArabic) keeps
// Arabic articles out of the English feed, so a bilingual outlet's ENGLISH pieces
// (e.g. Al Akhbar's english.al-akhbar.com) still get full local priority.
//   `en`  — English-edition domains, used to site:-target the English run.
//   `all` — every local domain (any language), used for is-local classification.
const LOCAL_TIER1 = {
  UAE: {
    en:  ['thenationalnews.com', 'thenational.ae', 'gulfnews.com', 'khaleejtimes.com', 'arabianbusiness.com'],
    all: ['thenationalnews.com', 'thenational.ae', 'gulfnews.com', 'khaleejtimes.com', 'arabianbusiness.com', 'albayan.ae', 'alkhaleej.ae', 'emaratalyoum.com'],
  },
  KSA: {
    en:  ['arabnews.com', 'saudigazette.com.sa', 'english.alarabiya.net', 'english.aawsat.com'],
    all: ['arabnews.com', 'saudigazette.com.sa', 'alarabiya.net', 'aawsat.com', 'asharqalawsat.com', 'alyaum.com', 'okaz.com.sa', 'sabq.org', 'aleqt.com', 'argaam.com'],
  },
  QAT: {
    en:  ['gulf-times.com', 'thepeninsulaqatar.com', 'peninsulaqatar.com', 'dohanews.co', 'aljazeera.com'],
    all: ['gulf-times.com', 'thepeninsulaqatar.com', 'peninsulaqatar.com', 'dohanews.co', 'aljazeera.com', 'al-sharq.com'],
  },
  LEB: {
    // `en` = English-edition domains to site:-target (avoid French lorientlejour.com
    // and Arabic-serving en.annahar.com so non-English doesn't enter the English run).
    en:  ['today.lorientlejour.com', 'naharnet.com', 'dailystar.com.lb', 'english.al-akhbar.com'],
    all: ['today.lorientlejour.com', 'lorientlejour.com', 'naharnet.com', 'dailystar.com.lb', 'al-akhbar.com', 'english.al-akhbar.com', 'annahar.com', 'en.annahar.com', 'lbci.com.lb', 'lbcgroup.tv', 'mtv.com.lb'],
  },
};
// Human-readable region subject for the prompt's region-relevance gate.
const REGION_SUBJECT = { UAE: 'the UAE', KSA: 'Saudi Arabia', QAT: 'Qatar', LEB: 'Lebanon' };
// Outlet-name hints used to bias Serper queries toward local coverage (English regional).
const REGIONAL_QUERY_HINTS = {
  UAE: { agency: 'WAM Emirates News Agency', outlets: 'The National Gulf News Khaleej Times' },
  KSA: { agency: 'SPA Saudi Press Agency',   outlets: 'Arab News Al Arabiya Saudi Gazette' },
  QAT: { agency: 'QNA Qatar News Agency',    outlets: 'Gulf Times The Peninsula Al Jazeera' },
  LEB: { agency: 'NNA National News Agency', outlets: "L'Orient Today Naharnet Annahar" },
};

// Domain → clean English outlet name. Serper labels outlets inconsistently — sometimes
// in Arabic/Farsi script, sometimes as a raw domain — so we normalise every source to one
// consistent English display name keyed off its domain (language-independent).
const OUTLET_NAMES = {
  // Lebanon
  'nna-leb.gov.lb': 'NNA', 'naharnet.com': 'Naharnet', 'nowlebanon.com': 'NOW Lebanon',
  'lorientlejour.com': "L'Orient-Le Jour", 'today.lorientlejour.com': "L'Orient Today",
  'dailystar.com.lb': 'The Daily Star', 'al-akhbar.com': 'Al Akhbar', 'english.al-akhbar.com': 'Al Akhbar',
  'annahar.com': 'Annahar', 'en.annahar.com': 'Annahar', 'lbci.com.lb': 'LBCI', 'lbcgroup.tv': 'LBCI', 'mtv.com.lb': 'MTV Lebanon',
  // UAE
  'wam.ae': 'WAM', 'thenationalnews.com': 'The National', 'thenational.ae': 'The National', 'gulfnews.com': 'Gulf News',
  'khaleejtimes.com': 'Khaleej Times', 'arabianbusiness.com': 'Arabian Business', 'albayan.ae': 'Al Bayan',
  'alkhaleej.ae': 'Al Khaleej', 'emaratalyoum.com': 'Emarat Al Youm',
  // Saudi
  'spa.gov.sa': 'SPA', 'arabnews.com': 'Arab News', 'saudigazette.com.sa': 'Saudi Gazette',
  'aawsat.com': 'Asharq Al-Awsat', 'english.aawsat.com': 'Asharq Al-Awsat', 'asharqalawsat.com': 'Asharq Al-Awsat',
  'alyaum.com': 'Al Yaum', 'okaz.com.sa': 'Okaz', 'sabq.org': 'Sabq', 'aleqt.com': 'Al Eqtisadiah', 'argaam.com': 'Argaam',
  // Qatar
  'qna.org.qa': 'QNA', 'gulf-times.com': 'Gulf Times', 'thepeninsulaqatar.com': 'The Peninsula',
  'peninsulaqatar.com': 'The Peninsula', 'dohanews.co': 'Doha News', 'al-sharq.com': 'Al Sharq',
  // Pan-Arab / regional
  'aljazeera.com': 'Al Jazeera', 'alarabiya.net': 'Al Arabiya', 'english.alarabiya.net': 'Al Arabiya',
  'skynewsarabia.com': 'Sky News Arabia', 'anadoluagency.com': 'Anadolu Agency', 'aa.com.tr': 'Anadolu Agency',
  'iranintl.com': 'Iran International',
  // International tier-1
  'reuters.com': 'Reuters', 'apnews.com': 'AP', 'bbc.com': 'BBC', 'bbc.co.uk': 'BBC',
  'nytimes.com': 'The New York Times', 'cnn.com': 'CNN', 'theguardian.com': 'The Guardian',
  'washingtonpost.com': 'The Washington Post', 'wsj.com': 'The Wall Street Journal', 'bloomberg.com': 'Bloomberg',
  'ft.com': 'Financial Times', 'economist.com': 'The Economist', 'npr.org': 'NPR', 'politico.com': 'Politico',
  'axios.com': 'Axios', 'dw.com': 'DW', 'france24.com': 'France 24', 'time.com': 'Time',
};

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}
// Readable fallback when no map entry exists: title-case the domain's core label.
function deriveOutletName(domain) {
  if (!domain) return '';
  const core = domain.replace(/^(en|english|today|m|amp)\./, '').split('.').slice(0, -1).pop() || domain;
  return core.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
// Clean English outlet name for an article: prefer the domain map, then an already-English
// label, then a derived name. Never returns Arabic/Farsi script or a raw URL.
function cleanOutletName(source, url) {
  const domain = domainOf(url);
  for (const [d, name] of Object.entries(OUTLET_NAMES)) {
    if (domain === d || domain.endsWith('.' + d)) return name;
  }
  const s = (source || '').trim();
  if (s && !/[؀-ۿ]/.test(s) && !/^https?:/i.test(s) && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(s)) return s;
  return deriveOutletName(domain) || s || '';
}

function hostMatches(url, domains) {
  if (!domains || !domains.length) return false;
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return domains.some(d => host === d || host.endsWith('.' + d));
  } catch { return false; }
}
function isNationalAgency(url, region) { return hostMatches(url, NATIONAL_AGENCIES[region]); }
// English-edition local domains — used to site:-target the English run.
function localTier1En(region) { return LOCAL_TIER1[region]?.en || []; }
// Serper's own display labels for the local outlets, where they differ from what
// deriveOutletName() produces from the domain. Without these, "LBCI Lebanon" (Serper) never
// matches "lbci" (from lbci.com.lb) and one of Lebanon's most-carried broadcasters is scored
// as filler; likewise "ASHARQ AL-AWSAT English" against aawsat.com. Observed labels, taken
// from stored source_articles rather than guessed.
const LOCAL_DISPLAY_ALIASES = {
  UAE: ['The National', 'Gulf News', 'Khaleej Times', 'Arabian Business', 'WAM', 'Emirates 24|7', 'Al Bayan', 'Al Khaleej', 'Emarat Al Youm'],
  KSA: ['Arab News', 'Al Arabiya', 'Saudi Gazette', 'ASHARQ AL-AWSAT English', 'Asharq Al-Awsat', 'SPA', 'Saudi Press Agency', 'Okaz', 'Sabq', 'Argaam', 'Al Eqtisadiah'],
  QAT: ['Al Jazeera', 'QNA', 'Qatar news agency', 'Qatar News Agency', 'The Peninsula', 'Doha News', 'Gulf Times', 'Qatar Tribune', 'Al Sharq'],
  LEB: ["L'Orient Today", "L'Orient-Le Jour", 'Naharnet', 'The Daily Star', 'Al Akhbar', 'Annahar', 'An-Nahar', 'LBCI Lebanon', 'LBCI', 'MTV Lebanon', 'NNA', 'National News Agency'],
};

// Normalized local display names per region, built once. Same shape as tier1DisplayNames().
const _localNamesByRegion = {};
function localDisplayNames(region) {
  if (!_localNamesByRegion[region]) {
    const domains = [...(NATIONAL_AGENCIES[region] || []), ...(LOCAL_TIER1[region]?.all || [])];
    _localNamesByRegion[region] = new Set([
      ...domains.map(d => normalizeOutletName(OUTLET_NAMES[d] || deriveOutletName(d))),
      ...(LOCAL_DISPLAY_ALIASES[region] || []).map(normalizeOutletName),
    ].filter(Boolean));
  }
  return _localNamesByRegion[region];
}

// An outlet is "local" regardless of the language it publishes in.
//
// sourceName is optional and works exactly as it does in isTier1: consulted only when the URL
// is a Google News redirect, where the publisher's own domain is hidden inside the redirect
// and hostMatches can never see it. isTier1 was given this fallback and isLocalSource was
// not, which quietly disabled the whole local-first ranking for most of the pool — measured
// on a stored day, 36 of 53 Lebanon articles (68%) arrive as google.com redirects, so for
// two-thirds of the feed "is this a Lebanese outlet?" was answered no by construction. Local
// outlets then scored in the filler band, below international coverage they are meant to
// outrank, and the [LOCAL OUTLET] / [TOP LOCAL STORY] labels Claude prioritises on never
// appeared for them.
function isLocalSource(url, region, sourceName = '') {
  if (!region) return false;
  if (hostMatches(url, NATIONAL_AGENCIES[region]) || hostMatches(url, LOCAL_TIER1[region]?.all || [])) return true;
  if (sourceName && isGoogleRedirect(url)) {
    return localDisplayNames(region).has(normalizeOutletName(sourceName));
  }
  return false;
}
// True when a title is written in Arabic script (≥ 2 Arabic letters).
// Used to drop Arabic-language articles from the English feed.
function titleIsArabic(s) {
  return ((s || '').match(/[؀-ۿ]/g) || []).length >= 2;
}

// Auto-discover an outlet's RSS/Atom feed: read the homepage's
// <link rel="alternate" type="application/rss+xml"> tag, then fall back to
// common feed paths. Returns the absolute feed URL or null.
async function discoverRssFeed(siteDomainOrUrl) {
  if (!siteDomainOrUrl) return null;
  const base = siteDomainOrUrl.startsWith('http') ? siteDomainOrUrl : `https://${siteDomainOrUrl}`;
  const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; RadioNewsBot/1.0)' };
  const tryFetch = (u) => fetch(u, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(8000) });
  try {
    const r = await tryFetch(base);
    if (r.ok) {
      const html = await r.text();
      const tags = html.match(/<link[^>]+>/gi) || [];
      for (const tag of tags) {
        if (/type=["']application\/(?:rss|atom)\+xml["']/i.test(tag)) {
          const href = (tag.match(/href=["']([^"']+)["']/i) || [])[1];
          if (href) { try { return new URL(href, base).href; } catch {} }
        }
      }
    }
  } catch {}
  for (const p of ['/rss', '/feed', '/rss.xml', '/feed.xml', '/en/rss', '/en/feed']) {
    try {
      const u = new URL(p, base).href;
      const r = await tryFetch(u);
      if (r.ok) {
        const ct = r.headers.get('content-type') || '';
        const txt = (await r.text()).slice(0, 400);
        if (ct.includes('xml') || /<rss|<feed|<rdf/i.test(txt)) return u;
      }
    } catch {}
  }
  return null;
}

// ── Regional RSS feeds ───────────────────────────────────────────────────────
// English-edition feeds for local outlets whose fresh coverage Google indexes
// unreliably. Pulled directly so we get guaranteed-fresh items with REAL publish
// timestamps (so we can hard-filter to the last 24h). Discovered via audit-region.
const RSS_MAX_AGE_HOURS = 28; // keep only items published within this window
const REGIONAL_RSS = {
  LEB: [
    { name: 'Naharnet',    url: 'https://www.naharnet.com/tags/lebanon/en/feed.atom' },
    { name: 'NOW Lebanon', url: 'https://nowlebanon.com/feed/' },
    // Annahar excluded: its only feed (en.annahar.com/rss) serves Arabic, which
    // the language gate would drop — its English isn't available via RSS.
  ],
  // UAE / KSA / QAT / EGY / KWT / BHR / OMN / JOR added as each audit completes.
};

function decodeXmlEntities(s) {
  return (s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    // Hex too: page meta descriptions write a curly apostrophe as &#x2019;.
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ');
}

// Minimal RSS 2.0 / Atom parser — returns [{ title, link, date(Date|null), snippet }].
function parseRssFeed(xml) {
  const out = [];
  const blocks = xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  for (const b of blocks) {
    const pick = (tag) => {
      const m = b.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m ? decodeXmlEntities(m[1]).trim() : '';
    };
    const title = pick('title');
    let link = pick('link');
    if (!link || /^\s*$/.test(link)) {
      const m = b.match(/<link\b[^>]*href=["']([^"']+)["']/i);
      if (m) link = m[1];
    }
    const dateStr = pick('pubDate') || pick('published') || pick('updated') || pick('dc:date');
    const d = dateStr ? new Date(dateStr) : null;
    const snippet = (pick('description') || pick('summary') || pick('content'))
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    // The outlet's own filing, straight off the feed. Guardian tags a match report
    // <category>Football</category>; that is a better signal about the subject than anything
    // we can infer, and it costs one regex.
    const categories = [...b.matchAll(/<category\b[^>]*>([\s\S]*?)<\/category>/gi)]
      .map(m => decodeXmlEntities(m[1]).replace(/<[^>]+>/g, ' ').trim())
      .filter(Boolean).slice(0, 8);
    out.push({ title, link, date: (d && !isNaN(d)) ? d : null, snippet, categories });
  }
  return out;
}

// Fetch one feed and return fresh items (within maxAgeHours) shaped like Serper articles.
async function fetchRssItems(feed, maxAgeHours = RSS_MAX_AGE_HOURS) {
  try {
    const r = await fetch(feed.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RadioNewsBot/1.0)' },
      redirect: 'follow', signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return [];
    const items = parseRssFeed(await r.text());
    const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
    return items
      .filter(it => it.title && it.link)
      .filter(it => it.date && it.date.getTime() >= cutoff) // hard 24h-ish freshness
      .map(it => ({ title: it.title, link: it.link, source: feed.name, date: it.date.toISOString(), snippet: it.snippet }));
  } catch { return []; }
}

// ── Multi-outlet echo scoring ────────────────────────────────────────────────
// For each article, counts how many UNIQUE sources cover the same story,
// split into tier-1 vs non-tier-1 outlets.
// Two articles are considered "same story" if their titles share ≥ 2 significant words.
// Returns { tier1Count, totalCount } per article (tier1Count includes the article itself
// if it is from a tier-1 outlet; totalCount always ≥ 1).
const STOP_WORDS = new Set([
  'the','and','for','are','but','not','you','all','can','was','one','our','out',
  'day','get','has','him','his','how','its','may','new','now','old','see','two',
  'way','who','did','let','put','say','she','too','use','says','said','will',
  'with','that','this','from','they','what','when','more','than','about','after',
  'being','first','their','there','these','would','could','which','over','into',
  'also','just','amid','amid','than','some','have','been','were','have','well',
]);

function computeEchoScores(articles, region = null) {
  const tokenize = (title) =>
    (title || '').toLowerCase()
      // \u0600-\u06FF keeps Arabic. Without it every Arabic title tokenised to nothing, so
      // no Arabic story ever matched another and outletCount was 1 for all of them.
      .replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 3 && !STOP_WORDS.has(w));

  const tokenSets = articles.map(a => new Set(tokenize(a.title)));

  return articles.map((article, i) => {
    const tier1Sources = new Set();
    const localSources = new Set();
    const allSources   = new Set([article.source || `src_${i}`]);

    // Count this article's own source as tier-1 / local if applicable
    if (isTier1(article.link, article.source)) tier1Sources.add(article.source || `src_${i}`);
    if (region && isLocalSource(article.link, region, article.source)) localSources.add(article.source || `src_${i}`);

    for (let j = 0; j < articles.length; j++) {
      if (i === j) continue;
      const sharedTokens = [...tokenSets[i]].filter(t => tokenSets[j].has(t)).length;
      if (sharedTokens >= 2) {
        const src = articles[j].source || `source_${j}`;
        allSources.add(src);
        if (isTier1(articles[j].link, articles[j].source)) tier1Sources.add(src);
        if (region && isLocalSource(articles[j].link, region, articles[j].source)) localSources.add(src);
      }
    }

    return {
      tier1Count: tier1Sources.size,  // tier-1 outlets covering same story (≥ 0)
      totalCount: allSources.size,    // all outlets covering same story (≥ 1)
      localCount: localSources.size,  // local outlets covering same story (regional only, ≥ 0)
    };
  });
}

// ── World News / Politics: distinct topic-angle queries instead of near-identical suffixes ──
// Each query targets a different news angle so Serper returns diverse, non-duplicate results.
const WORLD_NEWS_ANGLE_QUERIES = (dateLabel) => [
  `top breaking world news today major stories ${dateLabel}`,
  `international conflict military war ceasefire security latest ${dateLabel}`,
  `global diplomacy summit talks deal agreement ${dateLabel}`,
  `world economy trade sanctions markets finance policy ${dateLabel}`,
  `Europe Middle East Asia Africa Americas developments ${dateLabel}`,
];

// ── Spread rules ─────────────────────────────────────────────────────────────
// The four regional categories have carried a DIVERSITY rule since they were built; the
// global ones never got one. The result, measured on 2026-08-28: World News ran 6 of 8
// stories on Russia/Ukraine, Iran/US and Trump, and Business ran 5 of 5 on US markets with
// no energy and nothing outside the US.
//
// That is the ranking working as designed — a story's score is driven by how many outlets
// covered it, and Trump and Iran are by definition the most-covered stories on earth. The
// echo ranking is also what keeps a random local stabbing out of the feed, so the fix is not
// to lower that bar. It is to require a spread on top of it.
const SPREAD_RULES = {
  'World News': `\n\nDIVERSITY (REQUIRED): The world is not only conflict and Washington. No single running situation may occupy more than TWO of the ## slots — consolidate it into one story per the rule above and move on. Beyond the major geopolitical stories, you MUST include the other kinds of world story the search results support: science and space, business and economy, climate and environment, health, culture and society, sport, and significant events outside the US, Europe and the Middle East. A feed in which every story is one of two conflicts plus US politics has failed this rule.`,

  'Politics': `\n\nSIGNIFICANCE AND SPREAD (REQUIRED): Prefer consequence over obscurity. A story a reasonable reader would recognise as mattering beats a procedural item from a small legislature, even when both appear in the results. Spread the feed across regions rather than filling it with one country's domestic process, and include the major political stories of the day wherever the results support them. Do not return a feed made up entirely of minor parliamentary, regulatory or committee items.`,

  'Business': `\n\nDIVERSITY (REQUIRED): Do not return an all-US-markets feed. Where the search results support it, you MUST include energy and commodities (including OPEC and Gulf producers), Middle East and Gulf business, and major non-US corporate and economic stories, alongside US markets and earnings. Five US stock-market stories is a failure of this rule.`,
};

// ── Angle queries for the remaining categories ───────────────────────────────
// These ten ran five reworded variants of one sentence — "X news today", "X breaking
// update latest", "X analysis reaction development" — which is the same search five times
// as far as Google is concerned. Measured on 2026-08-28, the categories on suffixes averaged
// 35 unique articles against 56 for the two that already had angles, and the tail was far
// worse: AI 8, Health 11, Technology 14 unique articles out of a possible 240. AI then wrote
// 6 stories from 8 articles — not selecting the day's news, just printing what it found.
//
// Each set below is five genuinely different slices of the category, so the five searches
// compete for different results instead of returning the same page.
const CATEGORY_ANGLE_QUERIES = {
  'Technology': (d) => [
    `technology product launch announcement release ${d}`,
    `Apple Google Microsoft Meta Amazon company news ${d}`,
    `consumer devices hardware chips gadgets review ${d}`,
    `tech regulation antitrust privacy platform policy ${d}`,
    `tech startup funding round IPO acquisition ${d}`,
  ],
  'Business': (d) => [
    `stock markets indices trading session close ${d}`,
    `corporate earnings results profit guidance ${d}`,
    `central bank interest rates inflation economy ${d}`,
    `oil gas energy commodities OPEC Gulf producers ${d}`,
    `merger acquisition deal IPO corporate finance ${d}`,
  ],
  'Sports': (d) => [
    `sports results scores fixtures ${d}`,
    `transfers signings contracts moves ${d}`,
    `championship tournament final qualification ${d}`,
    `injury team news squad selection ${d}`,
    `sports governance doping ban federation ruling ${d}`,
  ],
  'Entertainment': (d) => [
    `film movie release box office ${d}`,
    `music album single artist tour ${d}`,
    `television streaming series premiere finale ${d}`,
    `celebrity awards red carpet nominations ${d}`,
    `studio entertainment industry deal production ${d}`,
  ],
  'Science': (d) => [
    `space astronomy mission launch telescope ${d}`,
    `climate environment emissions ecology study ${d}`,
    `biology genetics medicine research findings ${d}`,
    `physics chemistry materials engineering breakthrough ${d}`,
    `archaeology palaeontology discovery excavation ${d}`,
  ],
  'Health': (d) => [
    `medical research clinical trial study results ${d}`,
    `disease outbreak infection public health warning ${d}`,
    `healthcare policy hospitals insurance system ${d}`,
    `drug treatment approval FDA therapy ${d}`,
    `nutrition fitness mental health wellbeing ${d}`,
  ],
  'AI': (d) => [
    `AI model release launch capability benchmark ${d}`,
    `AI company funding valuation acquisition deal ${d}`,
    `AI regulation safety policy governance law ${d}`,
    `AI chips compute data centre infrastructure ${d}`,
    `AI research paper breakthrough agents robotics ${d}`,
  ],
  'Crypto': (d) => [
    `bitcoin ethereum price market movement ${d}`,
    `crypto regulation SEC enforcement legislation ${d}`,
    `crypto exchange ETF institutional adoption ${d}`,
    `stablecoin DeFi protocol token launch ${d}`,
    `crypto hack exploit fraud security breach ${d}`,
  ],
  'Football': (d) => [
    `football match result score report ${d}`,
    `football transfer signing contract deal ${d}`,
    `Champions League European competition ${d}`,
    `Premier League La Liga Serie A Bundesliga ${d}`,
    `football manager injury club ownership ${d}`,
  ],
  'Basketball': (d) => [
    `NBA game result score recap ${d}`,
    `NBA trade free agency signing ${d}`,
    `NBA playoffs standings season race ${d}`,
    `NBA injury player news roster ${d}`,
    `college international basketball EuroLeague ${d}`,
  ],
};

const POLITICS_ANGLE_QUERIES = (base, dateLabel) => [
  `${base} ${dateLabel}`,
  `government legislation elections parliament policy ${dateLabel}`,
  `political crisis opposition protest vote ${dateLabel}`,
  `foreign policy diplomacy relations sanctions ${dateLabel}`,
  `${base} latest breaking analysis`,
];

// ── Phase 2: ask Claude Haiku to generate targeted follow-up search queries ──
// Takes the top headlines from Phase 1 and produces 3 queries aimed at stories
// that the initial broad queries likely missed (niche angles, regional stories, fast-moving events).
async function generateAdaptiveQueries(headlines, categoryQuery, dateLabel) {
  try {
    const headlineList = headlines.slice(0, 10).map((h, i) => `${i + 1}. ${h}`).join('\n');
    const prompt = `You are a news search specialist. Here are the top stories already found for "${categoryQuery}" on ${dateLabel}:
${headlineList}

Generate exactly 3 targeted search queries to find ADDITIONAL important stories NOT already covered by the headlines above. Focus on:
- Major stories that may have been missed (different regions, angles, or topics)
- Fast-moving situations with new developments
- Stories that are trending but not yet widely picked up

Return ONLY 3 search queries, one per line, no numbering, no explanation, no preamble.`;

    const data = await callClaude(prompt, 150, 3, { contentType: 'adaptive_queries' });
    const text = data.content?.filter(c => c.type === 'text').map(c => c.text).join('') || '';
    const queries = text.trim().split('\n').map(l => l.trim()).filter(l => l.length > 5).slice(0, 3);
    console.log(`🔍 Phase 2 adaptive queries for "${categoryQuery}": ${queries.join(' | ')}`);
    return queries;
  } catch (err) {
    console.warn(`⚠️  Phase 2 query generation failed: ${err.message}`);
    return [];
  }
}

async function buildSearchContext(categoryQuery, day, language = 'en', isRegional = false, category = '') {
  // Format day as human-readable for queries (e.g. "May 14 2026")
  const dateLabel = day
    ? new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
    : 'today';

  const hl = language === 'ar' ? 'ar' : 'en';
  // Always use gl='us' so Serper hits the main Google index.
  // For Arabic, hl='ar' is enough to surface Arabic-language sources (Al Jazeera, BBC Arabic, etc.).
  // Using gl='ae' routes to a sparse UAE-only index and returns near-zero results for global topics.
  const gl = 'us';

  // ── Build Phase 1 queries ─────────────────────────────────────────────────
  // World News and Politics get distinct topic-angle queries (avoids 75% duplicate results
  // from near-identical suffix variants). All other categories get diversified suffixes.
  let queries;
  if (language === 'ar') {
    queries = [
      `${categoryQuery} ${dateLabel}`,
      `${categoryQuery} آخر الأخبار اليوم`,
      `${categoryQuery} أبرز الأحداث عاجل`,
      `${categoryQuery} تطورات مستجدات`,
      `${categoryQuery} تقارير وتحليلات`,
    ];
  } else if (category === 'World News') {
    queries = WORLD_NEWS_ANGLE_QUERIES(dateLabel);
  } else if (category === 'Politics') {
    queries = POLITICS_ANGLE_QUERIES(categoryQuery, dateLabel);
  } else if (REGIONAL_CATEGORIES_SET.has(category)) {
    // Regional (English): bias toward local outlets + the national wire so local
    // coverage is actually present in the pool for the local-first ranking to use.
    const h  = REGIONAL_QUERY_HINTS[category] || { agency: '', outlets: '' };
    const rs = REGION_SUBJECT[category] || categoryQuery;
    // site:-restricted query forces the national wire + top local outlets into the
    // pool even when they don't rank on the US Google index (e.g. Lebanon's French/
    // Arabic press). One query ORs the region's key local domains.
    const sites = [...(NATIONAL_AGENCIES[category] || []), ...localTier1En(category)].slice(0, 9);
    const siteFilter = sites.map(d => `site:${d}`).join(' OR ');
    // A second site query restricted to the local tier-1 outlets ONLY (no national wire),
    // so independent local coverage (L'Orient, Naharnet, Daily Star, Al Akhbar …) is
    // guaranteed in the pool and the feed isn't dominated by the national agency.
    const localOnly = localTier1En(category).slice(0, 6).map(d => `site:${d}`).join(' OR ');
    queries = [
      `${categoryQuery} ${dateLabel}`,
      `${categoryQuery} breaking latest`,
      `${rs} news ${h.outlets} ${dateLabel}`,
      siteFilter ? `${rs} (${siteFilter})` : `${rs} ${h.agency} ${dateLabel}`,
      localOnly ? `${rs} (${localOnly})` : `${categoryQuery} politics economy diplomacy security`,
      // Soft / local-interest pull — keeps the feed from going all-politics on heavy
      // news days (business, sports, culture, society, education, health, weather).
      `${rs} business economy sports culture entertainment lifestyle education health weather ${dateLabel}`,
    ];
  } else if (CATEGORY_ANGLE_QUERIES[category]) {
    queries = CATEGORY_ANGLE_QUERIES[category](dateLabel);
  } else {
    // Fallback for anything with no angle set — custom user categories reach here.
    // Still five near-identical variants, which is why every built-in category has angles.
    queries = [
      `${categoryQuery} news ${dateLabel}`,
      `${categoryQuery} breaking update latest`,
      `${categoryQuery} analysis reaction development`,
      `${categoryQuery} top stories today ${dateLabel}`,
      `${categoryQuery} major announcement impact`,
    ];
  }

  // Unified 30 results per query for all categories (was 20 for non-regional)
  const numPerQuery = 30;
  let results = await Promise.all(queries.map(q => serperSearch(q, numPerQuery, day, gl, hl).catch(() => ({ news: [] }))));

  // Merge results while preserving Google's ranking signal.
  // Each article gets a score = sum of (1 / position) across every query it appears in.
  let staleDropped = 0;
  const mergeIntoMaps = (rawResults, scoreMap, itemMap) => {
    rawResults.forEach(r => {
      (r.news || []).forEach((item, idx) => {
        if (!item.link || item.link.includes('wikipedia.org')) return;
        // Google's date pin matches on crawl date, so out-of-window articles arrive anyway.
        // Serper's own age label is the reliable signal — see isArticleFresh.
        if (!isArticleFresh(item.date)) { staleDropped++; return; }
        const url = item.link;
        const positionScore = 1 / (idx + 1); // rank 1 → 1.0, rank 2 → 0.5, rank 10 → 0.1
        scoreMap[url] = (scoreMap[url] || 0) + positionScore;
        if (!itemMap[url]) itemMap[url] = item;
      });
    });
  };

  const scoreMap = {};   // url → cumulative score
  const itemMap  = {};   // url → article object (first seen wins for metadata)
  mergeIntoMaps(results, scoreMap, itemMap);

  // ── Phase 2: Adaptive follow-up queries (English only) ──────────────────
  // Claude Haiku looks at Phase 1 headlines and generates 3 targeted follow-up
  // queries aimed at important stories the initial broad queries likely missed.
  // Now runs for regional categories too — same echo-priority logic applies.
  if (language === 'en' && Object.keys(scoreMap).length > 0) {
    const phase1Headlines = Object.values(itemMap).slice(0, 10).map(a => a.title).filter(Boolean);
    if (phase1Headlines.length >= 3) {
      const followUpQueries = await generateAdaptiveQueries(phase1Headlines, categoryQuery, dateLabel);
      if (followUpQueries.length > 0) {
        const followUpResults = await Promise.all(
          followUpQueries.map(q => serperSearch(q, numPerQuery, day, gl, hl).catch(() => ({ news: [] })))
        );
        const beforeCount = Object.keys(scoreMap).length;
        mergeIntoMaps(followUpResults, scoreMap, itemMap);
        const afterCount = Object.keys(scoreMap).length;
        console.log(`🔍 Phase 2 added ${afterCount - beforeCount} new unique articles (total: ${afterCount})`);
      }
    }
  }

  // ── Regional RSS: pull guaranteed-fresh local English coverage straight from
  // the outlets' own feeds, bypassing Google News' indexing/date gaps. Only for
  // today's English regional runs (feeds only carry recent items).
  if (isRegional && language === 'en' && day === getTodayDate() && (REGIONAL_RSS[category] || []).length) {
    const rssResults = await Promise.all(
      REGIONAL_RSS[category].map(f => fetchRssItems(f).catch(() => []))
    );
    const rssItems = rssResults.flat();
    let added = 0;
    rssItems.forEach(item => {
      if (!item.link) return;
      const url = item.link;
      scoreMap[url] = (scoreMap[url] || 0) + 0.7; // ensure it's retained in the pool
      if (!itemMap[url]) { itemMap[url] = item; added++; }
    });
    console.log(`📡 RSS added ${added} fresh local items for ${category} (last ${RSS_MAX_AGE_HOURS}h)`);
  }

  // ── Fallback: if date-pinned search returned nothing, retry with a wider 7-day window ──
  if (Object.keys(scoreMap).length === 0 && day) {
    console.warn(`⚠️  Date-pinned search returned 0 results for "${categoryQuery}" — retrying with 7-day window`);
    const fallbackResults = await Promise.all(
      queries.slice(0, 3).map(q => serperSearch(q, numPerQuery, null, gl, hl).catch(() => ({ news: [] })))
    );
    mergeIntoMaps(fallbackResults, scoreMap, itemMap);
  }

  if (staleDropped > 0) {
    console.log(`🗓️  Dropped ${staleDropped} out-of-window article${staleDropped === 1 ? '' : 's'} for "${categoryQuery}" (older than ${MAX_ARTICLE_AGE_DAYS} days despite the date pin)`);
  }

  if (Object.keys(scoreMap).length === 0) {
    throw new Error(`Serper returned no results for "${categoryQuery}" — ${lastSerperError || 'no error reported, the query simply matched nothing'}`);
  }
  // Loud, not silent. The last time a freshness filter existed it was removed because strict
  // dates starved LEB and QAT down to 0–2 articles; if that ever recurs it should appear in
  // the logs rather than be papered over by refilling the pool with stale material.
  if (Object.keys(scoreMap).length < 10) {
    console.warn(`⚠️  Thin pool for "${categoryQuery}": only ${Object.keys(scoreMap).length} articles after filtering (${staleDropped} dropped as stale)`);
  }

  // Language gate: keep the English feed English. Drop Arabic-script articles
  // from English runs (a bilingual local outlet's Arabic pieces are excluded,
  // but its English pieces stay and still get local priority). Falls back to the
  // unfiltered list if filtering would empty the pool.
  let urlList = Object.keys(scoreMap);
  if (language !== 'ar') {
    const filtered = urlList.filter(u => !titleIsArabic(itemMap[u].title));
    if (filtered.length > 0) urlList = filtered;
  }
  const articleList = urlList.map(url => itemMap[url]);

  // Regional categories rank LOCAL coverage above international coverage.
  const region = isRegional ? category : null;

  // Compute echo scores: tier-1 vs non-tier-1 (and local outlets when regional).
  const echoScores = computeEchoScores(articleList, region);
  const echoMap = {};
  urlList.forEach((url, i) => { echoMap[url] = echoScores[i]; });

  // ── Ranking ────────────────────────────────────────────────────────────────
  // Non-regional: tier-1 echo (×15) + other echo (×3) + own-tier-1 (+8) + position.
  // Regional (local-first): local sources outrank ALL international coverage, then
  // echo orders within each band — producing the desired order:
  //   1. national agency / local tier-1, most echoed
  //   2. national agency / local tier-1, less echoed
  //   3. international tier-1, most echoed
  //   4. international tier-1, less echoed
  const scoreFor = (url) => {
    const e = echoMap[url];
    if (region) {
      if (isLocalSource(url, region, itemMap[url]?.source)) {
        // Weight multi-local echo heavily and the national-agency bonus lightly, so a
        // story carried by several local outlets outranks a solo national-wire item
        // (prevents the national agency from dominating the feed).
        return 1000 + (e.localCount || 0) * 45 + (isNationalAgency(url, region) ? 12 : 0) + scoreMap[url];
      }
      if (isTier1(url, itemMap[url]?.source)) return 200 + e.tier1Count * 10 + scoreMap[url];
      return (e.totalCount - 1) * 3 + scoreMap[url]; // non-local, non-tier-1 — filler
    }
    // Two-key sort: (1) any tier-1 source in cluster (desc), (2) total echo count (desc),
    // (3) Serper position signal as tiebreaker within equal echo counts.
    const hasTier1 = e.tier1Count > 0 ? 1 : 0;
    return hasTier1 * 100_000 + e.totalCount * 10 + scoreMap[url];
  };
  const sorted = urlList.sort((a, b) => scoreFor(b) - scoreFor(a)).map(url => itemMap[url]);

  // Format context — annotate stories so Claude immediately knows coverage breadth.
  const context = sorted.map((item, i) => {
    const url    = item.link;
    const echo   = echoMap[url] || { tier1Count: 0, totalCount: 1, localCount: 0 };
    const t1     = echo.tier1Count;
    const total  = echo.totalCount;
    let label;
    if (region) {
      const lc = echo.localCount || 0;
      if (isLocalSource(url, region, item.source)) {
        label = isNationalAgency(url, region)
          ? (lc >= 2 ? `[NATIONAL AGENCY — ${lc} LOCAL OUTLETS — TOP LOCAL STORY] ` : `[NATIONAL AGENCY] `)
          : (lc >= 2 ? `[${lc} LOCAL OUTLETS — TOP LOCAL STORY] ` : `[LOCAL OUTLET] `);
      } else if (t1 >= 1) {
        label = `[INTERNATIONAL TIER-1${t1 >= 2 ? ` — ${t1} OUTLETS` : ''}] `;
      } else {
        label = total >= 3 ? `[${total} OUTLETS] ` : '';
      }
    } else {
      label = t1 >= 3   ? `[${total} OUTLETS — ${t1} TIER-1 — MAJOR STORY] `
            : t1 >= 1   ? `[${total} OUTLETS — ${t1} TIER-1] `
            : total >= 4 ? `[${total} OUTLETS — MAJOR STORY] `
            : total >= 2 ? `[${total} OUTLETS] `
            : '';
    }
    return `${label}[${i + 1}] Title: ${item.title}\nSource: ${cleanOutletName(item.source, url)}\nDate: ${item.date || 'recent'}\nURL: ${url}\nSummary: ${item.snippet || ''}`;
  }).join('\n\n');

  // Return both formatted context (for Claude) and raw article metadata (for audit storage)
  const articles = sorted.map(item => ({
    title:    item.title    || '',
    source:   cleanOutletName(item.source, item.link),
    date:     item.date     || '',
    url:      item.link     || '',
    snippet:  item.snippet  || '',
    // Never persist base64 data URIs — store the URL only if it's a real http URL
    imageUrl: (item.imageUrl || '').startsWith('http') ? item.imageUrl : '',
  }));

  return { context, articles };
}

// ── Corpus retrieval: lanes 1, 2 and 3 ───────────────────────────────────────
//
// The alternative to buildSearchContext. Same inputs, same return shape — { context,
// articles } — so it is a drop-in and, more importantly, directly comparable: the admin
// Compare tab runs both over the same category and shows the difference.
//
// The difference in kind: buildSearchContext asks a search engine "what happened today?"
// and hopes the phrasing was right. This asks each trusted outlet "what did you publish
// today?", which has an exact answer and can only return an outlet we named.

// Google News caps a feed request; asking per outlet is one request each either way.
async function fetchFeedItems(url, outletName, domain) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RadioNewsBot/1.0; +https://the-ai-rundown.vercel.app)' },
      redirect: 'follow', signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return [];
    const items = parseRssFeed(await r.text());
    return items.filter(it => it.title && it.link).map(it => ({
      title: it.title,
      link: it.link,
      source: outletName,
      domain,
      date: it.date ? it.date.toISOString() : '',
      publishedAt: it.date ? it.date.getTime() : null,
      // Google News puts an <a href> blob in <description>, not prose. Strip markup and
      // treat what is left as body text only if it actually reads as text — otherwise the
      // link markup counts as a body and a headline-only story looks like a sourced one.
      snippet: (() => {
        const plain = (it.snippet || '').replace(/<[^>]+>/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();
        return plain.length > 60 ? plain.slice(0, 1200) : '';
      })(),
      outletCategories: it.categories || [],
    }));
  } catch { return []; }
}

// Lane 2 — ask Google News for one named outlet's last day. `when:1d` pins the window at
// source, which the section feeds cannot do. The item link is a news.google.com redirect,
// but we already know the publisher because we asked for it by name.
function googleOutletFeedUrl(domain, gl, lang) {
  const q = encodeURIComponent(`site:${domain} when:1d`);
  const hl = lang === 'ar' ? 'ar' : 'en-US';
  const ceid = lang === 'ar' ? `${gl}:ar` : `${gl}:en`;
  return `https://news.google.com/rss/search?q=${q}&hl=${hl}&gl=${gl}&ceid=${ceid}`;
}

function googleSectionFeedUrl(section, lang) {
  const hl = lang === 'ar' ? 'ar' : 'en-US';
  const gl = lang === 'ar' ? 'EG' : 'US';
  const ceid = lang === 'ar' ? 'EG:ar' : 'US:en';
  return `https://news.google.com/rss/headlines/section/topic/${section}?hl=${hl}&gl=${gl}&ceid=${ceid}`;
}

// Google News titles arrive as "Headline - Publisher"; the RSS also carries <source>, which
// parseRssFeed does not pick up. Splitting the title is enough to attribute, and the
// allowlist check below is what actually enforces tier-one.
function splitGoogleTitle(title) {
  const i = title.lastIndexOf(' - ');
  return i > 20 ? { title: title.slice(0, i).trim(), publisher: title.slice(i + 3).trim() } : { title, publisher: '' };
}

// ── Lane 4b: read the article ────────────────────────────────────────────────
// Lanes 2 and 3 return a headline and nothing else — Google News descriptions are a link,
// not prose — so for most local stories the model would otherwise be writing from a
// headline. That is exactly how a 25-word fragment about Bab-el-Mandeb became two
// confident bullets about chokepoints and shipping tariffs.
//
// Three rules, all of them limits rather than capabilities:
//   · only where the outlet's own robots.txt permits it (see the registry's `fetch` flag)
//   · only the articles that actually became stories, not the whole pool — fetching all 57
//     costs 57% more and means sixty page requests a day at each outlet instead of twenty
//   · stop at any paywall or gate, and never work around one
// Paragraphs that are the page talking about itself, not the story. Our extractor takes any
// <p> over 40 characters, which swept up a conference ticket advert as the opening of a
// TechCrunch story, a YouTube consent notice as France 24's, and — worst — MTV Lebanon's
// login form as the entire body of a story about airstrikes on Khiam.
const FURNITURE = /^(it looks like your subscription|we sent a \d|an email with a reset|please refresh the page|to display this content|by (signing up|subscribing)|sign (in|up) to |already a subscriber|this is [^.]{0,70}\bnewsletter\b|subscribe to |support the guardian|follow us on|download the app|enable (advertisement|javascript)|accept all cookies|we use cookies|your privacy|advertisement$)/i;
const PROMO = /(\d{1,3}% off|tickets? (now|from|on sale)|save \$\d|register (now|today) (for|to)|book your (seat|place|ticket))/i;
const looksLikeFurniture = (t) => FURNITURE.test(t.trim()) || (PROMO.test(t) && t.length < 400);

const PAYWALL_SIGNALS = /subscribe to (continue|read)|sign in to (read|continue)|already a subscriber|this article is for subscribers|register to continue/i;

// ── Resolving a headline to its real URL ─────────────────────────────────────
// Roy's idea, and the thing that unlocks regional text. The two sources we have are
// complementary in exactly the right way: lane 2 knows WHAT every trusted outlet published
// but hands back a news.google.com link that resolves to nothing, while Serper returns real
// publisher URLs but only for the subset of stories its queries happened to surface.
//
// So stop asking Serper what happened and start asking it where one specific article lives:
// `site:naharnet.com <headline>`. Verified — that query returns
// naharnet.com/stories/en/322441-aoun-inspects-nabatieh-and-zawtar-al-gharbiyeh as its
// first hit, which is precisely the page lane 2 could not point at.
//
// One search per article we intend to read, so cost scales with what we publish rather than
// with the size of the pool.
const urlResolveCache = new Map();

// ── Google News links, decoded ───────────────────────────────────────────────
// Lanes 2 and 3 hand back news.google.com/rss/articles/<token> links. The token no longer
// decodes on its own, but Google's article page carries a signature and timestamp for it, and
// its batchexecute endpoint trades those for the publisher's URL — the call Google's own web
// app makes when a story is tapped. On Lebanon's Oct 13 links it returned 4 of 4 (MTV Lebanon,
// LBCI) (2026-10-17). It is free, so it runs before Serper's paid lookup; a per-category cap
// keeps one run from hammering Google, and a refusal just falls through to Serper.
const googleDecodeCache = new Map();
const GOOGLE_DECODE_PER_CATEGORY = 80;
let googleDecodeTally = { tried: 0, decoded: 0 };
const resetGoogleDecodeTally = () => { googleDecodeTally = { tried: 0, decoded: 0 }; };
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
// From Render, Google answers the article page with its "unusual traffic" check
// (google.com/sorry) — measured 2026-10-17. That is bot detection, and we do not work around
// it: the decoder stands down for six hours and Serper's lookup takes over.
let googleBlockedUntil = 0;
const GOOGLE_BLOCK_BACKOFF_MS = 6 * 3600 * 1000;

async function decodeGoogleNewsUrl(link, domain) {
  let id;
  try {
    const u = new URL(link);
    if (u.hostname !== 'news.google.com') return null;
    id = u.pathname.split('/').pop();
  } catch { return null; }
  if (!id) return null;
  // Only a page on the outlet we asked about: the decode must not move a story to a site that
  // is not on the tier-one list. Checked on every answer, cached or not.
  const onOutlet = (url) => {
    if (!url) return null;
    try {
      const h = new URL(url).hostname.replace(/^www\./, '');
      return !domain || h === domain || h.endsWith('.' + domain) ? url : null;
    } catch { return null; }
  };
  if (googleDecodeCache.has(id)) return onOutlet(googleDecodeCache.get(id));
  if (Date.now() < googleBlockedUntil) { googleDecodeTally.blocked = true; return null; }
  if (googleDecodeTally.tried >= GOOGLE_DECODE_PER_CATEGORY) return null;
  googleDecodeTally.tried++;
  let out = null;
  try {
    const page = await fetch(`https://news.google.com/articles/${id}`, { headers: { 'User-Agent': BROWSER_UA }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    if (page.status >= 300 && page.status < 400 && /\/sorry\//.test(page.headers.get('location') || '')) {
      googleBlockedUntil = Date.now() + GOOGLE_BLOCK_BACKOFF_MS;
      googleDecodeTally.blocked = true;
      console.warn('⚠️  Google is answering with its unusual-traffic check — link decoding off for 6h, Serper resolves instead');
      return null;     // not cached: the link itself is fine, the server is what was refused
    }
    const html = page.ok ? await page.text() : '';
    const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
    const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
    if (sg && ts) {
      const inner = ['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1],
        'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(ts), sg];
      const r = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'User-Agent': BROWSER_UA },
        body: 'f.req=' + encodeURIComponent(JSON.stringify([[['Fbv4je', JSON.stringify(inner), null, 'generic']]])),
        signal: AbortSignal.timeout(10000),
      });
      const t = r.ok ? await r.text() : '';
      const m = t.match(/\[\\"garturlres\\",\\"(.*?)\\"/);
      const url = m ? m[1].replace(/\\\\\//g, '/').replace(/\\\//g, '/') : '';
      if (/^https?:\/\//.test(url)) out = url;
    }
  } catch { /* refused or timed out: Serper is next */ }
  googleDecodeCache.set(id, out);
  const checked = onOutlet(out);
  if (checked) googleDecodeTally.decoded++;
  return checked;
}

// Returns { url, outcome }: what the search did is kept on the story (`headlineSearch`), so a
// story written from its headline alone says whether the search ran and what it found
// (Roy, 2026-10-18) — before, a miss could be no result, a spent budget or an empty account,
// and nothing recorded which.
async function resolveArticleUrl(domain, headline) {
  if (!domain || !headline) return { url: null, outcome: 'no-headline' };
  if (!process.env.SERPER_API_KEY) return { url: null, outcome: 'no-key' };
  const key = `${domain}|${headline}`.slice(0, 180);
  if (urlResolveCache.has(key)) return urlResolveCache.get(key);
  // Out of budget is not a verdict on the article, so it is not cached: a later category, with
  // its own budget, may still look it up.
  if (!takeSerperLookup()) return { url: null, outcome: Date.now() < serperEmptyUntil ? 'skipped-no-credits' : 'skipped-budget-spent' };
  try {
    const r = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'X-API-KEY': process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: `site:${domain} ${headline}`, num: 4, gl: 'us', hl: 'en' }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) {
      noteSerperFailure(r.status, await r.text().catch(() => ''));
      const out = { url: null, outcome: `http-${r.status}` };
      urlResolveCache.set(key, out);
      return out;
    }
    await trackUsage(searchUsageRow());
    const j = await r.json();
    // Only a URL on the outlet we asked about, and not a section or tag page — those come
    // back for a headline the index has not caught up with yet, and fetching one would give
    // the model a page of links instead of the story.
    const hit = (j.organic || []).map(o => o.link).find(u => {
      try {
        const h = new URL(u).hostname.replace(/^www\./, '');
        if (!(h === domain || h.endsWith('.' + domain))) return false;
        return !/\/(tags?|category|categories|section|topics?|search|author)\//i.test(u) && new URL(u).pathname.length > 12;
      } catch { return false; }
    }) || null;
    const out = { url: hit, outcome: hit ? 'found' : (j.organic || []).length ? 'no-article-on-outlet' : 'no-results' };
    urlResolveCache.set(key, out);
    return out;
  } catch (e) {
    const out = { url: null, outcome: e.name === 'TimeoutError' ? 'timeout' : 'error' };
    urlResolveCache.set(key, out);
    return out;
  }
}

function metaDescription(html) {
  for (const name of ['og:description', 'description', 'twitter:description']) {
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i'))
           || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${name}["']`, 'i'));
    const d = m ? decodeXmlEntities(m[1]).replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim() : '';
    // A site's tagline ("| Lebanon News") or a stub is not a description of the story.
    if (d.length >= DESCRIPTION_MIN && !looksLikeFurniture(d)) return d.slice(0, 600);
  }
  return '';
}

// A page whose text covers less than a quarter of the article's own headline is not that
// article. On 18 Oct's 76 readable pages the lowest real article covered 0.40 of its headline.
const TEXT_MATCH_MIN = 0.25;

async function fetchArticleBody(url, title = null) {
  // Lane 2 and 3 links point at news.google.com, and Google no longer exposes the publisher
  // URL behind them: the token does not decode and the page carries no static link. So those
  // articles are unfetchable by construction, however permissive the outlet is — worth
  // distinguishing from an outlet that said no, because the fixes are different.
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    if (h === 'news.google.com' || h.endsWith('.google.com')) return { text: null, reason: 'google-redirect-unresolvable' };
  } catch { return { text: null, reason: 'bad-url' }; }
  if (!mayFetchBody(url)) return { text: null, reason: 'outlet-disallows' };
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RadioNewsBot/1.0; +https://the-ai-rundown.vercel.app)' },
      redirect: 'follow', signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return { text: null, reason: 'http-' + r.status };
    const html = await r.text();
    const stripped = html.replace(/<(script|style|nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    // Test the prose, not the bundle. CNN ships the string "This article is for subscribers
    // only" inside its JavaScript on every page, paywalled or not, so scanning raw HTML
    // marked all of CNN paywalled — seven accounts thrown away in Business alone.
    if (PAYWALL_SIGNALS.test(stripped)) return { text: null, reason: 'paywalled' };

    // Readability finds the article's main body (see article-text.js). Every paragraph on the
    // page is the fallback, only for a page Readability cannot parse at all: when it parses the
    // page and finds no article, there is none — France 24's video pages read as a consent notice.
    const fromReader = readabilityText(html);
    const paras = fromReader ? [] : [...stripped.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(m => decodeXmlEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim())
      .filter(t => t.length > 40 && !looksLikeFurniture(t));
    const text = (fromReader || paras.join(' ')).slice(0, 4000);
    // The outlet's own one-or-two-sentence description of the story, from the page's meta
    // tags. When the article itself cannot be read — a page drawn by script, a short item — it
    // is what the story is written from (Roy, 2026-10-17).
    const description = metaDescription(html);
    // A handful of words is boilerplate or a JS shell, not an article.
    if (text.length <= 250) return { text: null, description, reason: 'too-short' };
    const share = title ? headlineShare(text, title) : null;
    if (share !== null && share < TEXT_MATCH_MIN) return { text: null, description, reason: 'text-mismatch' };
    return { text, description, reason: 'ok' };
  } catch { return { text: null, reason: 'fetch-failed' }; }
}

// ══ The shared pool ═══════════════════════════════════════════════════════
// Every category used to build its own pool from its own sources. That made 154 requests
// against a registry holding 64 distinct feeds, and it meant an outlet only reached a
// category if someone had typed that category into its registry entry — which is why
// Football had three outlets while eight more cover football under Sports.
//
// Now: fetch everything once, let each publisher's own label say what a story is about, and
// let a category be a filter over the result. Regional categories are not in here — no
// outlet files a story under "LEB", that is a property of the outlet — so those keep the
// per-category path below.

// A link a reader — or our fetcher — can actually open. Lane 2 and 3 links point at
// news.google.com and resolve to nothing, so they are citable to nobody.
const fetchable = (m) => {
  try {
    const h = new URL(m.link).hostname.replace(/^www\./, '');
    return !(h === 'news.google.com' || h.endsWith('.google.com'));
  } catch { return false; }
};

// What counts as an article rather than a teaser. Below this a story is written from its
// headline, whatever the text looks like: an RSS blurb is 130 characters at the median and
// was being handed to the writer as prose. Shared by both retrieval paths so they cannot
// drift apart on the question.
const REAL_BODY = 400;
// The least that reads as a description of the story rather than a tagline or a stub.
const DESCRIPTION_MIN = 60;

const POOL_EMBED_MODEL = 'voyage-3-lite';
// Voyage limits requests per minute far more tightly than inputs per request, so the way to
// embed a whole pool is one big call, not many small ones. Exactly 128 of 295 articles came
// back embedded — the first batch, with the rest rate-limited — until this went up.
const POOL_EMBED_BATCH = 1000;
// The Voyage account has no payment method, so it is capped at 3 requests and 10,000 tokens
// per minute. A whole pool is ~16k tokens and is refused outright. Rather than embed nothing,
// we embed where it changes the output: the leads of the stories that could reach a feed.
// Raising this is a billing change, not a code change — add a card and set it to 100000.
const POOL_EMBED_TOKEN_BUDGET = 9000;
const POOL_REFINE_TOP = 120;              // leads embedded, ranked by outlets carrying them
// Measured on voyage-3-lite against real pairs rather than guessed. Same story: 0.653
// (Hormuz from two angles), 0.674 (the OpenAI rogue-agent pair Roy gave), 0.724 (Monzo and
// Nubank). Same subject but a different story: 0.385 (OpenAI leak vs OpenAI launch), 0.423
// (Iran nuclear vs Iran shipping), 0.460 (two different Premier League matches). Unrelated:
// 0.059. The gap runs from 0.46 to 0.65, and 0.80 — the guess this started with — merged
// nothing at all. Set nearer the true-pair floor because a wrong merge deletes a story
// silently, while a missed one only leaves a duplicate.
const POOL_SIM_THRESHOLD = 0.58;
const POOL_LABEL_SUPPORT = 2;        // outlets that must agree before a category sticks

let _pool = { key: null, at: 0, data: null, building: null };

// Batches are retried and failures are named. The first version swallowed them and reported
// 27% coverage with no clue why — the same silent catch that once made lane 4 look inert.
let lastEmbedErrors = null, lastEmbedBody = '';
async function embedBatch(texts) {
  lastEmbedBody = '';
  if (!process.env.VOYAGE_API_KEY) { console.warn('⚠️  VOYAGE_API_KEY not set — grouping falls back to word overlap'); return texts.map(() => null); }
  const out = [];
  const errors = {};
  // Pack each request up to whichever limit comes first: inputs or tokens.
  const chunks = [];
  let cur = [], curTok = 0;
  for (const t of texts) {
    const tok = Math.ceil((t || '').length / 4);
    if (cur.length >= POOL_EMBED_BATCH || curTok + tok > POOL_EMBED_TOKEN_BUDGET) { chunks.push(cur); cur = []; curTok = 0; }
    cur.push(t); curTok += tok;
  }
  if (cur.length) chunks.push(cur);

  for (const chunk of chunks) {
    let got = null;
    for (let attempt = 0; attempt < 3 && !got; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, 20000 * attempt));   // the limit is per minute
      try {
        const r = await fetch('https://api.voyageai.com/v1/embeddings', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.VOYAGE_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: chunk, model: POOL_EMBED_MODEL }),
          signal: AbortSignal.timeout(45000),
        });
        if (!r.ok) {
          const body = await r.text().catch(() => '');
          lastEmbedBody = body;
          errors[`http-${r.status}`] = (errors[`http-${r.status}`] || 0) + 1;
          if (r.status === 429 || r.status >= 500) continue;      // worth another go
          console.warn(`⚠️  voyage ${r.status}: ${body.slice(0, 160)}`);
          break;
        }
        const d = await r.json();
        await trackVoyageUsage(d);
        // Take them in the order they came back. Keying on an `index` field returned nothing
        // when the field was absent, and a whole pool embedded to null without one error.
        const rows = d.data || [];
        const byIndex = new Map(rows.map((x, k) => [Number.isInteger(x.index) ? x.index : k, x.embedding]));
        got = chunk.map((_, j) => byIndex.get(j) || null);
        if (!got.some(Boolean) && rows.length) {
          console.warn(`⚠️  voyage returned ${rows.length} rows for ${chunk.length} inputs but none matched — keys: ${Object.keys(rows[0] || {}).join(',')}`);
        }
      } catch (e) {
        lastEmbedBody = `${e.name}: ${e.message}`;
        errors[e.name === 'TimeoutError' ? 'timeout' : 'error'] = (errors[e.name === 'TimeoutError' ? 'timeout' : 'error'] || 0) + 1;
      }
    }
    out.push(...(got || chunk.map(() => null)));
    if (chunks.length > 1) await new Promise(r => setTimeout(r, 21000));   // requests per minute, not inputs
  }
  if (Object.keys(errors).length) console.warn('⚠️  voyage batch errors:', JSON.stringify(errors));
  lastEmbedErrors = { ...errors, batches: chunks.length, inputs: texts.length, sample: lastEmbedBody.slice(0, 220) };
  return out;
}

const cosine = (a, b) => {
  if (!a || !b) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;                        // voyage returns unit vectors, so this is the cosine
};

// Greedy clustering against each cluster's first member. Word overlap could not tell that
// "OpenAI went rogue and meddled with US government websites" and "OpenAI agents tried to
// bruteforce a UN website" were one story — they share one significant word. Meaning can.

function groupByTokens(articles) {
  const stories = [];
  for (const a of articles) {
    const toks = groupTokens(a.title);
    const hit = toks.size >= 2 ? stories.find(st => joinsStory(toks, st)) : null;
    if (hit) { hit.members.push(a); hit.memberTokens.push(toks); toks.forEach(t => hit.tokens.add(t)); continue; }
    stories.push({ lead: a, members: [a], tokens: new Set(toks), memberTokens: [toks], embedding: null });
  }
  return stories;
}

// Second pass: two stories the word test kept apart but that mean the same thing. This is the
// case word overlap cannot see — "OpenAI went rogue and meddled with US government websites"
// and "OpenAI agents tried to bruteforce a UN website" share one significant word.
function mergeSemanticDuplicates(stories) {
  const out = [];
  for (const st of stories) {
    if (!st.embedding) { out.push(st); continue; }
    const twin = out.find(o => o.embedding && cosine(o.embedding, st.embedding) >= POOL_SIM_THRESHOLD);
    if (twin) {
      twin.members.push(...st.members);
      (twin.memberTokens ||= []).push(...(st.memberTokens || [st.tokens]));
      st.tokens.forEach(t => twin.tokens.add(t));
    } else out.push(st);
  }
  return out;
}

function groupByEmbedding(articles) {
  const stories = [];
  for (const a of articles) {
    if (!a.embedding) {              // no vector: fall back to the token test rather than drop it
      const toks = groupTokens(a.title);
      const hit = stories.find(st => st.tokens && joinsStory(toks, st));
      if (hit) { hit.members.push(a); (hit.memberTokens ||= []).push(toks); toks.forEach(t => hit.tokens.add(t)); continue; }
      stories.push({ lead: a, members: [a], tokens: new Set(toks), memberTokens: [toks], embedding: null });
      continue;
    }
    let best = null, bestSim = 0;
    for (const st of stories) {
      if (!st.embedding) continue;
      const sim = cosine(a.embedding, st.embedding);
      if (sim > bestSim) { bestSim = sim; best = st; }
    }
    if (best && bestSim >= POOL_SIM_THRESHOLD) best.members.push(a);
    else { const toks = groupTokens(a.title); stories.push({ lead: a, members: [a], tokens: new Set(toks), memberTokens: [toks], embedding: a.embedding }); }
  }
  return stories;
}

// What each outlet called this story, mapped onto our categories. A label needs backing from
// more than one outlet before it opens a feed slot, so one idiosyncratic filing cannot.
function assignCategories(story) {
  const votes = new Map();
  for (const m of story.members) {
    const labels = new Set([...(m.feedCategories || []), ...(m.outletCategories || []).flatMap(ourCategoriesFor)]);
    for (const c of labels) votes.set(c, (votes.get(c) || 0) + 1);
  }
  const need = Math.min(POOL_LABEL_SUPPORT, story.members.length);
  const kept = [...votes.entries()].filter(([, n]) => n >= need).map(([c]) => c);
  // A single-outlet story would otherwise never qualify; take its own word for it.
  if (!kept.length && votes.size) kept.push([...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  // A child implies its parent: a football story is a sports story.
  const withParents = new Set(kept);
  for (const c of kept) { const p = parentOf(c); if (p) withParents.add(p); }
  return [...withParents];
}

async function buildSharedPool(day, language, timeSlot) {
  const t0 = Date.now();
  const jobs = [];
  const seenFeed = new Set();

  // Every feed in the registry once, remembering which of our categories it announces.
  for (const src of TIER1_SOURCES.filter(x => x.lang === language)) {
    for (const [ourCat, feed] of Object.entries(src.cats || {})) {
      if (!feed || seenFeed.has(feed)) continue;
      seenFeed.add(feed);
      const declared = [...new Set([ourCat, ...categoriesFromFeedUrl(feed)])].filter(c => TOPICAL_CATEGORIES.includes(c));
      jobs.push(fetchFeedItems(feed, src.name, src.domain)
        .then(items => items.map(i => ({ ...i, lane: 1, feedCategories: declared }))));
    }
  }
  const raw = (await Promise.all(jobs)).flat();

  const cutoff = Date.now() - (CORPUS_WINDOW_HOURS[timeSlot] || 24) * 3600 * 1000;
  let droppedStale = 0, droppedOffLang = 0, droppedUnlabelled = 0;
  const kept = [];
  for (const a of raw) {
    if (!isArticleFresh(a.date) || (a.publishedAt && a.publishedAt < cutoff)) { droppedStale++; continue; }
    const isAr = /[\u0600-\u06FF]/.test(a.title || '');
    if (language === 'ar' ? !isAr : isAr) { droppedOffLang++; continue; }
    const labels = [...(a.feedCategories || []), ...(a.outletCategories || []).flatMap(ourCategoriesFor)];
    if (!labels.length) { droppedUnlabelled++; continue; }   // nothing to file it under
    kept.push(a);
  }

  // Same article via two feeds is one row.
  const seen = new Map();
  for (const a of kept) {
    const key = (a.title || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, '').slice(0, 70);
    if (!key) continue;
    const first = seen.get(key);
    if (first) {
      first.feedCategories = [...new Set([...(first.feedCategories || []), ...(a.feedCategories || [])])];
      if (a.link !== first.link) (first.variants = first.variants || []).push({ link: a.link, source: a.source, domain: a.domain });
      continue;
    }
    seen.set(key, { ...a, variants: [] });
  }
  const articles = [...seen.values()];

  // Cheap grouping over everything, then meaning applied where it decides what gets published.
  // Embedding the whole pool is the ideal and costs nothing at standard rate limits; within
  // the free tier it returns nothing at all, which is worse than doing it in two passes.
  let stories = groupByTokens(articles);
  for (const st of stories) {
    st.outlets = [...new Set(st.members.map(m => m.source).filter(Boolean))];
    st.outletCount = st.outlets.length;
  }
  stories.sort((a, b) => b.outletCount - a.outletCount);
  const refineSet = stories.slice(0, POOL_REFINE_TOP);
  const vecs = await embedBatch(refineSet.map(st => `${st.lead.title}. ${(st.lead.snippet || '').slice(0, 140)}`));
  refineSet.forEach((st, i) => { st.embedding = vecs[i]; });
  const embedded = vecs.filter(Boolean).length;
  const beforeMerge = stories.length;
  stories = mergeSemanticDuplicates(stories);
  const mergedBySemantics = beforeMerge - stories.length;
  for (const st of stories) {
    st.outlets = [...new Set(st.members.filter(m => !isPaywalledDomain(m.domain)).map(m => m.source).filter(Boolean))];
    st.outletCount = st.outlets.length;
    st.publishedAt = Math.max(...st.members.map(m => m.publishedAt || 0));
    st.categories = assignCategories(st);
  }

  const byCategory = {};
  for (const c of TOPICAL_CATEGORIES) {
    byCategory[c] = stories
      .filter(st => st.categories.includes(c) && st.outletCount > 0)
      .sort((a, b) => (b.outletCount - a.outletCount) || (b.publishedAt - a.publishedAt));
  }

  const stats = {
    feeds: seenFeed.size, raw: raw.length, kept: kept.length, articles: articles.length,
    droppedStale, droppedOffLang, droppedUnlabelled,
    stories: stories.length, embedded, embedCoverage: refineSet.length ? Math.round(100 * embedded / refineSet.length) : 0,
    refined: refineSet.length, mergedBySemantics,
    embedErrors: lastEmbedErrors,
    perCategory: Object.fromEntries(Object.entries(byCategory).map(([c, v]) => [c, v.length])),
    ms: Date.now() - t0,
  };
  console.log(`🗂️  shared pool [${language}] ${stats.feeds} feeds → ${stats.raw} raw → ${stats.articles} unique → `
    + `${stats.stories} stories (${stats.embedCoverage}% embedded) in ${Math.round(stats.ms / 1000)}s`);
  return { byCategory, stories, stats };
}

// One pool per run, shared by every category that asks for it.
async function getSharedPool(day, language, timeSlot) {
  const key = `${day}|${language}|${timeSlot}`;
  if (_pool.key === key && _pool.data && Date.now() - _pool.at < 45 * 60 * 1000) return _pool.data;
  if (_pool.building && _pool.key === key) return _pool.building;
  _pool.key = key;
  _pool.building = buildSharedPool(day, language, timeSlot)
    .then(d => { _pool.data = d; _pool.at = Date.now(); _pool.building = null; return d; })
    .catch(e => { _pool.building = null; _pool.key = null; throw e; });
  return _pool.building;
}

const isSharedPoolEnabled = () => isSettingEnabled('shared_pool_enabled', false);

// Which of these stories are about the region? Same shape as subjectFilter below, with the
// writer's own region rule as the test, so what is read is what will be written.
async function regionFilter(category, stories) {
  const subject = REGION_SUBJECT[category];
  if (!subject || !stories.length) return stories;
  const listed = stories.map((st, i) => `${i + 1}. ${st.lead.title}`).join('\n');
  const prompt = `Which of these headlines are centrally about ${subject} — its government, politics, economy, business, security, diplomacy, society, sport, culture or people, or something that happened there?\n\n${listed}\n\n`
    + `Reply with ONLY the numbers that are, comma-separated, no other text. If none are, reply NONE. A story about another country or a world event that only touches ${subject} in passing is not about ${subject}.`;
  try {
    const data = await callClaude(prompt, 600, 3, { category, contentType: 'region_filter' });
    const raw = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();

    if (/^NONE/i.test(raw)) return [];
    const picks = new Set((raw.match(/\d+/g) || []).map(Number));
    return stories.filter((_, i) => picks.has(i + 1));
  } catch (e) {
    // Better every story than none: the writer's own region rule still applies.
    console.warn(`region filter failed for ${category} — reading unfiltered:`, e.message);
    return stories;
  }
}

// Which of these parent-category stories actually belong to the child? Keyword rules put
// tennis in the football feed; a model reads the headline. Run only on the ranked candidates
// for the child — about forty headlines — rather than on the whole pool, so it costs cents.
async function subjectFilter(child, stories) {
  if (!stories.length) return [];
  const listed = stories.map((st, i) => `${i + 1}. ${st.lead.title}`).join('\n');
  const prompt = `Which of these headlines are about ${child}?\n\n${listed}\n\n`
    + `Reply with ONLY the numbers that are genuinely about ${child}, comma-separated, no other text. `
    + `If none are, reply NONE. Be strict: a headline about a different sport, or about a company that merely also works in this area, is not about ${child}.`;
  try {
    const data = await callClaude(prompt, 300, 3, { category: child, contentType: 'subject_filter' });
    const raw = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();

    if (/^NONE/i.test(raw)) return [];
    const picks = new Set((raw.match(/\d+/g) || []).map(Number));
    return stories.filter((_, i) => picks.has(i + 1));
  } catch (e) {
    console.warn(`subject filter failed for ${child} — using keywords instead:`, e.message);
    return stories.filter(st => belongsToChild(child, st.lead.title, st.lead.outletCategories));
  }
}

// ══ Reading, shared by both retrieval paths ═══════════════════════════════
// Both paths used to read differently. The regional one read its top twelve, kept whatever
// came back — a login form counted — and then handed the writer every grouped story in the
// pool, hundreds of them headline-only. The pool path dropped unreadable stories but kept no
// spares. One reader now: read down the ranked list until there are enough stories with real
// article text for the feed plus a few in reserve, so a story the writer or the audit cannot
// support can be replaced without going back to retrieval.
const FEED_STORIES = 12;
const RESERVE_STORIES = 4;
const READ_PER_STORY = 3;
// Lane 5 is the only paid step in reading. Reading deep to fill twelve stories — Lebanon passed
// over 71 to find 13 in one test — could otherwise mean two hundred $0.007 fetches for a single
// category. Fifteen is about ten cents, and it goes to the stories ranked highest.
const LANE5_BUDGET_PER_CATEGORY = 15;
const READ_DEPTH = 100;              // candidates examined at most, however few turn out readable

// Prose already in hand first, then an outlet we are permitted to read, then an openable URL,
// then lane. worthReading outranks fetchable because a Bloomberg link opens fine and still fails.
const memberRank = (m) => ((m.snippet || '').length > REAL_BODY ? 8 : 0)
                        + (worthReading(m.domain) ? 4 : 0)
                        + (fetchable(m) ? 2 : 0)
                        + (m.lane <= 1 ? 1 : 0);
const hasArticle = (m) => (m.snippet || '').trim().length > REAL_BODY;
// What a story is written from, richest first (Roy, 2026-10-17): a full article; the outlet's
// own one-or-two-sentence description, from its feed or its page; or the headline alone. Every
// level is written, none is dropped — the briefs are simply not all equally detailed.
const descriptionOf = (m) => {
  const s = (m.snippet || '').trim(), d = (m.description || '').trim();
  return s.length > REAL_BODY ? '' : (d.length > s.length ? d : s);
};
const hasDescription = (m) => descriptionOf(m).length >= DESCRIPTION_MIN;

async function readUntilFilled(candidates, { top = FEED_STORIES, reserve = RESERVE_STORIES, perStory = READ_PER_STORY, wave = 6, exclude = null } = {}) {
  // Evening: an article Morning already used is not news again. A story keeps whatever new
  // articles it has; one with none left is not read at all.
  if (exclude?.size) {
    candidates = candidates.map(st => {
      const ms = st.members.filter(m => !exclude.has(m.link) && !(m.resolvedUrl && exclude.has(m.resolvedUrl)));
      if (ms.length === st.members.length) return st;
      if (!ms.length) return null;
      const outlets = [...new Set(ms.map(m => m.source).filter(Boolean))];
      return { ...st, members: ms, lead: ms.includes(st.lead) ? st.lead : ms[0], outlets, outletCount: outlets.length };
    }).filter(Boolean);
  }
  resetLane5Tally();
  resetGoogleDecodeTally();
  const laneFiveOn = await isLaneFiveEnabled();
  const want = top + reserve;
  const attempted = new Set();
  const got = [];                  // { st, idx } — every story we could use, at whatever level
  const unusable = [];             // no outlet on it a reader may open: paywalled throughout

  const readOne = async (st) => {
    const byOutlet = new Map();
    for (const m of [...st.members].sort((x, y) => memberRank(y) - memberRank(x))) {
      if (!isPaywalledDomain(m.domain) && !byOutlet.has(m.source)) byOutlet.set(m.source, m);
    }
    const citable = [...byOutlet.values()];
    for (const a of citable) if (a.ingestLen == null) a.ingestLen = (a.snippet || '').trim().length;

    // Our own fetcher on the outlets we may read, then the ones the first cut left behind.
    const readable = citable.filter(m => worthReading(m.domain));
    const first = readable.slice(0, perStory);
    await enrichWithBodies(first, first.length);
    first.forEach(m => attempted.add(m));
    if (!citable.some(hasArticle)) {
      const spare = readable.slice(perStory, perStory * 2);
      if (spare.length) { await enrichWithBodies(spare, spare.length); spare.forEach(m => attempted.add(m)); }
    }
    // Anthropic's fetcher last, including outlets our robots check never tried — AP allows
    // every crawler and still refuses ours.
    if (!citable.some(hasArticle) && laneFiveOn && lane5Tally.attempted < LANE5_BUDGET_PER_CATEGORY) {
      const pool5 = citable.filter(m => !hasArticle(m)).slice(0, perStory * 2);
      pool5.forEach(m => { if (!m.bodySource) m.bodySource = 'not-attempted'; attempted.add(m); });
      if (pool5.length) await enrichViaLaneFive(pool5, perStory);
    }

    // Written from the richest material it has. A story is passed over only when no outlet on
    // it may be shown at all — never for want of an article (Roy, 2026-10-17).
    if (!citable.length) return null;
    // Outlets we may not read ourselves (Khaleej Times' robots.txt shuts out Claude) can still
    // be cited, which needs their real link rather than Google's redirect.
    if (!citable.some(fetchable)) {
      for (const m of citable.slice(0, perStory)) {
        const real = await decodeGoogleNewsUrl(m.link, m.domain);
        if (real) { m.link = real; m.resolvedVia = 'google-decode'; break; }
      }
    }
    const read = citable.filter(hasArticle).slice(0, perStory);
    const described = citable.filter(hasDescription)
      .sort((x, y) => descriptionOf(y).length - descriptionOf(x).length).slice(0, perStory);
    st.material = read.length ? 'article' : described.length ? 'description' : 'headline';
    st.readable = read.length ? read : described;
    // Citing is not reading: every outlet with a link a reader can open is listed.
    st.citable = citable.filter(m => fetchable(m) || hasArticle(m));
    st.linked = st.citable.some(fetchable);
    return st;
  };

  // In waves, not one at a time: serially one category once took 37 minutes. Reading stops once
  // the feed and its reserves are filled in ranked order; a story is passed over only when no
  // outlet on it may be shown at all.
  const depth = Math.min(candidates.length, READ_DEPTH);
  for (let i = 0; i < depth && got.length < want; i += wave) {
    const batch = candidates.slice(i, Math.min(i + wave, depth));
    const results = await Promise.all(batch.map(readOne));
    results.forEach((r, k) => {
      if (r) got.push({ st: r, idx: i + k });
      else unusable.push(batch[k].lead.title);
    });
  }

  // The ranking alone decides what is published. Whether we could read an article decides only
  // how much the brief says, never whether the story is in (Roy, 2026-10-18): material used to
  // rank first, so an easy-to-fetch story could push out a more important one we could only
  // see the headline of.
  const ranked = [...got].sort((a, b) => a.idx - b.idx).map(x => x.st);
  return {
    filled: ranked.slice(0, top), reserves: ranked.slice(top, want),
    attempted: [...attempted], droppedNoBody: unusable,
  };
}

// One block per story, carrying only outlets we actually read — with their text — plus the
// other outlets that carried it, by link only, so they can be cited but not drawn on.
function buildStoryBlocks(list, offset, urlSet) {
  return list.map((st, i) => {
    const label = st.outletCount >= 4 ? `[${st.outletCount} OUTLETS — MAJOR STORY] `
                : st.outletCount >= 2 ? `[${st.outletCount} OUTLETS] ` : '';
    const accounts = st.readable.map(m => {
      if (fetchable(m) && m.link) urlSet.add(m.link);
      const text = hasArticle(m) ? (m.snippet || '').trim() : descriptionOf(m);
      return `  — ${m.source}${fetchable(m) ? ` (${m.link})` : ''}\n    ${text}`;
    }).join('\n');
    const others = (st.citable || []).filter(m => !st.readable.includes(m) && fetchable(m) && m.link);
    others.forEach(m => urlSet.add(m.link));
    // The writer is told which kind of story this is, so a thin one stays thin.
    const material = st.material === 'headline'
      ? 'Material: the headline only — no article or description could be retrieved. Write this story from the headline above and nothing else.'
      : st.material === 'description'
        ? "Material: the outlets' short descriptions only, not full articles."
        : 'Material: full articles.';
    const alsoCite = others.length
      ? `\n${st.material === 'headline' ? 'Outlets carrying it (link only — cite them; the headline above is the only material)' : 'Also carried this story (link only — cite them, but use no facts from them)'}:\n${others.map(m => `  — ${m.source} (${m.link})`).join('\n')}`
      : '';
    return `${label}[${offset + i + 1}] ${st.lead.title}\nDate: ${st.lead.date || 'recent'}\n${material}\n`
         + (st.readable.length ? `Accounts from ${st.readable.length} of ${st.outletCount} outlet(s):\n${accounts}` : `Carried by ${st.outletCount} outlet(s): ${(st.outlets || []).join(', ')}`)
         + alsoCite;
  });
}

function storyRetrievalOf(list, blocks) {
  return list.map((st, i) => ({
    rank: i + 1, headline: st.lead.title, outlets: st.outlets, outletCount: st.outletCount,
    accountsRead: st.readable.length, material: st.material || 'article', bodyMissing: st.material !== 'article', reasons: [],
    // A story written from its headline has no readable outlet, so it records the ones it tried
    // instead — which used to leave it with no record at all of why it had no article.
    members: (st.readable.length ? st.readable : (st.citable?.length ? st.citable : st.members || [])).slice(0, 6).map(m => ({
      source: m.source, domain: m.domain, lane: m.lane, url: m.link,
      ingestChars: m.ingestLen ?? null, bodySource: m.bodySource || 'not-attempted',
      bodyFrom: m.bodyFrom || null, bodyReason: m.bodyReason || null,
      finalChars: (m.snippet || '').length, lane5Filled: m.lane5Filled || null,
      headlineSearch: m.headlineSearch || null,
    })),
    alsoCarriedBy: (st.citable || []).filter(m => !st.readable.includes(m)).map(m => m.source),
    contextBlock: blocks[i] || null,
  }));
}

async function contextFromSharedPool(category, day, language, timeSlot, opts = {}) {
  const pool = await getSharedPool(day, language, timeSlot);

  let candidates = [...(pool.byCategory[category] || [])];

  // A child category also looks at its parent's stories. Almost no outlet has a Football
  // label; most have Sports, and the football stories are in there.
  const parent = parentOf(category);
  if (parent) {
    const have = new Set(candidates);
    const fromParent = (pool.byCategory[parent] || []).filter(st => !have.has(st)).slice(0, 40);
    const belong = await subjectFilter(category, fromParent);
    candidates = [...candidates, ...belong]
      .sort((a, b) => (b.outletCount - a.outletCount) || (b.publishedAt - a.publishedAt));
  }

  const shortlist = candidates.slice(0, 30);
  const { filled, reserves, attempted, droppedNoBody } = await readUntilFilled(shortlist, { exclude: opts.exclude });

  const offeredUrls = new Set();
  const storyBlocks = buildStoryBlocks(filled, 0, offeredUrls);
  const reserveUrls = new Set();
  const reserveBlocks = buildStoryBlocks(reserves, 0, reserveUrls);

  const articlesOut = [...filled, ...reserves].map(st => ({
    title: st.lead.title, source: st.lead.source, date: st.lead.date, url: st.lead.link,
    snippet: st.lead.snippet, lane: st.lead.lane, outletCount: st.outletCount,
    domain: st.lead.domain, storyOutlets: st.outlets, memberCount: st.members.length,
    bodySource: st.lead.bodySource || 'not-attempted', bodyFrom: st.lead.bodyFrom || null,
    bodyReason: st.lead.bodyReason || null,
  }));

  return {
    context: storyBlocks.join('\n\n'),
    offeredUrls: [...offeredUrls],
    // Read and ready, but not given to the writer unless a published story has to be replaced.
    reserveContext: reserveBlocks.join('\n\n'),
    reserveBlocks,
    reserveUrls: [...reserveUrls],
    articles: articlesOut,
    stats: {
      source: 'shared-pool',
      pool: pool.stats,
      candidates: candidates.length,
      shortlist: shortlist.length,
      storiesTried: filled.length,
      // Every story is written from what we have of it: an article, a description or a headline.
      storiesRead: filled.length,
      fromArticle: filled.filter(st => st.material === 'article').length,
      fromDescription: filled.filter(st => st.material === 'description').length,
      fromHeadline: filled.filter(st => st.material === 'headline').length,
      headlineOnly: filled.filter(st => st.material === 'headline').length,
      googleDecoded: googleDecodeTally.decoded, googleDecodeTried: googleDecodeTally.tried, googleBlocked: !!googleDecodeTally.blocked,
      reservesReady: reserves.length,
      // Now only stories no reader could open at all — paywalled on every outlet.
      droppedForNoBody: droppedNoBody.length,
      droppedForNoBodyTitles: droppedNoBody.slice(0, 12),
      storiesWithMultipleAccounts: filled.filter(st => st.readable.length >= 2).length,
      readAttempts: attempted.length,
      bodiesObtained: attempted.filter(hasArticle).length,
      medianOutletsCited: (() => {
        const l = filled.map(st => st.citable.length).sort((a, b) => a - b);
        return l.length ? l[Math.floor(l.length / 2)] : 0;
      })(),
      lane5: { ...lane5Tally },
      // Serper lookups this category spent, and how many the budget or an empty account refused.
      serperUsed: serperBudget.used, serperSkipped: serperBudget.skipped,
      storyRetrieval: storyRetrievalOf(filled, storyBlocks),
    },
  };
}



// ── Lane 5 — Anthropic's fetcher, for pages our own cannot open ───────────
// Our fetcher identifies as RadioNewsBot/1.0 and Forbes answers it with 403 every time —
// ten of AI's twelve stories died on exactly that. Anthropic's server-side web_fetch is a
// different client with its own standing, and it is served where we are not: tested against
// the same Forbes URL, ours got 403 and web_fetch got the page.
//
// This is not a disguise and not a paywall bypass. We do not pretend to be a browser, and a
// paywalled outlet stays refused — web_fetch is served whatever the publisher serves it.
// It runs only where our own attempt already failed, so it fills gaps rather than replacing
// a fetcher that works for most of the web.
const LANE5_MODEL = 'claude-haiku-4-5-20251001';

// Whether lane 5 is worth a fetch for this outlet, learned from what it has actually opened.
// Measured: Forbes and LBCI it gets into every time; the Guardian refuses it while letting our
// own fetcher walk in. A domain that has failed repeatedly without a single success is not
// worth $0.007 a try.
const LANE5_MIN_ATTEMPTS = 6;      // give a new outlet a fair run before judging it
async function lane5WorthTrying(domain) {
  if (!domain) return true;
  const h = await lane5History();
  const rec = h[domain];
  if (!rec || rec.tried < LANE5_MIN_ATTEMPTS) return true;
  return rec.won > 0;
}

let _lane5HistCache = { at: 0, data: null };
async function lane5History() {
  if (_lane5HistCache.data && Date.now() - _lane5HistCache.at < 10 * 60 * 1000) return _lane5HistCache.data;
  const out = {};
  try {
    const { data } = await supabaseAdmin
      .from('news_summaries')
      .select('retrieval_stats')
      .gte('day', new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10))
      .not('retrieval_stats', 'is', null)
      .limit(400);
    for (const row of data || []) {
      for (const st of (row.retrieval_stats?.stories || [])) {
        for (const m of (st.members || [])) {
          const d = m.domain;
          if (!d) continue;
          const wasLane5 = m.bodySource === 'claude-fetch' || /lane5-/.test(m.bodyReason || '');
          if (!wasLane5) continue;
          out[d] = out[d] || { tried: 0, won: 0 };
          out[d].tried++;
          if (m.bodySource === 'claude-fetch') out[d].won++;
        }
      }
    }
  } catch (e) {
    console.warn('Could not read lane 5 history — trying every outlet:', e.message);
  }
  _lane5HistCache = { at: Date.now(), data: out };
  return out;
}
let lane5Tally = { attempted: 0, succeeded: 0, chars: 0, byOutlet: {}, byPrevReason: {}, skipped: 0, skippedOutlets: [] };
const resetLane5Tally = () => { lane5Tally = { attempted: 0, succeeded: 0, chars: 0, byOutlet: {}, byPrevReason: {}, skipped: 0, skippedOutlets: [] }; };

async function fetchBodyViaClaude(url, outlet) {
  const r = await fetchAnthropic({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'web-fetch-2025-09-10',
    },
    body: JSON.stringify({
      model: LANE5_MODEL,
      max_tokens: 2000,
      tools: [{ type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 1 }],
      messages: [{ role: 'user', content:
        `Fetch ${url} and return the article's body text only — the reporting itself. `
        + `Do not summarise, do not add commentary, and leave out navigation, adverts, `
        + `newsletter prompts, cookie notices and related-article lists. `
        + `If the page is a paywall, a login wall, an error or otherwise carries no article, `
        + `reply with exactly: NO_ARTICLE` }],
    }),
    signal: AbortSignal.timeout(45000),
  }, { contentType: 'article_fetch' });
  if (!r.ok) return { text: null, reason: `claude-http-${r.status}` };
  const d = await r.json();
  // Only what follows a successful fetch is the article. The reply also carries the model's own
  // words — "I'll fetch that URL for you." before the fetch, "I was unable to access the URL…"
  // after a failed one — and all of it was being joined and kept: an MTV Lebanon account on
  // 17 Oct began "I'll fetch that article for you.", and a failure explained at length would
  // have passed as an article (2026-10-18).
  const blocks = d.content || [];
  const at = blocks.map(c => c.type).lastIndexOf('web_fetch_tool_result');
  if (at < 0) return { text: null, reason: 'claude-no-fetch' };
  if (blocks[at].content?.type !== 'web_fetch_result') return { text: null, reason: `claude-${blocks[at].content?.error_code || 'fetch-error'}` };
  const text = blocks.slice(at + 1).filter(c => c.type === 'text').map(c => c.text).join('').trim();
  if (!text || /^NO_ARTICLE/i.test(text)) return { text: null, reason: 'claude-no-article' };
  if (text.length < 250) return { text: null, reason: 'claude-too-short' };
  return { text: text.slice(0, 4000), reason: 'ok' };
}

// Second chance for the members a normal read could not open. Paywalled outlets are not
// offered one: the rule is that they are excluded everywhere, and asking a different client
// to try the same locked door would be the opposite of that.
async function enrichViaLaneFive(articles, limit = 12) {
  // Both the members we tried and failed, and the ones we never tried because our own
  // robots check said no. AP News is the case that matters: its robots.txt allows everyone
  // (`Disallow:` with nothing after it) and it still answers our fetcher with 403, so it was
  // marked unreadable and skipped before any attempt — lane 5 never saw it. Reuters, which
  // really does disallow every bot, will simply be refused, which is the correct outcome.
  const byLink = new Map();
  for (const a of articles) {
    if (!a.link || isPaywalledDomain(a.domain)) continue;
    if (a.bodySource !== 'none' && a.bodySource !== 'not-attempted') continue;
    if ((a.snippet || '').length > 400) continue;          // already has prose
    if (!byLink.has(a.link)) byLink.set(a.link, a);
  }
  const shortlist = [...byLink.values()].slice(0, limit * 2);
  const verdicts = await Promise.all(shortlist.map(a => lane5WorthTrying(a.domain)));
  const skipped = shortlist.filter((_, i) => !verdicts[i]);
  if (skipped.length) {
    lane5Tally.skipped = skipped.length;
    lane5Tally.skippedOutlets = [...new Set(skipped.map(a => a.source))];
  }
  const targets = shortlist.filter((_, i) => verdicts[i]).slice(0, limit);
  if (!targets.length) return 0;

  let won = 0;
  await Promise.all(targets.map(async (a) => {
    const before = a.bodyReason || 'unknown';
    lane5Tally.attempted++;
    lane5Tally.byPrevReason[before] = (lane5Tally.byPrevReason[before] || 0) + 1;
    try {
      // The story's own link may be a Google redirect; prefer a real publisher URL if the
      // resolution step found one earlier.
      const url = /(^|\.)google\.com/.test(new URL(a.link).hostname) ? (a.resolvedUrl || null) : a.link;
      if (!url) { a.bodyReason = before + ' + lane5-no-publisher-url'; return; }
      const got = await fetchBodyViaClaude(url, a.source);
      // The same test as a page we read ourselves: the text has to be about this article.
      const off = got.text && a.title && (headlineShare(got.text, a.title) ?? 1) < TEXT_MATCH_MIN;
      const text = off ? null : got.text, reason = off ? 'text-mismatch' : got.reason;
      if (text) {
        a.snippet = text;
        a.link = url;
        a.bodySource = 'claude-fetch';
        a.bodyFrom = a.source;
        a.bodyReason = null;
        a.lane5Filled = before;          // what lane 5 rescued, and from which failure
        won++; lane5Tally.succeeded++; lane5Tally.chars += text.length;
        lane5Tally.byOutlet[a.source] = (lane5Tally.byOutlet[a.source] || 0) + 1;
      } else {
        a.bodyReason = before + ' + lane5-' + reason;
      }
    } catch (e) {
      a.bodyReason = before + ' + lane5-' + (e.name === 'TimeoutError' ? 'timeout' : 'error');
    }
  }));
  return won;
}

// Enrich the stories we are actually going to write about. `variants` carries the other
// outlets that ran the same story, so when the first one blocks us we try a sibling that
// does not — a story on both Khaleej Times (blocks Claude) and The National (does not)
// should be read from The National and credited to both.
async function enrichWithBodies(articles, limit = 12) {
  const targets = articles.slice(0, limit);
  // A description is kept whenever a page offers one, so a story whose article cannot be read
  // can still be written from the outlet's own summary of it.
  const keepDescription = (a, d) => { if (d && d.length > (a.description || '').length) a.description = d; };
  await Promise.all(targets.map(async (a) => {
    if ((a.snippet || '').length > 400) { a.bodySource = 'feed'; return; }   // lane 1 already gave us prose
    // A Google redirect becomes the publisher's own link first: free, and it is what makes the
    // page — and its description — readable at all, and the story citable.
    if (!fetchable(a)) {
      const real = await decodeGoogleNewsUrl(a.link, a.domain);
      if (real) { a.link = real; a.resolvedVia = 'google-decode'; }
    }
    const candidates = [{ link: a.link, source: a.source }, ...(a.variants || [])];
    for (const c of candidates) {
      const { text, description, reason } = await fetchArticleBody(c.link, a.title);
      if (c.link === a.link) keepDescription(a, description);
      if (text) {
        a.snippet = text;
        a.bodySource = c.link === a.link ? 'fetched' : 'sibling';
        a.bodyFrom = c.source;
        return;
      }
      a.bodyReason = reason;
    }
    // Nothing openable among them — which for a lane-2 story is every candidate, since they
    // all point at Google. Ask Serper where this specific article lives, then read that.
    if (a.domain) {
      const search = fetchable(a) ? null : await resolveArticleUrl(a.domain, a.title);
      if (search) a.headlineSearch = search.url ? `found ${search.url}` : search.outcome;
      const real = search?.url || null;
      if (real) {
        const { text, description, reason } = await fetchArticleBody(real, a.title);
        keepDescription(a, description);
        if (text) {
          a.snippet = text;
          a.link = real;              // keep the real URL: Coverage should cite the publisher
          a.bodySource = 'resolved';
          a.bodyFrom = a.source;
          return;
        }
        a.resolvedUrl = real;        // lane 5 needs a publisher URL, not a Google redirect
        a.link = real;               // and Coverage can cite it, whatever the page gave us
        a.bodyReason = 'resolved-but-' + reason;
      } else if (!fetchable(a)) {
        a.bodyReason = 'unresolvable';
      }
    }
    a.bodySource = 'none';
  }));
  articles.slice(limit).forEach(a => { if (!a.bodySource) a.bodySource = (a.snippet || '').length > 400 ? 'feed' : 'not-attempted'; });
  return articles;
}

// Coverage may only carry links we handed over. A published digest cited
// "[Financial Times](https://www.ft.com)" and "[Reuters](reuters.com/news/articles/CBMiuAF…)"
// — one an outlet named with no URL, the other a Google token with a publisher domain grafted
// on. The prompt now forbids both; this removes them when it happens anyway, because a rule
// the model is asked to follow is not the same as one it cannot break.
function stripInventedLinks(content, offeredUrls) {
  if (!content || !offeredUrls || !offeredUrls.length) return { content, removed: [] };
  const allowed = new Set(offeredUrls);
  const removed = [];
  const out = content.split('\n').map(line => {
    if (!/^\s*\*\*(Coverage|التغطية|المصادر):\*\*/.test(line)) return line;
    const head = line.slice(0, line.indexOf(':**') + 3);
    const kept = [...line.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)]
      .filter(m => { if (allowed.has(m[2])) return true; removed.push(`${m[1]} → ${m[2]}`); return false; })
      .map(m => `[${m[1]}](${m[2]})`);
    return kept.length ? `${head} ${kept.join(' · ')}` : null;
  }).filter(l => l !== null).join('\n');
  return { content: out, removed };
}

const CORPUS_WINDOW_HOURS = { Morning: 24, Evening: 14 };

// `withSerper` defaults on. Search earns a place here for a reason the first draft of this
// design missed: asking Google for `site:naharnet.com when:1d` and searching Google for
// Lebanon news hit the index differently, so search returns tier-one articles the per-outlet
// query does not. Measured on 12 Sep: six tier-one Lebanese stories — Naharnet and L'Orient,
// both outlets lane 2 already asks by name — appeared only in Serper's results.
//
// What made search unusable before was never the search; it was that its output went
// unfiltered into the digest, which is how a Kyrgyz aggregator ended up cited. Put it behind
// the same allowlist gate lane 3 goes through and it becomes a discovery funnel: good at
// finding, not trusted to choose.
async function buildCorpusContext(category, day, language = 'en', timeSlot = 'Morning', withSerper = true, opts = {}) {
  resetSerperBudget();
  if (TOPICAL_CATEGORIES.includes(category) && await isSharedPoolEnabled()) {
    try {
      return await contextFromSharedPool(category, day, language, timeSlot, opts);
    } catch (e) {
      console.warn(`🗂️  ${category}: shared pool failed (${e.message}) — falling back to the per-category path`);
    }
  }
  return buildCorpusContextPerCategory(category, day, language, timeSlot, withSerper, opts);
}

async function buildCorpusContextPerCategory(category, day, language = 'en', timeSlot = 'Morning', withSerper = true, opts = {}) {
  // ── Who to ask, widened by the category tree ─────────────────────────────
  // The registry was too literal: Football had three outlets because only three had a
  // 'Football' key, while eight more cover football under 'Sports'. So a category also reads
  // its parent's feeds and its children's.
  //
  //   child -> parent   kept as-is. Every football story is a sports story.
  //   parent -> child   kept only if the article is about the child's subject, because a
  //                     sports feed is mostly not football.
  //
  // Each article remembers which category's feed produced it, so that test can be applied
  // after ingestion rather than trusting the feed's name.
  const rel = relatedCategories(category);
  const askFor = [category, ...(rel.parent ? [rel.parent] : []), ...rel.children];
  const seenFeed = new Set();
  const sources = [];
  for (const c of askFor) {
    for (const src of sourcesFor(c, language)) {
      const key = `${src.domain}|${src.feed || 'google'}`;
      if (seenFeed.has(key)) continue;          // one outlet's feed is fetched once
      seenFeed.add(key);
      sources.push({ ...src, forCategory: c });
    }
  }
  const section = GOOGLE_SECTIONS[category];
  let lane4Raw = 0, lane4Error = null, lane4Dropped = { nonTier1: 0, stale: 0 };
  const jobs = [];

  // Lane 1 — the outlet's own feed, where it still runs one.
  for (const s of sources.filter(x => x.lane === 1)) {
    jobs.push(fetchFeedItems(s.feed, s.name, s.domain)
      .then(items => items.map(i => ({ ...i, lane: 1, feedCategory: s.forCategory }))));
  }
  // Lane 2 — the outlet via Google, by name.
  for (const s of sources.filter(x => x.lane === 2)) {
    jobs.push(fetchFeedItems(googleOutletFeedUrl(s.domain, s.gl, s.lang), s.name, s.domain)
      // snippet dropped: Google's <description> is a link whose text is the headline and the
      // publisher, which survives a length check while telling us nothing the title does not.
      .then(items => items.map(i => ({ ...i, lane: 2, feedCategory: s.forCategory,
                                      title: splitGoogleTitle(i.title).title, snippet: '' }))));
  }
  // Lane 3 — Google's section, advisory. Publisher comes from the title suffix, and any
  // outlet not on the allowlist is dropped below, so this cannot smuggle anyone in.
  if (section) {
    jobs.push(fetchFeedItems(googleSectionFeedUrl(section, language), '', '')
      .then(items => items.map(i => {
        const { title, publisher } = splitGoogleTitle(i.title);
        return { ...i, lane: 3, title, source: publisher, snippet: '' };
      })));
  }

  // Lane 4 — Serper, as a discovery funnel. Everything it returns is matched against the
  // registry by domain below and dropped otherwise, so it can contribute articles but never
  // an outlet we have not vetted.
  if (withSerper) {
    const catQuery = language === 'ar'
      ? (ARABIC_CATEGORY_QUERIES[category] || category)
      : (CATEGORY_SEARCH_QUERIES[category] || category);
    jobs.push(
      buildSearchContext(catQuery, day, language, REGIONAL_CATEGORIES_SET.has(category), category)
        .then(r => {
          lane4Raw = (r.articles || []).length;
          return (r.articles || []).map(a => ({
            title: a.title, link: a.url, source: a.source, domain: '',
            date: a.date || '', publishedAt: null, snippet: a.snippet || '', lane: 4,
          }));
        })
        // Logged, not swallowed. A silent catch here is what made lane 4 look like it was
        // contributing nothing when the real answer was something else entirely.
        .catch(e => { lane4Error = e.message; return []; })
    );
  }

  const raw = (await Promise.all(jobs)).flat();

  // ── Tier-one at ingestion ────────────────────────────────────────────────
  // Lanes 1 and 2 are tier-one by construction — we named the outlet. Lane 3 is not, so
  // its items are matched against the registry by publisher name and dropped otherwise.
  // This is the line that makes an Open.kg or a Killeen Daily Herald impossible rather
  // than merely filtered out at the end.
  const byName = new Map(TIER1_SOURCES.map(s => [s.name.toLowerCase(), s]));
  const kept = [];
  let droppedNonTier1 = 0, droppedStale = 0, droppedOffLang = 0;
  const cutoff = Date.now() - (CORPUS_WINDOW_HOURS[timeSlot] || 24) * 3600 * 1000;

  let droppedOffSubject = 0, widenedIn = 0;
  for (const a of raw) {
    // An article that arrived through the PARENT's feed has to earn its place here: a sports
    // feed is mostly not football. One that arrived through a CHILD's feed is already inside
    // this category by definition and passes untested.
    if (a.feedCategory && a.feedCategory !== category) {
      if (a.feedCategory === rel.parent) {
        if (!belongsToChild(category, a.title, a.outletCategories)) { droppedOffSubject++; continue; }
        widenedIn++;
      } else if (rel.children.includes(a.feedCategory)) {
        widenedIn++;
      }
    }
    if (a.lane === 3) {
      const hit = byName.get((a.source || '').toLowerCase());
      if (!hit) { droppedNonTier1++; continue; }
      a.domain = hit.domain;
    }
    if (a.lane === 4) {
      // Serper returns a real publisher URL, so match on domain — stricter and less
      // ambiguous than the name matching lane 3 needs.
      const hit = sourceForUrl(a.link);
      if (!hit) { droppedNonTier1++; lane4Dropped.nonTier1++; continue; }
      a.domain = hit.domain;
      a.source = hit.name;
      // Serper's own age label is the only freshness signal its articles carry.
      if (!isArticleFresh(a.date)) { droppedStale++; lane4Dropped.stale++; continue; }
    }
    // Freshness from a real publish timestamp, not a search engine's crawl date.
    if (a.publishedAt && a.publishedAt < cutoff) { droppedStale++; continue; }
    // Keep the English feed English and the Arabic feed Arabic.
    const isAr = titleIsArabic(a.title);
    if (language === 'ar' ? !isAr : isAr) { droppedOffLang++; continue; }
    kept.push(a);
  }

  // ── Dedupe ───────────────────────────────────────────────────────────────
  // Same story reached by two lanes is one row. Keyed on the title, because the URLs
  // differ by lane — a publisher link from lane 1 and a Google redirect from lane 2 are
  // the same article. Lane 1 wins ties: it carries the most text.
  const seen = new Map();
  for (const a of kept.sort((x, y) => x.lane - y.lane)) {
    const key = (a.title || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, '').slice(0, 70);
    if (!key) continue;
    if (seen.has(key)) {
      const first = seen.get(key);
      first.alsoSeenIn.add(a.lane);
      // Kept so a blocked outlet can fall back to one that allows reading.
      if (a.link !== first.link) first.variants.push({ link: a.link, source: a.source, domain: a.domain });
      continue;
    }
    seen.set(key, { ...a, alsoSeenIn: new Set([a.lane]), variants: [] });
  }
  const articles = [...seen.values()];

  // ── Group into stories ───────────────────────────────────────────────────
  // The step that was missing, and the one that made everything downstream wrong.
  //
  // Dedupe above only merges IDENTICAL headlines, which is the right job for "the same
  // article arrived via two lanes" and no use at all for "sixteen outlets covered the same
  // event in their own words". Twelve articles about the Saudi pipeline attack produced
  // twelve distinct keys. computeEchoScores knew they were one story — it scored each of
  // them 13 to 16 — but it only ever wrote a number onto each article and never grouped
  // them, so the knowledge was thrown away between the two steps.
  //
  // Consequences, all of which this fixes: ranking was dominated by whichever event had the
  // most variants, so the top twelve slots were one story; the body-fetch budget went twelve
  // times to that story and never to anything else that happened; and **Perspectives
  // differ** — which must contrast how named outlets framed the same event — had no way to
  // see that AP, Al Jazeera and the Economist were describing one thing.
  const stories = [];
  for (const a of articles) {
    const toks = groupTokens(a.title);
    if (toks.size < 2) { stories.push({ lead: a, members: [a], tokens: new Set(toks), memberTokens: [toks] }); continue; }
    // Three shared significant words, not two. Two is what computeEchoScores uses for a
    // loose "is this echoed" signal; for merging it is too eager — "Saudi" plus "Iran" would
    // fold unrelated stories together, and a wrong merge silently deletes a story. And three
    // with one article of the story, not with every word the story has gathered (see joinsStory).
    const hit = stories.find(st => joinsStory(toks, st));
    if (hit) {
      hit.members.push(a);
      hit.memberTokens.push(toks);
      toks.forEach(t => hit.tokens.add(t));
      // The lead is the member most worth reading: prose already in hand beats a headline,
      // and a fetchable publisher URL beats a Google redirect we cannot resolve.
      const better = (x, y) => ((x.snippet || '').length > 400 ? 2 : 0) + (x.lane <= 1 ? 1 : 0)
                             > ((y.snippet || '').length > 400 ? 2 : 0) + (y.lane <= 1 ? 1 : 0);
      if (better(a, hit.lead)) hit.lead = a;
    } else {
      stories.push({ lead: a, members: [a], tokens: new Set(toks), memberTokens: [toks] });
    }
  }

  // A story's weight is the number of DISTINCT OUTLETS carrying it — not the number of
  // articles, so one outlet filing five updates does not outrank five outlets filing once.
  for (const st of stories) {
    // Paywalled outlets are excluded from the story's identity entirely — not named and not
    // counted. Counting them inflated the [N OUTLETS] label above the number of citable
    // sources, and the model closed that gap by inventing URLs: a real digest cited
    // "[Financial Times](https://www.ft.com)" because the label promised seven outlets and
    // only three came with links.
    st.outlets = [...new Set(st.members.filter(m => !isPaywalledDomain(m.domain))
                                       .map(m => m.source).filter(Boolean))];
    st.outletCount = st.outlets.length;
    st.paywalledOutlets = [...new Set(st.members.filter(m => isPaywalledDomain(m.domain))
                                                .map(m => m.source).filter(Boolean))];
    st.publishedAt = Math.max(...st.members.map(m => m.publishedAt || 0));
  }
  stories.sort((a, b) => (b.outletCount - a.outletCount) || (b.publishedAt - a.publishedAt));

  // A story carried only by paywalled outlets has no source a reader can open, so it is
  // dropped here rather than published with an empty Coverage line — the twelfth slot goes
  // to the next story instead. Measured when the paywall rule first landed: three of the
  // twelve Technology stories came out with zero accounts because WSJ and Bloomberg were
  // the only outlets on them.
  let droppedPaywallOnly = 0;
  const droppedPaywallOnlyByOutlets = {};   // so a drop that costs a well-carried story is visible
  for (let i = stories.length - 1; i >= 0; i--) {
    if (!stories[i].members.some(m => !isPaywalledDomain(m.domain))) {
      const n = stories[i].outletCount || 1;
      droppedPaywallOnlyByOutlets[n] = (droppedPaywallOnlyByOutlets[n] || 0) + 1;
      stories.splice(i, 1);
      droppedPaywallOnly++;
    }
  }

  // ── Read the stories we are going to write about ─────────────────────────
  // The same reader as the shared pool: down the ranked list until there are twelve stories
  // with real article text plus spares. This path used to read its top twelve, keep whatever
  // came back, and then hand the writer every grouped story in the pool — hundreds of them with
  // nothing but a headline — so a regional digest could be written almost entirely from titles.
  // enrichWithBodies overwrites a.snippet with the fetched body, so what each lane handed us at
  // ingestion is recorded first or it is lost.
  for (const a of articles) a.ingestLen = (a.snippet || '').trim().length;
  // A regional outlet's listing carries its world news too, and the writer discards anything
  // not about the region. Now that nothing is dropped for want of an article, an off-region
  // story would take a slot and then vanish — so the region is checked before reading.
  let offRegion = 0;
  let toRank = stories;
  if (REGIONAL_CATEGORIES_SET.has(category)) {
    const head = stories.slice(0, READ_DEPTH);
    const kept = await regionFilter(category, head);
    offRegion = head.length - kept.length;
    toRank = kept;
  }
  const { filled, reserves, attempted, droppedNoBody } = await readUntilFilled(toRank, { exclude: opts.exclude });
  const toRead = attempted;
  if (lane5Tally.attempted) {
    console.log(`🌐 ${category}: lane 5 tried ${lane5Tally.attempted} page(s) our fetcher could not open, `
      + `got ${lane5Tally.succeeded} — ${Object.entries(lane5Tally.byOutlet).map(([k, v]) => `${k} x${v}`).join(', ') || 'none'}`);
  }

  // Flattened back to an article list for the callers that still expect one, lead first so
  // the ordering reflects stories rather than duplicates.
  const articlesOut = stories.map(st => ({ ...st.lead, outletCount: st.outletCount,
    storyOutlets: st.outlets, memberCount: st.members.length }));

  // Only stories with article text reach the writer. A story we could not read is not handed
  // over marked "headline only" any more — it is passed over, and the next one takes its place.
  const offeredUrls = new Set();
  const storyBlocks = buildStoryBlocks(filled, 0, offeredUrls);
  const reserveUrls = new Set();
  const reserveBlocks = buildStoryBlocks(reserves, 0, reserveUrls);
  const context = storyBlocks.join('\n\n');

  return {
    context,
    offeredUrls: [...offeredUrls],
    reserveContext: reserveBlocks.join('\n\n'),
    reserveBlocks,
    reserveUrls: [...reserveUrls],
    articles: articlesOut.map(a => ({
      title: a.title, source: a.source, date: a.date, url: a.link,
      snippet: a.snippet, lane: a.lane, outletCount: a.outletCount, domain: a.domain,
      storyOutlets: a.storyOutlets, memberCount: a.memberCount,
      bodySource: a.bodySource || 'not-attempted', bodyFrom: a.bodyFrom || null, bodyReason: a.bodyReason || null,
    })),
    stats: {
      fetched: raw.length,
      kept: articlesOut.length,
      articlesBeforeGrouping: articles.length,
      storiesAfterGrouping: stories.length,
      droppedNonTier1, droppedStale, droppedOffLang, droppedPaywallOnly, droppedPaywallOnlyByOutlets,
      // How much the category tree contributed, and what it cost to keep it on-subject.
      widenedIn, droppedOffSubject, askedCategories: askFor, offRegion,
      // What lane 5 filled, and which failure it filled it from.
      lane5: { ...lane5Tally },
      // Serper lookups this category spent, and how many the budget or an empty account refused.
      serperUsed: serperBudget.used, serperSkipped: serperBudget.skipped,
      dedupedAway: kept.length - articles.length,
      groupedAway: articles.length - stories.length,
      byLane: articlesOut.reduce((m, a) => (m[a.lane] = (m[a.lane] || 0) + 1, m), {}),
      outlets: [...new Set(articlesOut.map(a => a.source))].length,
      lane4: { requested: withSerper, raw: lane4Raw, error: lane4Error, dropped: lane4Dropped,
               survived: articlesOut.filter(a => a.lane === 4).length },
      // How often we are writing from a headline alone — the number Roy asked to see.
      body: toRead.reduce((m, a) => {
        m[a.bodySource || 'none'] = (m[a.bodySource || 'none'] || 0) + 1;
        return m;
      }, {}),
      // What was handed to the writer, and what each story was written from.
      storiesTried: filled.length,
      storiesWithMultipleAccounts: filled.filter(st => st.readable.length >= 2).length,
      storiesRead: filled.length,
      fromArticle: filled.filter(st => st.material === 'article').length,
      fromDescription: filled.filter(st => st.material === 'description').length,
      fromHeadline: filled.filter(st => st.material === 'headline').length,
      headlineOnly: filled.filter(st => st.material === 'headline').length,
      googleDecoded: googleDecodeTally.decoded, googleDecodeTried: googleDecodeTally.tried, googleBlocked: !!googleDecodeTally.blocked,
      reservesReady: reserves.length,
      // Now only stories no reader could open at all — paywalled on every outlet.
      droppedForNoBody: droppedNoBody.length,
      droppedForNoBodyTitles: droppedNoBody.slice(0, 12),
      // What each lane contributes, split into what it hands over at ingestion versus what
      // it yields once we try to read it. The distinction matters: no lane returns article
      // bodies — lane 1 returns a blurb, lanes 2 and 3 return nothing, and every real body
      // comes from step 7 fetching a URL that the lane made openable.
      laneYield: [1, 2, 3, 4].map(lane => {
        const ing = articles.filter(a => a.lane === lane);
        const att = toRead.filter(a => a.lane === lane);
        const got = (a) => ['feed', 'fetched', 'sibling', 'resolved'].includes(a.bodySource);
        return {
          lane,
          headlines:      ing.length,
          withAnyText:    ing.filter(a => (a.ingestLen || 0) > 0).length,
          withRealBody:   ing.filter(a => (a.ingestLen || 0) > 400).length,
          readAttempted:  att.length,
          bodiesObtained: att.filter(got).length,
          medianIngestChars: (() => {
            const l = ing.map(a => a.ingestLen || 0).sort((x, y) => x - y);
            return l.length ? l[Math.floor(l.length / 2)] : 0;
          })(),
        };
      }),
      storyRetrieval: storyRetrievalOf(filled, storyBlocks),
      bodyFailures: toRead.filter(a => a.bodySource === 'none')
        .map(a => ({ source: a.source, reason: a.bodyReason || 'unknown', title: (a.title || '').slice(0, 60) })),
      // Per lane, because the overall median is misleading: lane 2 carries no body text at
      // all, so a pool that is mostly lane 2 looks thin even when its lane-1 half is rich.
      medianTextByLane: [1, 2, 3].reduce((m, lane) => {
        const l = articles.filter(a => a.lane === lane).map(a => (a.snippet || '').length).sort((x, y) => x - y);
        if (l.length) m[lane] = l[Math.floor(l.length / 2)];
        return m;
      }, {}),
    },
  };
}

// ─── Feature flag — set to false to revert to single-content generation ───────
const GENERATE_STORIES_CONTENT = true;

// Every provider response is accounted for at the transport, before validation can fail.
const eveningCheckpoint=createEveningCheckpoints({supabase:supabaseAdmin,revision:process.env.RENDER_GIT_COMMIT||'evening-reuse-v1',onStorageFailure:()=>paidAPIGuard.stop('checkpoint_storage_failure')});
const writeUsage = createUsageWriter(supabaseAdmin);
const trackUsage = async row => {const saved=await writeUsage(row);if(!saved)paidAPIGuard.stop('accounting_write_failed');return saved;};
async function trackVoyageUsage(data){
 const tokens=Number(data.usage?.total_tokens||0);if(!tokens)return;
 const ctx=currentUsageContext(),cost=tokens*.02/1e6;
 await trackUsage({service:'voyage',model:'voyage-3-lite',input_tokens:tokens,output_tokens:0,token_cost_usd:cost,search_cost_usd:0,estimated_cost_usd:cost,category:ctx.category||null,time_slot:ctx.timeSlot||null,language:ctx.language||null,content_type:'embeddings',usage_metadata:{day:ctx.day,price_per_million:.02},created_at:new Date().toISOString()});
}
const fetchAnthropic = createTrackedAnthropicFetch({ trackUsage });
const storyAnimations = createStoryAnimations({
  enabled: false, // Roy reserved Anthropic credit for news; illustrated prototypes use image generation + Remotion.
  supabase: supabaseAdmin, callModel: callClaude,
  sentences: text => typeof Intl.Segmenter === 'function'
    ? [...new Intl.Segmenter(/[\u0600-\u06ff]/.test(text) ? 'ar' : 'en', { granularity: 'sentence' }).segment(text)].map(s => s.segment.trim()).filter(Boolean)
    : sentencesOf(text),
  parseStories: row => {
    const digest = parseStoriesForTTS(row.content || row.stories_content);
    const cards = parseStoriesForTTS(row.stories_content);
    const norm = h => h.toLowerCase().replace(/[^a-z0-9؀-ۿ]/g, '').slice(0,40);
    const byHeadline = new Map(cards.map(st => [norm(st.headline),st]));
    return digest.map((st,i) => buildStoryScript(byHeadline.get(norm(st.headline)) || (cards.length === digest.length ? cards[i] : st)));
  },
});
storyAnimations.register(app);
const illustrationParser=row=>{const full=parseStoriesForTTS(row.content||row.stories_content),cards=parseStoriesForTTS(row.stories_content);const norm=s=>s.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');const byHeadline=new Map(cards.map(st=>[norm(st.headline),st]));return full.map(st=>{const card=byHeadline.get(norm(st.headline))||st;const summary=buildStoryScript(card);return{headline:st.headline,summary,sourceText:storyEvidence(row.content||row.stories_content,st.headline,summary)};});};
const worldIllustrations=createDailyIllustrations({supabase:supabaseAdmin,parseStories:illustrationParser,trackUsage,trial:{day:TRIAL_DAY,slot:'Morning',categories:DEFAULT_CATEGORIES,maxJobs:216}});
worldIllustrations.register(app);
const dailyMotion=createDailyMotion({supabase:supabaseAdmin,callStructured:callPilotStructured,externalLookup:worldIllustrations.lookup,skipGenerationCategories:['World News'],
  enabled:false, // Superseded paid pipeline: only World image generation is enabled during testing. Existing lookups remain available.
  parseStories:row=>{const full=parseStoriesForTTS(row.content||row.stories_content),cards=parseStoriesForTTS(row.stories_content);const norm=s=>s.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');const byHeadline=new Map(cards.map(st=>[norm(st.headline),st]));return full.map(st=>{const card=byHeadline.get(norm(st.headline))||st;const summary=buildStoryScript(card);return{headline:st.headline,summary,sourceText:storyEvidence(row.content||row.stories_content,st.headline,summary)};});},
  publicOrigin:process.env.DAILY_MOTION_PUBLIC_ORIGIN||'https://the-ai-rundown-backend.onrender.com'});
dailyMotion.register(app);

// One fixed World edition pilot, explicitly requested by Roy. No consumer trigger,
// no ongoing generation, no live-feed publication; durable claim prevents re-spend.
const worldStoryboardPilot = createWorldPilot({supabase:supabaseAdmin,callModel:callClaude,parseStories:parseStoriesForTTS});
worldStoryboardPilot.register(app);
async function callPilotStructured({prompt,schema,maxTokens,model,details,images=[]}){
  const response=await fetchAnthropic({method:'POST',headers:{'Content-Type':'application/json','x-api-key':process.env.ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01'},
    body:JSON.stringify({model,max_tokens:maxTokens,messages:[{role:'user',content:images.length?[{type:'text',text:prompt},...images.map(i=>({type:'image',source:{type:'base64',media_type:i.mediaType,data:i.base64}}))]:prompt}],output_config:{format:{type:'json_schema',schema}}})},details);
  if(!response.ok)throw Error('Structured model request failed '+response.status+' '+JSON.stringify(await response.json()));
  return response.json();
}
const repairV3=createRepairV3({supabase:supabaseAdmin,callStructured:callPilotStructured});
repairV3.register(app);
const stagedPilot=createStagedPilot({supabase:supabaseAdmin,callStructured:callPilotStructured});
stagedPilot.register(app);
const remotionComparison=createRemotionComparison({supabase:supabaseAdmin,callStructured:callPilotStructured});
remotionComparison.register(app);
const comparisonRepair=createComparisonRepair({supabase:supabaseAdmin,callStructured:callPilotStructured});
comparisonRepair.register(app);
const shortComparison=createShortComparison({supabase:supabaseAdmin,callStructured:callPilotStructured});
shortComparison.register(app);
const directTest=createDirectTest({supabase:supabaseAdmin,callStructured:callPilotStructured});
directTest.register(app);
const haikuRefinement=createHaikuRefinement({supabase:supabaseAdmin,callStructured:callPilotStructured});
haikuRefinement.register(app);
const sonnetFirstPass=createSonnetFirstPass({supabase:supabaseAdmin,callStructured:callPilotStructured});
sonnetFirstPass.register(app);
const terraFirstPass=createTerraFirstPass({supabase:supabaseAdmin});
terraFirstPass.register(app);
const illustrationPilot=createIllustrationPilot({supabase:supabaseAdmin});
illustrationPilot.register(app);
const illustrationLow=createIllustrationPilot({supabase:supabaseAdmin,profile:'low'});
illustrationLow.register(app);



async function callClaude(prompt, maxTokens = 4000, retries = 3, details = {}) {
  return callClaudeMessages([{ role: 'user', content: prompt }], maxTokens, retries, details);
}

// The digest and the audit read the same article text minutes apart. Sent as two plain
// prompts that is 470k + 439k input tokens a run, the audit paying full price to re-read what
// the digest just read. Split into a cached prefix and a per-task tail, the second call reads
// the cache at a tenth of the rate. The prefix must be byte-identical and is the FIRST block.
async function callClaudeCached(cachedPrefix, tail, maxTokens = 4000, retries = 3, details = {}) {
  return callClaudeMessages([{ role: 'user', content: [
    { type: 'text', text: cachedPrefix, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: tail },
  ] }], maxTokens, retries, details);
}

async function callClaudeMessages(messages, maxTokens = 4000, retries = 3, details = {}) {
  const response = await fetchAnthropic({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: maxTokens,
      messages
    })
  }, details);

  if (response.status === 429 && retries > 0) {
    const retryAfter = parseInt(response.headers.get('retry-after') || '65', 10);
    console.log(`⏳ Rate limited. Waiting ${retryAfter}s (${retries} retries left)...`);
    await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
    return callClaudeMessages(messages, maxTokens, retries - 1, details);
  }
  if (!response.ok) {
    const errData = await response.json();
    throw new Error(`Claude API error: ${response.status} - ${JSON.stringify(errData)}`);
  }
  return response.json();
}

// One call, continued until the model stops because it is finished rather than because it ran
// out of room. Before this, generateNews asked for 12 stories inside a 5,000-token ceiling and
// nobody read stop_reason: Business published 5 of its 12, Sports was cut mid-tennis-score
// ("Brandon Nakashima's 6-1, 3-6, 10-"), World News ended on "confidence that they". The
// retrieval work for the missing stories had already been paid for.
async function callClaudeComplete(prompt, maxTokens, { maxContinuations = 3, label = '', cachedPrefix = null, details = {} } = {}) {
  const first = cachedPrefix
    ? [{ type: 'text', text: cachedPrefix, cache_control: { type: 'ephemeral' } }, { type: 'text', text: prompt }]
    : prompt;
  const messages = [{ role: 'user', content: first }];
  let text = '', usage = { input_tokens: 0, output_tokens: 0 }, continuations = 0;

  for (;;) {
    const data = await callClaudeMessages(messages, maxTokens, 3, details);
    const part = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    text += part;
    addAnthropicUsage(usage, data.usage);

    if (data.stop_reason !== 'max_tokens' || continuations >= maxContinuations) {
      if (data.stop_reason === 'max_tokens') {
        console.warn(`✂️  ${label}: still truncated after ${continuations} continuation(s) — output may be incomplete`);
      }
      return { text, usage, truncated: data.stop_reason === 'max_tokens', continuations };
    }
    // Hand back everything written so far and ask for the remainder. Assistant prefill means
    // the model resumes mid-document instead of starting a second, overlapping digest.
    continuations++;
    console.log(`↪️  ${label}: hit the token ceiling, asking for the rest (${continuations})`);
    // The API rejects an assistant prefill that ends in whitespace, and a chunk cut mid-word
    // rejoins badly ("ph" + " ytoplankton"). Rewinding to the last line break costs a few
    // words and makes the seam land where a seam is invisible.
    const cut = text.lastIndexOf('\n');
    if (cut > text.length - 400 && cut > 0) text = text.slice(0, cut);
    text = text.replace(/\s+$/, '');
    messages.length = 1;                 // keep the original user turn, prefix and all
    messages.push({ role: 'assistant', content: text });
  }
}

// Detect when Claude returned an error/refusal instead of a news digest
function isClaudeErrorResponse(text) {
  const errorPhrases = [
    'no search results',
    'search results.*empty',
    'search results.*section is empty',
    'no articles.*provided',
    'haven\'t provided any',
    'i notice that no',
    'i appreciate.*but i notice',
    'i appreciate.*however.*i notice',
    'i appreciate.*but i\'m unable',
    'unable to complete this task',
    'no actual.*search results',
    'articles.*provided in your message',
    'actual content to synthesize',
    'no content.*to.*synthesize',
    'results section is empty',
    'please provide.*articles',
    'would need.*actual',
    'i don\'t see any search',
    'i notice.*no search',
  ];
  const lower = text.toLowerCase().slice(0, 600);
  return errorPhrases.some(p => new RegExp(p).test(lower));
}

// Post-process generated digest: strip non-tier-1 outlets from every Coverage: line.
// Keeps the content Claude wrote; only filters what gets attributed and displayed.
// If a story has zero tier-1 sources, keeps up to 2 best-available outlets so
// Coverage is never blank (rare edge case for niche category stories).
function filterCoverageTier1(content, region = null) {
  return content.replace(
    /(\*\*Coverage:\*\*)(.*)/g,
    (_, label, rest) => {
      const links = [...rest.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g)];
      // isTier1's second arg is required for Google News redirect links (google.com/goto?
      // url=…) — the actual publisher domain isn't visible in the URL itself, so it's only
      // classified correctly by matching the outlet's display name against tier1DisplayNames().
      // Every search result comes back through exactly this kind of redirect (see
      // buildSearchContext / google.serper.dev/news), so omitting the name here made
      // isTier1 return false for every single link, tier1Links always came back empty, and
      // this silently fell through to "keep the first 2 links, whatever they are" — letting
      // non-tier1 outlets like The Hill sit right next to a real tier-1 source in Coverage.
      const localLinks = region ? links.filter(([, name, url]) => isLocalSource(url, region, name)) : [];
      const tier1Links = links.filter(([, name, url]) => isTier1(url, name));
      // On a regional feed, "best available" is not a safe last resort. A Lebanon story whose
      // only search hit was a Texas local paper running wire copy was attributed to the
      // Killeen Daily Herald — the fallback below did exactly what it says, and the result
      // read as though the feed sources Lebanon from central Texas. Local first, then
      // international tier-1, then nothing: a story with no credible outlet behind it is
      // better shown with no Coverage line than with a misleading one. The line is optional
      // downstream — the readers render outlets only when there are outlets.
      const kept = localLinks.length > 0 ? localLinks
        : tier1Links.length > 0 ? tier1Links
        : region ? [] : links.slice(0, 2);
      if (kept.length === 0) return '';
      const line = kept.map(([, name, url]) => `[${name}](${url})`).join(' · ');
      return `${label} ${line}`;
    }
  );
}

// Clean raw Claude output: strip filler lines, extract from first heading
function cleanRawSummary(rawSummary) {
  if (isClaudeErrorResponse(rawSummary)) {
    throw new Error('Claude returned an error response instead of a news digest — search results were likely empty');
  }
  const linesToRemove = [/^I['']ll search\b/i, /^Let me search\b/i, /^Here is a summary\b/i, /^The most recent major\b/i];
  const noFiller = rawSummary.split('\n').filter(line => !linesToRemove.some(re => re.test(line.trim()))).join('\n');
  const allLines = noFiller.split('\n');
  const firstHeadingIdx = allLines.findIndex(l => /^#{1,3}[\s\[]/.test(l) || /^#{1,3}$/.test(l.trim()));
  const disclaimerLines = firstHeadingIdx > 0 ? allLines.slice(0, firstHeadingIdx) : [];
  const storyLines = firstHeadingIdx > 0 ? allLines.slice(firstHeadingIdx) : allLines;
  const fullDisclaimer = disclaimerLines.map(l => l.trim()).filter(Boolean).join(' ');
  const usefulSentence = (fullDisclaimer.match(/I found that[^.]+\./i) || [])[0] || '';
  const joined = storyLines.join('\n').replace(/^(#{1,3})\s*\n(?!\s*\n)/gm, '$1 ');
  const fixedHeadings = joined
    .replace(/^(#{1,3} )(?!\[)([^\n]+\]\(https?:\/\/)/gm, '$1[$2')
    .replace(/^(#{1,3} )(.+)\n(https?:\/\/[^\s]+)/gm, '$1[$2]($3)');
  // Technology shipped a digest whose headings were all single-# — every downstream reader
  // splits on "## ", so it contained zero stories as far as the app was concerned. If there
  // is not a single ## heading but there are # ones, they were meant to be stories.
  const normalised = /^## /m.test(fixedHeadings) || !/^# /m.test(fixedHeadings)
    ? fixedHeadings
    : fixedHeadings.replace(/^# /gm, '## ');
  return (usefulSentence ? `_${usefulSentence}_\n\n` : '') + normalised;
}

// ══ Grounding ═════════════════════════════════════════════════════════════
// The app tells people what the headlines are and explains them a little, with links for
// anyone who wants the full article. So a summary may say only what we retrieved. Every prompt
// used to ask for the opposite — "additional relevant detail or background", "context, causes,
// what is at stake, what happens next", "broader significance and implications" — and an
// auditor cannot police behaviour the prompt demands. These rules replace all of that, in every
// prompt that writes or rewrites a summary.
const GROUNDING_RULES = `GROUNDING — these rules override every other instruction:
1. Use only information stated in the accounts you were given. Do not add background, history, context, causes, consequences, predictions, significance or interpretation unless an account states it.
2. Never fill a gap from your own knowledge, even when you are sure it is true. If the accounts do not explain something, leave it unexplained. A shorter story is correct; a padded one is wrong.
3. Every bullet must be something you could point to in one of the accounts. Keep names, numbers and quotes exactly as the accounts give them.
4. Headlines state only what the accounts report.
5. Write no "Why this matters" and no "Perspectives differ" lines. A story is its headline and its facts.
6. Write each story from the material it has: full articles, the outlets' short descriptions, or only its headline. A story's headline counts as material. A story with only its headline gets one plain sentence stating what the headline reports, and nothing more. Stories will not all be equally detailed, and that is right — these are quick briefs.`;

// `morning` (Evening only): { digest, urls } — the stories already published today and the
// articles they used. Evening writes only what is new; see generateAndStoreCategory.
async function generateNews(category, day, timeSlot, retries = 3, searchQuery = null, prebuiltContext = null, language = 'en', morning = null) {
  const categoryQuery = searchQuery || (language === 'ar' ? (ARABIC_CATEGORY_QUERIES[category] || category) : (CATEGORY_SEARCH_QUERIES[category] || (category === 'All' ? 'top breaking news today' : category)));
  const dayInfo = day === getTodayDate() ? 'today' : `on ${day}`;
  const isRegional = REGIONAL_CATEGORIES_SET.has(category);

  console.log(`Generating digest for ${category} on ${day} at ${timeSlot}${language === 'ar' ? ' [AR]' : ''}`);

  // Fetch search results — reuse prebuiltContext if provided (shared with stories)
  let searchContext, sourceArticles = [], usedCorpus = false, retrievalStats = null, citableUrls = [];
  let reserveStoryBlocks = [], reserveCitableUrls = [];
  if (prebuiltContext) {
    searchContext = prebuiltContext;
  } else if (await isCorpusRetrievalEnabled()) {
    // Ask each trusted outlet what it published, rather than asking a search engine what
    // happened. Serper stays on inside it as lane 4 — it is the only lane returning real
    // publisher URLs, which is what lets the rest be read.
    const { context, articles, stats, offeredUrls, reserveBlocks: rb = [], reserveUrls: ru = [] } = await buildCorpusContext(category, day, language, timeSlot, true, { exclude: morning?.urls });
    reserveStoryBlocks = rb; reserveCitableUrls = ru;
    searchContext = context;
    sourceArticles = articles;
    usedCorpus = true;
    retrievalStats = stats;
    citableUrls = offeredUrls || [];
    console.log(`📚 ${category}: ${stats.storiesAfterGrouping} stories from ${stats.outlets} outlets · `
      + `read ${stats.storiesRead}/${stats.storiesTried} · ${stats.headlineOnly} headline-only · `
      + `${stats.storiesWithMultipleAccounts} with 2+ accounts · ${stats.serperUsed ?? 0} Serper lookups`
      + (stats.serperSkipped ? ` (${stats.serperSkipped} skipped)` : ''));
  } else {
    const { context, articles } = await buildSearchContext(categoryQuery, day, language, isRegional, category);
    searchContext = context;
    sourceArticles = articles;
  }

  const arabicInstruction = language === 'ar'
    ? `\n\nIMPORTANT: Write the entire digest in Modern Standard Arabic (اللغة العربية الفصحى). All headlines and bullet points must be in Arabic. HOWEVER, keep the following structural markers in English exactly as shown — do NOT translate them: **Coverage:**, ## Sources. Keep source outlet names and URLs in their original form.`
    : '';

  // Count is a soft guide, NOT a target to pad toward — consolidation always wins.
  // The corpus hands over exactly the stories to publish, already grouped, ranked and read; the
  // writer's job is to write each one, not to pick 6 to 9 of them. The Serper fallback still
  // hands over loose results, so it keeps the old instruction.
  const storyCountInstruction = usedCorpus && morning
    ? 'Write a story for every numbered item above that is news since this morning (see ALREADY PUBLISHED below), from whatever material it has — a story with only its headline still gets written, as one plain sentence.'
    : usedCorpus
    ? 'Write a story for every numbered item above, from whatever material it has — a story with only its headline still gets written, as one plain sentence.'
    : isRegional
      ? 'Cover every genuinely DISTINCT story the results support — usually 6–10, and fewer is fine when one big situation dominates the day. NEVER reach a number by splitting one situation into several stories.'
      : 'Cover every genuinely DISTINCT story the results support — usually 6–9. NEVER reach a number by splitting one situation into several stories.';

  // ── Prioritisation rules + region gate ─────────────────────────────────────
  // Regional categories rank LOCAL coverage first and drop off-region stories;
  // non-regional categories use the global tier-1 echo prioritisation.
  const regionSubject = REGION_SUBJECT[category];
  const regionGate = isRegional && regionSubject
    ? `\n\nREGION FILTER (CRITICAL): Only include stories specifically about ${regionSubject} — its government, economy, society, security, diplomacy, or people. DISCARD any story that is not centrally about ${regionSubject}, even if it comes from a major international outlet or is widely covered globally.`
    : '';

  // The corpus emits only [N OUTLETS] labels, because every outlet in it is already one we
  // chose — there is no tier to sort and no local-versus-international distinction to make.
  // Instructing the model to look for [NATIONAL AGENCY] or [LOCAL OUTLET] labels that the
  // context does not contain would be telling it to prioritise on something invisible.
  const corpusPrioritisation = `PRIORITISATION RULES:
1. Every outlet below is one we already trust — there is no source quality to weigh. Judge on what happened, not on who reported it.
2. The [N OUTLETS] label counts DISTINCT outlets carrying that story. More outlets means a bigger story; treat [MAJOR STORY] as the day's leading items.
3. Each story says what its material is: outlets' full articles, their short descriptions, or the headline alone. Write the story from that material, and from nothing else — as much as it supports and no more. Outlets listed as "link only" may be cited in **Coverage:** but contribute no facts.
4. Every numbered item already is one story — articles about the same event were grouped before you saw them. Write one ## story per item, in the same order. Merge two items only when they are plainly the same event.
5. **Coverage:** may name ONLY the outlets listed above for that story, and only those shown with a URL in brackets. Copy each URL character for character. Never invent, shorten, complete or guess a URL, never link an outlet to its homepage, and never add an outlet you were not given. Fewer, correct sources beat a longer list.${isRegional ? `
5. DIVERSITY (REQUIRED): this is ${regionSubject || 'a local'} feed and must reflect the full life of it — business, sport, culture, society, health, education, infrastructure — not only politics, security and diplomacy.` : ''}`;

  const serperPrioritisation = isRegional
    ? `PRIORITISATION RULES (LOCAL NEWS):
1. Articles labelled [NATIONAL AGENCY], [N LOCAL OUTLETS — TOP LOCAL STORY], or [LOCAL OUTLET] are LOCAL coverage — include these FIRST, prioritising stories covered by the most local outlets.
2. Then include [INTERNATIONAL TIER-1] stories, but ONLY when they are specifically about ${regionSubject || 'the region'}.
3. Prefer stories covered by multiple outlets over single-source stories.
4. Single-source stories should only be included if clearly significant and from a national agency or local tier-1 outlet.
5. DIVERSITY (REQUIRED): A local feed must reflect the FULL life of ${regionSubject || 'the region'}, not only politics, war, security, and diplomacy. Even on heavy news days, you MUST include the non-political local stories the results support — business & economy, sports, culture & entertainment, society & daily life, health, education, infrastructure & transport, weather, notable local events. Aim for a clear spread of topics across the feed; do NOT return an all-politics feed when softer local stories are present in the search results. A single dominant political situation = ONE story (per the consolidation rule), which leaves room for these other topics.`
    : `PRIORITISATION RULES:
1. Articles labelled with TIER-1 outlets (e.g. [3 OUTLETS — 3 TIER-1 — MAJOR STORY]) are globally significant — always include these first.
2. Articles with broad multi-outlet coverage (e.g. [4 OUTLETS — MAJOR STORY]) are widely reported — include these unless clearly less important than tier-1 stories.
3. Prefer stories covered by multiple outlets over single-source stories.
4. Single-source stories should only be included if clearly significant and from a tier-1 outlet.`;

  // Which block the prompt gets depends on which retrieval produced the context above.
  const prioritisationRules = usedCorpus ? corpusPrioritisation : serperPrioritisation;

  // Regional categories get the region gate; the three global ones that concentrate get a
  // spread rule. Nothing gets both — they pull in opposite directions.
  const spreadRule = !isRegional ? (SPREAD_RULES[category] || '') : '';
  // Evening: the stories already out this morning, so the writer adds only what is new. Their
  // headlines and facts only — a morning story is not rewritten or cited from here.
  const morningRule = morning ? `

ALREADY PUBLISHED THIS MORNING — these stories are in the feed already and stay there unchanged:
${parseDoc(morning.digest).stories.map(st => `- ${st.headline}: ${st.lines.filter(l => /^\s*[-*]\s+/.test(l)).map(l => l.replace(/^\s*[-*]\s+/, '').trim()).join(' ')}`.slice(0, 600)).join('\n')}

Leave out any numbered item that only repeats one of them. When an item carries a genuine development of a morning story — a new fact, figure, decision, reaction or outcome the morning story does not have — write it as its own story: a headline about the development, written from that item's own material, without restating what the morning story already says.` : '';

  const prompt = `You are a news editor. Above are news articles about "${categoryQuery}" retrieved specifically for ${dayInfo} (${day}). Write quick, factual briefs of them for people who want to know what happened and decide which articles to read — each as detailed as its material allows, and no more.${regionGate}${spreadRule}${arabicInstruction}

For each story, use this EXACT format — no introduction, no preamble:

## Neutral headline, in your own words, stating only what the accounts report
**Coverage:** [Outlet Name](exact-article-url) · [Outlet Name](exact-article-url) · ...
- A fact stated in the accounts
- Another fact — names, numbers and specifics exactly as the accounts give them
- Further facts only while the accounts support them
- For contested claims: "According to [source]..." or "[Party X] says... while [Party Y] says..."

HEADLINE FRAMING: When a story contains a major development — a deal or ceasefire agreed, an agreement signed, a government formed, a leader elected, an offensive launched — alongside its complications, the ## headline states the development itself, plainly. A reader must learn the central fact from the headline alone.

${storyCountInstruction} ${prioritisationRules}
Coverage must use real URLs from the search results provided, copied exactly. After all stories, include a sources section:

## Sources
- [Full article headline](exact-article-url)

Rules: Start with the first ## heading — no preamble. Headline is plain text — no URL on the ## line. Always include **Coverage:** immediately after each ##. In **## Sources**, list every article URL used across all stories with its full headline as the link text. Complete all sentences. Never use Wikipedia as a source.

ACCURACY RULES (violations make the story wrong, not just imprecise):
- Be precise about what type of agreement or deal is under discussion. A shipping deal and a nuclear deal are different things — do not conflate them.
- Do not attribute a quote or claim to anyone unless an account directly attributes it to them.

${GROUNDING_RULES}${morningRule}`;

  // The cards are written in the same call — their only input is the story just written, so a
  // second call would pay to re-read it. They inherit the grounding rules: a card restates its
  // story and adds nothing to it.
  const cardsRider = `

──────────
AFTER the digest above is complete, write the line ===CARDS=== on its own, then turn every story you just wrote into a short card for mobile reading and audio. Same stories, same order, headlines copied exactly.

## [the EXACT headline you used above, plain text]
- One fact from that story — one full sentence under 20 words.
- Second fact — one full sentence under 20 words.
- Third fact, only if that story has one.
**Summary:** 2–3 plain sentences restating what that story says, drawing on all of its facts — a reader should come away with the whole story, not only its headline. Use nothing that is not in that story — no background, no consequences, no "what happens next". Only a story with a single fact (one written from its headline alone) gets a one-sentence Summary.

Write every bullet and every Summary in full sentences, as a newspaper would: with the verbs and the small words ("a", "the", "was"), never headline shorthand like "Saudi national arrested after planting device". The app shows the Summary as the story's paragraph.

${SPOKEN_SUMMARY_STYLE}

No Coverage lines and no Sources section in the cards. The grounding rules apply to the cards too.`;

  // One writer for the published stories and, if one has to be replaced later, for the
  // reserves. The context goes in a cached block so the grounding check that reads the same
  // articles a minute later pays a tenth of the price.
  let firstBatch = true;
  const linkFixes = [];
  const writeBatch = async (ctx, urls, label) => {
    const prefix = `SEARCH RESULTS (ground truth):\n${ctx}`;
    const { text, truncated } = await eveningCheckpoint({category,day,timeSlot,language},'writer',{prefix,prompt:prompt+cardsRider},()=>callClaudeComplete(prompt + cardsRider, 16000, { label, cachedPrefix: prefix, details: { category, timeSlot, language, contentType: firstBatch ? 'digest' : 'digest_reserve' } }));
    const [digestPart, cardsPart = ''] = text.split(/\n?={3,}CARDS={3,}\n?/);
    const digest = filterCoverageTier1(cleanRawSummary(digestPart), isRegional ? category : null);
    const cards = cardsPart.trim() ? cleanRawSummary(cardsPart) : null;
    if (!cards) console.warn(`🃏 ${label}: no cards section returned — they will be written separately`);
    if (truncated) console.warn(`✂️  ${label}: digest still truncated after continuations`);
    firstBatch = false;
    const guarded = stripInventedLinks(digest, urls);
    if (guarded.removed.length) {
      console.warn(`🔗 ${label}: dropped ${guarded.removed.length} invented Coverage link(s) — ${guarded.removed.slice(0, 4).join(' | ')}`);
    }
    // Then each story against its own articles: a link handed over for another story is not
    // this story's source (see coverage-links.js).
    const confined = confineCoverageLinks(guarded.content, ctx);
    if (confined.dropped.length) {
      linkFixes.push(...confined.dropped);
      console.warn(`🔗 ${label}: ${confined.dropped.length} Coverage link(s) belonged to another story — `
        + confined.dropped.slice(0, 3).map(d => `"${d.headline.slice(0, 40)}" ✗ ${d.outlet} (${d.from.slice(0, 40)})`).join(' | '));
    }
    return { digest: confined.content, cards, prefix };
  };

  // Nothing readable came back: say why, rather than paying for a call whose only possible answer
  // is "there is nothing here" — which cleanRawSummary then reported as "search results were
  // likely empty", the message that hid a dead Serper account for a whole run.
  if (usedCorpus && !(retrievalStats?.storiesTried > 0)) {
    const why = [
      `${retrievalStats?.fetched ?? retrievalStats?.pool?.raw ?? 0} headlines retrieved`,
      retrievalStats?.droppedForNoBody ? `${retrievalStats.droppedForNoBody} stories paywalled on every outlet` : null,
      retrievalStats?.lane4?.error ? `Serper: ${retrievalStats.lane4.error}` : null,
    ].filter(Boolean).join('; ');
    // Evening with nothing new to read is not a failure: Morning's stories stand.
    if (morning) return { summary: '', cards: null, sourcesPrefix: '', searchContext, sourceArticles, retrievalStats, writeReserves: null };
    throw new Error(`No readable stories for ${category} — ${why}`);
  }

  const main = await writeBatch(searchContext, citableUrls, category);
  const written = (main.digest.match(/^## (?!Sources)/gm) || []).length;
  const prepared = retrievalStats?.storiesTried ?? null;
  if (prepared && written < prepared) {
    console.warn(`📉 ${category}: ${written} stories written from ${prepared} prepared — ${prepared - written} not written`);
  }

  // The reserves are read but not written. If a published story has to go — the writer could
  // not support it, or the grounding check emptied it — they are written on demand, a few at a
  // time, from their own articles.
  const reserveBlocks = reserveStoryBlocks || [];
  const writeReserves = reserveBlocks.length
    ? (n) => writeBatch(reserveBlocks.slice(0, Math.min(reserveBlocks.length, n + 1)).join('\n\n'), reserveCitableUrls, `${category} reserves`)
    : null;

  if (retrievalStats) retrievalStats.coverageLinksFixed = linkFixes;
  return { summary: main.digest, cards: main.cards, sourcesPrefix: main.prefix, searchContext, sourceArticles, retrievalStats, writeReserves };
}

// ── Grounding check and repair ───────────────────────────────────────────────
// Every summary may say only what we retrieved. The old audit could not enforce that: it
// reported unsupported claims to the admin dashboard and published them anyway, it checked the
// digest but not the cards people actually read — and the cards prompt told the model to add
// "context, causes, what is at stake". Now the check is a gate, in four steps:
//
//   1. check   every statement in the digest and its cards against the retrieved articles
//   2. repair  each story with an unsupported statement is rewritten from its own articles,
//              so a bad sentence becomes a proper one rather than a hole
//   3. recheck the rewrite once; anything still not traceable is removed outright
//   4. drop    a story left with no supported fact; the caller replaces it from the reserves
//
// Statements are numbered (D3.B2 = digest story 3, bullet on line 2) so the checker returns ids
// rather than quoting text back, and removal is exact. A failure of the check itself never
// blocks publishing: the story goes out unchecked and the report says so.

const FIELD_LABELS = 'Summary|Why this matters|Perspectives differ|الملخص|لماذا هذا مهم|لماذا يهم هذا|أهمية الخبر|وجهات النظر تتباين|تباين وجهات النظر|آراء مختلفة';
const FIELD_LINE = new RegExp(`^\\*\\*(${FIELD_LABELS}):\\*\\*\\s*(.*)$`);
const SOURCES_HEAD = /^#{1,3}\s+(?:\[)?(?:Sources|المصادر)(?:\]|\()?/im;
const KEPT_LINE = /^\*\*(Coverage|Status|التغطية):\*\*/;
const BULLET = /^\s*[-*]\s+(.+)$/;

const normHeadline = (h) => (h || '').toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, '');
const bulletCount = (st) => st.lines.filter(l => BULLET.test(l)).length;

function parseDoc(doc) {
  const text = (doc || '').replace(/\r\n/g, '\n');
  const cut = text.search(SOURCES_HEAD);
  const body = cut > -1 ? text.slice(0, cut) : text;
  const tail = cut > -1 ? text.slice(cut).trim() : '';
  const parts = body.split(/(?=^## )/m);
  const head = parts.length && !parts[0].startsWith('## ') ? parts.shift() : '';
  const stories = parts.map(part => {
    const lines = part.replace(/\s+$/, '').split('\n');
    return { headline: lines[0].replace(/^##\s+/, '').trim(), lines: lines.slice(1) };
  }).filter(st => st.headline);
  return { head, stories, tail };
}

function renderDoc({ head, stories, tail }) {
  const body = stories.map(st => [`## ${st.headline}`, ...st.lines].join('\n').replace(/\s+$/, '')).join('\n\n');
  return `${head || ''}${body}${tail ? `\n\n${tail}` : ''}\n`;
}

// Split on a sentence end followed by a capital or Arabic letter, so "3.5%" and "U.S. officials"
// stay whole.

function unitsOf(story, tag, { headline = true } = {}) {
  const units = [];
  if (headline) units.push({ id: `${tag}.H`, text: story.headline });
  story.lines.forEach((line, li) => {
    const b = line.match(BULLET);
    if (b) { units.push({ id: `${tag}.B${li}`, text: b[1].trim() }); return; }
    const f = line.match(FIELD_LINE);
    if (f) sentencesOf(f[2]).forEach((sen, si) => units.push({ id: `${tag}.F${li}.${si}`, text: sen }));
  });
  return units;
}

function removeUnits(story, tag, ids) {
  const headlineFlagged = ids.has(`${tag}.H`);
  const lines = [];
  story.lines.forEach((line, li) => {
    if (BULLET.test(line)) { if (!ids.has(`${tag}.B${li}`)) lines.push(line); return; }
    const f = line.match(FIELD_LINE);
    if (f) {
      const kept = sentencesOf(f[2]).filter((_, si) => !ids.has(`${tag}.F${li}.${si}`));
      if (kept.length) lines.push(`**${f[1]}:** ${kept.join(' ')}`);
      return;
    }
    lines.push(line);
  });
  return { story: { ...story, lines }, headlineFlagged };
}


async function checkUnits(prefix, unitLines, { category, timeSlot, language, against = 'the source accounts above' }) {
  if (!unitLines.length) return new Map();
  const tail = `You are a strict fact-checker. Below, a news text has been split into numbered statements. Check each one against ${against} — and against nothing else.

Return the id of every statement that is NOT supported by ${against}. A statement is unsupported if it adds anything that is not stated there: a fact, a number, a name, a quote, background, history, context, a cause, a consequence, a prediction, significance or an interpretation. Your own knowledge does not count, even when it is true. Rewording what is there is fine; adding to it is not. A headline (id ending .H) is unsupported only if it asserts something that is not there. Each numbered story's own headline line in the source is part of its material: a statement that restates it is supported, including for a story whose only material is that headline.

Prove every finding with the exact words involved, copied character for character — except that any double quote (") inside them is written as a single quote ('), so the JSON stays valid. "statement" is the words in that statement that are unsupported. For a wrong name, number, title or attribution, or a lost qualification, "source" is the exact words in ${against} that the statement contradicts or drops. If you cannot quote source words that say something different from the statement, and the statement does not add something the source lacks, it is not a finding: do not report it. Leaving details out is never a finding.

Respond with ONLY JSON, no other text:
{"unsupported":[{"id":"D3.B2","type":"wrong","statement":"exact words from the statement","source":"exact words from the source","reason":"short reason"}]}
"type" is "wrong" (a name, number, title or attribution stated differently from the source), "qualifier" (a lost qualification that changes meaning — alleged, proposed, reportedly, a claim made by someone stated as fact), or "added" (something the source does not contain; "source" may be ""). If every statement is supported: {"unsupported":[]}

STATEMENTS:
${unitLines.join('\n')}`;
  const data = await callClaudeCached(prefix, tail, 2500, 3, { category, timeSlot, language, contentType: 'grounding_check' });

  const raw = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
  if (data.stop_reason === 'max_tokens') throw new Error('Truncated grounding check');
  const statements = new Map(unitLines.map(line => { const m = line.match(/^\[([^\]]+)\]\s*(.*)$/); return m ? [m[1], m[2]] : null; }).filter(Boolean));
  let parsed;
  try { parsed = parseAuditJSON(raw); }
  catch (e) {
    // What came back, so a broken reply can be diagnosed from the logs rather than guessed at.
    console.warn(`⚠️  ${category}: check reply unreadable (${raw.length} chars, stop ${data.stop_reason}): ${raw.slice(0, 240).replace(/\n/g, ' ')} … ${raw.slice(-240).replace(/\n/g, ' ')}`);
    throw e;
  }
  const { found, dismissed } = provenStoryFindings(parsed, { statements, sourceText: prefix });
  found.dismissed = dismissed;     // carried to the report, so what was waved off stays visible
  return found;
}

async function repairStories(prefix, items, { category, timeSlot, language }) {
  const arabic = language === 'ar'
    ? '\n\nWrite in Modern Standard Arabic. Keep the marker **Summary:** in English exactly as shown.'
    : '';
  const blocks = items.map(it => {
    const storyLines = it.story.lines.filter(l => !KEPT_LINE.test(l)).join('\n');
    const cardLines = it.card ? it.card.lines.join('\n') : '(none)';
    const flags = it.flagged.map(f => `- [${f.id}] "${f.text}" — ${f.reason}`).join('\n');
    return `--- STORY ${it.n} ---\nAs written:\n## ${it.story.headline}\n${storyLines}\nCard as written:\n${cardLines}\nUnsupported statements:\n${flags}`;
  }).join('\n\n');

  const tail = `You are rewriting news stories so that they say only what the source accounts above say. A fact-checker found statements in them that the accounts do not support.

Rewrite each story below using only information in the accounts above. Keep what is supported. Correct or drop what is not, and never replace a dropped claim with another unsupported one. If the accounts support less, write less — but write the story properly, as statements a reader can follow, not a list of whatever survived.

Keep the headline exactly as given unless it is listed as unsupported. If it is, write a corrected headline that states only what the accounts report.

Return every story in exactly this format and nothing else:
===STORY n===
## headline
- fact
- fact
===CARD n===
## the same headline
- one fact, one full sentence under 20 words
**Summary:** 2–3 full sentences restating the story above (one only if it has a single fact), adding nothing.

If the accounts cannot support even one fact for a story, return only:
===STORY n===
SKIP

Do not write Coverage, Status or Sources lines — they are kept from the original.${arabic}

${SPOKEN_SUMMARY_STYLE}

${GROUNDING_RULES}

STORIES TO REWRITE:
${blocks}`;

  const { text } = await callClaudeComplete(tail, 8000, { label: `${category} repair`, cachedPrefix: prefix, details: { category, timeSlot, language, contentType: 'grounding_repair' } });

  const out = new Map();
  const re = /===(STORY|CARD)\s+(\d+)===\s*\n?([\s\S]*?)(?=\n?===(?:STORY|CARD)\s+\d+===|$)/g;
  for (const m of text.matchAll(re)) {
    const kind = m[1], n = Number(m[2]), body = m[3].trim();
    const rec = out.get(n) || {};
    if (kind === 'STORY' && /^SKIP\b/i.test(body)) { rec.skip = true; out.set(n, rec); continue; }
    const doc = parseDoc(body.startsWith('## ') ? body : `## ${body}`);
    if (doc.stories[0]) rec[kind === 'STORY' ? 'story' : 'card'] = doc.stories[0];
    out.set(n, rec);
  }
  return out;
}

// When the check itself breaks — the checker errors, or its reply cannot be trusted — we do not
// know which sentences are wrong, so nothing can be corrected and nothing may be published on
// trust. Each batch of stories is checked, retried once if the check breaks, and withheld if it
// breaks again; a withheld story is replaced from the reserves like any other dropped one.
// Batches are small so one bad reply costs three stories, not the whole category.
const CHECK_BATCH = 3;

async function checkWithRetry(prefix, lines, opts) {
  let last;
  // Three tries: a reply that quotes source words is likelier to come back as broken JSON.
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await checkUnits(prefix, lines, opts); }
    catch (e) { last = e; }
  }
  throw last;
}

async function groundDigest({ category, timeSlot, language, digest, cards, prefix }) {
  const report = { checked: false, passed: null, flags: [], dismissed: [], repaired: 0, removedAfterRepair: [], emptied: [], checked_at: new Date().toISOString() };
  const D = parseDoc(digest);
  const C = cards ? parseDoc(cards) : null;
  if (!D.stories.length) return { digest, cards, report };

  // Cards follow their digest story by headline, or by position when the lists line up.
  const pairs = D.stories.map((st, i) => {
    if (!C) return -1;
    const j = C.stories.findIndex(c => normHeadline(c.headline) === normHeadline(st.headline));
    return j > -1 ? j : (C.stories.length === D.stories.length ? i : -1);
  });
  const statements = (indices) => {
    const lines = [], byId = new Map();
    for (const i of indices) {
      for (const u of unitsOf(D.stories[i], `D${i + 1}`)) { lines.push(`[${u.id}] ${u.text}`); byId.set(u.id, u); }
      if (pairs[i] > -1) for (const u of unitsOf(C.stories[pairs[i]], `C${i + 1}`, { headline: false })) { lines.push(`[${u.id}] ${u.text}`); byId.set(u.id, u); }
    }
    return { lines, byId };
  };
  const storyOf = (id) => Number((id.match(/^[DC](\d+)\./) || [])[1]) - 1;

  // Check these stories in small batches. Returns what each successful batch found, and the
  // stories whose batch could not be checked even on a second try.
  report.withheld = [];
  const checkBatches = async (indices, stage) => {
    const chunks = [];
    for (let k = 0; k < indices.length; k += CHECK_BATCH) chunks.push(indices.slice(k, k + CHECK_BATCH));
    const results = await Promise.all(chunks.map(async (chunk) => {
      const { lines, byId } = statements(chunk);
      try { return { chunk, byId, found: await checkWithRetry(prefix, lines, { category, timeSlot, language }) }; }
      catch (e) { return { chunk, error: e.message }; }
    }));
    const found = [], failed = new Set();
    for (const r of results) {
      if (r.error) {
        r.chunk.forEach(i => failed.add(i));
        report.withheld.push({ stage, stories: r.chunk.map(i => D.stories[i].headline), error: r.error });
        console.warn(`⚠️  ${category}: ${stage} broke twice for ${r.chunk.length} stor${r.chunk.length === 1 ? 'y' : 'ies'} — withheld:`, r.error);
        continue;
      }
      for (const [id, reason] of r.found) if (r.byId.has(id)) found.push({ id, claim: r.byId.get(id).text, reason });
      for (const d of (r.found.dismissed || [])) report.dismissed.push({ stage, ...d });
    }
    return { found, failed };
  };
  const withhold = (failed) => failed.forEach(i => { D.stories[i] = { ...D.stories[i], skip: true }; });

  // 1. check
  const first = await checkBatches(D.stories.map((_, i) => i), 'check');
  withhold(first.failed);
  report.checked = first.failed.size < D.stories.length;
  report.flags = first.found;
  report.passed = report.flags.length === 0 && first.failed.size === 0;
  if (report.passed) return { digest, cards, report };

  // 2. repair: rewrite each affected story from its own articles
  const bad = [...new Set(report.flags.map(f => storyOf(f.id)).filter(i => i >= 0 && i < D.stories.length && !D.stories[i].skip))];
  let repairs = new Map();
  if (bad.length) try {
    repairs = await repairStories(prefix, bad.map(i => ({
      n: i + 1, story: D.stories[i], card: pairs[i] > -1 ? C.stories[pairs[i]] : null,
      flagged: report.flags.filter(f => storyOf(f.id) === i).map(f => ({ id: f.id, text: f.claim, reason: f.reason })),
    })), { category, timeSlot, language });
  } catch (e) {
    console.warn(`⚠️  ${category}: repair failed — removing the unsupported statements instead:`, e.message);
  }
  const unrepaired = [];
  for (const i of bad) {
    const rec = repairs.get(i + 1);
    if (!rec || (!rec.skip && !rec.story)) { unrepaired.push(i); continue; }
    if (rec.skip) { D.stories[i] = { ...D.stories[i], skip: true }; continue; }
    const orig = D.stories[i];
    const coverage = orig.lines.filter(l => /^\*\*(Coverage|التغطية):\*\*/.test(l));
    const status = orig.lines.filter(l => /^\*\*Status:\*\*/.test(l));
    const body = rec.story.lines.filter(l => !KEPT_LINE.test(l));
    D.stories[i] = { headline: rec.story.headline || orig.headline, lines: [...coverage, ...body, ...status] };
    if (pairs[i] > -1) {
      C.stories[pairs[i]] = rec.card
        ? { headline: D.stories[i].headline, lines: rec.card.lines }
        : { ...C.stories[pairs[i]], headline: D.stories[i].headline };
    }
    report.repaired++;
  }
  // A story the repair did not return keeps its text minus the flagged statements.
  for (const i of unrepaired) {
    const ids = new Set(report.flags.filter(f => storyOf(f.id) === i).map(f => f.id));
    const rd = removeUnits(D.stories[i], `D${i + 1}`, ids);
    D.stories[i] = rd.headlineFlagged ? { ...rd.story, skip: true } : rd.story;
    if (pairs[i] > -1) C.stories[pairs[i]] = removeUnits(C.stories[pairs[i]], `C${i + 1}`, ids).story;
  }

  // 3. recheck the rewrites once; what still is not traceable is removed outright
  const rewritten = bad.filter(i => !unrepaired.includes(i) && !D.stories[i].skip);
  if (rewritten.length) {
    const second = await checkBatches(rewritten, 'recheck');
    withhold(second.failed);           // a rewrite we could not confirm is not published
    for (const i of rewritten) {
      if (second.failed.has(i)) continue;
      const ids = new Set(second.found.filter(f => storyOf(f.id) === i).map(f => f.id));
      second.found.filter(f => ids.has(f.id)).forEach(f => report.removedAfterRepair.push(f));
      const rd = removeUnits(D.stories[i], `D${i + 1}`, ids);
      D.stories[i] = rd.headlineFlagged ? { ...rd.story, skip: true } : rd.story;
      if (pairs[i] > -1) C.stories[pairs[i]] = removeUnits(C.stories[pairs[i]], `C${i + 1}`, ids).story;
    }
  }

  // 4. drop: a story with no supported fact left is not published
  const keep = D.stories.map(st => !st.skip && bulletCount(st) > 0);
  report.emptied = D.stories.filter((_, i) => !keep[i]).map(st => st.headline);
  const keptCards = new Set(D.stories.map((_, i) => (keep[i] ? pairs[i] : -1)).filter(j => j > -1));
  D.stories = D.stories.filter((_, i) => keep[i]).map(({ skip, ...st }) => st);
  if (C) C.stories = C.stories.filter((c, j) => keptCards.has(j) && bulletCount(c) > 0);
  return { digest: renderDoc(D), cards: C ? renderDoc(C) : cards, report };
}

// About three minutes read aloud. The writer aims below it; the checker withholds a recap above it.
const RECAP_MAX_WORDS = 450;

// The briefing is written from the finished digest, so the digest is what it is checked against.
async function groundBriefing({ category, timeSlot, language, briefing, digest }) {
  const stories = parseDoc(digest).stories;
  const ids = stories.map((_, i) => `S${i + 1}`);
  const digestText = stories.map((s, i) => `[${ids[i]}] ${s.headline}\n${s.lines.join('\n')}`).join('\n\n');
  const prefix = `SOURCE DIGEST:\n${digestText}`;
  const numbered = texts => texts.map((t, i) => `${i + 1}. ${t}`).join('\n');
  const arabic = language === 'ar' ? ' Write in Modern Standard Arabic.' : '';
  // One line per story, tagged with its number. A draft written as prose (an older prompt, or the
  // writer ignoring the format) is checked sentence by sentence, with coverage left to the check.
  const lines = parseRecapLines(briefing, ids)
    || sentencesOf(String(briefing || '').replace(/^\s*\[\s*S?\d+[^\]]*\]\s*/gm, '')).map(text => ({ ids: null, text }));

  // A logical check — the model judges meaning — that must prove every problem with the exact
  // words involved, which the code then confirms are really there (provenRecapIssues). Before
  // this, about a third of the findings were noise ("the week before" is not "the previous
  // week"), and each one cost the whole recap a rewrite (Roy, 2026-10-18).
  const auditRecapOnce = async texts => {
    const prompt = `Check the WHOLE recap against ONLY the source digest. A recap gives each story its one key point in about a sentence and is meant to leave everything else out. So never report something the recap leaves out — a detail, a name, a figure, a partner, a date, a feature, how something works — unless it is a word like "alleged", "purported" or "reportedly" whose absence turns something uncertain into fact. Numbers, dates and titles spelled out for speech ("twenty twenty-two", "Pope Leo the Fourteenth") are NOT an issue. Saying the same thing in other words is NOT an issue ("until" for "through", "Saturday" for "Saturday night", "US" for "US-based", "the week before" for "the previous week"). Report only: (1) a story missing entirely; (2) a claim the digest does not contain, including any sentence that characterises a group of stories or the day ("dominated", "escalating", "a sign of"); (3) a name, number, title or attribution stated wrongly; (4) a lost qualification that changes meaning — something uncertain, purported, proposed or alleged stated as fact, or an association stated as a cause; (5) a broken or dangling sentence. Do not use outside knowledge.

Prove every problem with the exact words involved, copied character for character — except that any double quote (") inside them is written as a single quote ('), so the JSON stays valid. "recap" is the words in that numbered line of the recap. For a wrong name, number, title or attribution, or a lost qualification, "digest" is the exact words in the digest that the recap contradicts or drops. If you cannot quote digest words that say something different from the recap, it is not a problem: do not report it.

The recap is given one numbered line per line. Return ONLY JSON:
{"missingStories":["S1"],"issues":[{"s":3,"type":"wrong","recap":"exact words from recap line 3","digest":"exact words from the digest","why":"short reason"}]}
"type" is "wrong" (a name, number, title or attribution stated wrongly), "qualifier" (a lost qualification that changes meaning), "added" (a claim the digest does not contain; "digest" may be ""), or "broken" (a broken or dangling sentence; "digest" is ""). Use empty arrays if there are no problems. Missing story IDs must come from the source digest.
RECAP:
${numbered(texts)}`;
    const data = await callClaudeCached(prefix, prompt, 2500, 3, { category, timeSlot, language, contentType: 'grounding_check' });

    if (data.stop_reason === 'max_tokens') throw new Error('Truncated recap audit');
    const raw = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    return provenRecapIssues(parseAuditJSON(raw), { sentences: texts, digestText, storyIds: ids });
  };

  const result = await validateRecap({
    maxWords: RECAP_MAX_WORDS,
    repairs: 3,
    lines,
    storyIds: ids,
    audit: async texts => {
      // A garbled reply tells us nothing about the recap; ask again — three tries in all — before
      // withholding it. Quoting exact words makes broken JSON likelier: two of ten recaps were
      // lost to it on 2026-10-18.
      for (let attempt = 0; ; attempt++) {
        try { return await auditRecapOnce(texts); }
        catch (e) { if (attempt >= 2) throw e; }
      }
    },
    // Only the flagged lines are rewritten — including the longest ones when the recap is over
    // length — and a story left out gets a line of its own; every other line stays as it was.
    repairLines: async (current, issues, missing) => {
      const flagged = [...new Set(issues.map(i => i.s))];
      const prompt = `Below is a recap of the source digest, one numbered line per story.${flagged.length ? ` Rewrite ONLY line${flagged.length > 1 ? 's' : ''} ${flagged.join(', ')}, fixing these problems:\n${issues.map(describeIssue).join('\n')}` : ''}${missing.length ? `\nAlso write ONE new line for each story the recap leaves out (${missing.join(', ')}), giving that story's one key point.` : ''}

Each line stays one sentence about the same story — two short ones only if one would lose an essential qualification — and at most 30 words. Copy numbers, names, titles, status words and attributions exactly as the digest gives them. Use only the digest. Leave every other line alone.${arabic}

Return ONLY JSON: {"lines":[{"n":3,"text":"the corrected line"}],"added":[{"story":"S5","text":"a new line"}]}. Inside the text, escape any double quote as \\" so the JSON stays valid.
RECAP:
${numbered(current.map(l => l.text))}`;
      const data = await callClaudeCached(prefix, prompt, 1500, 3, { category, timeSlot, language, contentType: 'grounding_repair' });

      if (data.stop_reason === 'max_tokens') throw new Error('Truncated recap repair');
      const parsed = parseAuditJSON((data.content || []).filter(c => c.type === 'text').map(c => c.text).join(''));
      const okText = t => typeof t === 'string' && t.trim() && !/\n/.test(t.trim());
      if (!Array.isArray(parsed.lines) || parsed.lines.some(x => !flagged.includes(x?.n) || !okText(x.text))) throw new Error('Invalid recap repair');
      const fixed = new Map(parsed.lines.map(x => [x.n, x.text.trim()]));
      const added = (Array.isArray(parsed.added) ? parsed.added : []).filter(a => missing.includes(a?.story) && okText(a.text));
      return [...current.map((l, i) => (fixed.has(i + 1) ? { ...l, text: fixed.get(i + 1) } : l)),
        ...added.map(a => ({ ids: [a.story], text: a.text.trim() }))];
    },
  });

  // Which story each part came from, straight from the tags — no separate attribution call.
  result.sources = result.lines.length && result.lines.every(l => l.ids && l.ids.length)
    ? result.lines.map(l => ({ text: l.text, stories: l.ids.map(id => {
        const idx = ids.indexOf(id);
        return { index: idx, headline: stories[idx].headline, sources: coverageOf(stories[idx]) };
      }) }))
    : null;
  return result;
}

// ── Which story each recap sentence came from ────────────────────────────────
//
// The app ends every paragraph of a recap with "Sources · N", which opens the story the
// paragraph came from and that story's outlet links. That needs a record of the story behind
// each sentence. It is taken after the recap has passed its check, from the same digest the
// check used, and validated strictly (attributionMap): a failure publishes the recap without
// attributions — plain paragraphs — never with guessed ones.
function coverageOf(story) {
  const line = story.lines.find(l => /^\*\*Coverage:\*\*/.test(l)) || '';
  return [...line.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g)].map(m => ({ outlet: m[1].trim(), url: m[2] }));
}

async function attributeRecap({ category, timeSlot, language, recap, digest }) {
  const stories = parseDoc(digest).stories;
  const sentences = sentencesOf(recap);
  if (!stories.length || !sentences.length) return null;
  const ids = stories.map((_, i) => `S${i + 1}`);
  const prefix = `SOURCE DIGEST:\n${stories.map((st, i) => `[${ids[i]}] ${st.headline}\n${st.lines.join('\n')}`).join('\n\n')}`;
  const prompt = `Below is a recap of the source digest, one numbered sentence per line. For each sentence, list the IDs of the digest stories whose facts it states. A sentence that carries no facts of its own (a pure transition) gets an empty list. Use only the digest. Return ONLY JSON: {"sentences":[{"n":1,"stories":["S1"]}]} with one entry for every sentence.\nRECAP:\n${sentences.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
  try {
    const data = await callClaudeCached(prefix, prompt, 1500, 3, { category, timeSlot, language, contentType: 'recap_attribution' });

    if (data.stop_reason === 'max_tokens') throw new Error('Truncated attribution');
    const raw = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    const map = attributionMap(parseAuditJSON(raw), sentences.length, ids);
    return sentences.map((text, i) => ({
      text,
      stories: map[i].map(id => {
        const idx = ids.indexOf(id);
        return { index: idx, headline: stories[idx].headline, sources: coverageOf(stories[idx]) };
      }),
    }));
  } catch (err) {
    console.warn(`Recap attribution skipped for ${category} (${timeSlot}): ${err.message}`);
    return null;
  }
}

// Stored beside the recap. A newer column, so a database without it logs the SQL and carries on.
let briefingSourcesColumn = true;
async function saveBriefingSources(category, day, timeSlot, language, sources) {
  if (!briefingSourcesColumn) { void storyAnimations.queueEdition(category, day, timeSlot, language).catch(e => console.warn(e.message)); void worldIllustrations.queueEdition(category,day,timeSlot,language).catch(e=>console.warn(e.message)); void dailyMotion.queueEdition(category,day,timeSlot,language).catch(e=>console.warn(e.message)); return; }
  const { error } = await supabaseAdmin.from('news_summaries').update({ briefing_sources: sources })
    .eq('category', category).eq('day', day).eq('time_slot', timeSlot).eq('language', language)
    .is('user_id', null).is('shared_key', null);
  if (error && /briefing_sources/.test(error.message || '')) {
    briefingSourcesColumn = false;
    console.warn(`⚠️  'briefing_sources' column missing — recaps are stored without their sources. Run in Supabase:\n  ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS briefing_sources jsonb;`);
  } else if (error) console.warn(`Could not save recap sources for ${category}: ${error.message}`);
  void storyAnimations.queueEdition(category, day, timeSlot, language).catch(e => console.warn(e.message)); void worldIllustrations.queueEdition(category,day,timeSlot,language).catch(e=>console.warn(e.message)); void dailyMotion.queueEdition(category,day,timeSlot,language).catch(e=>console.warn(e.message));
}

// Stories written from the reserves join the feed after the ones already there.
function mergeReserves(base, extra, need) {
  const B = parseDoc(base.digest), BC = base.cards ? parseDoc(base.cards) : null;
  const X = parseDoc(extra.digest), XC = extra.cards ? parseDoc(extra.cards) : null;
  const have = new Set(B.stories.map(st => normHeadline(st.headline)));
  const added = [];
  for (const st of X.stories) {
    if (added.length >= need) break;
    if (!bulletCount(st) || have.has(normHeadline(st.headline))) continue;
    B.stories.push(st); have.add(normHeadline(st.headline)); added.push(st.headline);
    const card = XC?.stories.find(c => normHeadline(c.headline) === normHeadline(st.headline));
    if (BC && card) BC.stories.push(card);
  }
  if (added.length && X.tail) {
    const extraSources = X.tail.split('\n').slice(1).filter(l => /^\s*-\s*\[/.test(l));
    B.tail = B.tail ? `${B.tail}\n${extraSources.join('\n')}` : X.tail;
  }
  return { digest: renderDoc(B), cards: BC ? renderDoc(BC) : base.cards, added };
}

// In-memory fallback so toggles work today even before `app_settings` exists —
// see the SQL note this ships with. Once that table exists, this becomes a warm cache
// only; the source of truth is always the Supabase read. Generic over any boolean
// setting key so the same pair backs both the audit toggle and the generation
// on/off switch below.
const settingsFallback = {};
let appSettingsTableMissing = false;

async function isSettingEnabled(key, defaultValue) {
  if (appSettingsTableMissing) return ['generation_enabled','evening_auto_enabled'].includes(key) ? false : (key in settingsFallback ? settingsFallback[key] : defaultValue);
  try {
    const { data, error } = await supabaseAdmin.from('app_settings').select('value').eq('key', key).maybeSingle();
    if (error) {
      if (['generation_enabled','evening_auto_enabled'].includes(key)) return false; // Never spend when the pause setting cannot be read.
      if (error.code === 'PGRST205' || error.code === '42P01') {
        appSettingsTableMissing = true;
        console.warn(`⚠️  'app_settings' table not found — toggles are in-memory only until it's created. Run in Supabase:\n  CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz DEFAULT now());`);
      }
      return key in settingsFallback ? settingsFallback[key] : defaultValue;
    }
    if (!data) return defaultValue; // never set — use the default, don't assume off
    const enabled = data.value === true || data.value?.enabled === true;
    settingsFallback[key] = enabled; // keep the fallback warm in case the table disappears mid-run
    return enabled;
  } catch {
    return ['generation_enabled','evening_auto_enabled'].includes(key) ? false : (key in settingsFallback ? settingsFallback[key] : defaultValue);
  }
}

async function setSettingEnabled(key, enabled) {
  if(enabled&&['generation_enabled','evening_auto_enabled'].includes(key)&&process.env.PAID_API_ENABLED!=='true')throw Error('Paid API spending is disabled on the server; generation cannot be enabled');
  if(key==='generation_enabled'&&!enabled)paidAPIGuard.stop('generation_paused');
  const {error}=await supabaseAdmin.from('app_settings').upsert({key,value:{enabled},updated_at:new Date().toISOString()});
  if(error){if(['generation_enabled','evening_auto_enabled'].includes(key))settingsFallback[key]=false;throw Error('Setting could not be saved; generation remains blocked');}
  settingsFallback[key]=enabled;appSettingsTableMissing=false;
  if(key==='generation_enabled'&&enabled)paidAPIGuard.reset();
  return {persisted:true};
}

const isAuditEnabled       = () => isSettingEnabled('audit_enabled', true);
const setAuditEnabled      = (enabled) => setSettingEnabled('audit_enabled', enabled);
// Spending defaults off. Only explicit persisted approval plus server permission enables it.
const isGenerationEnabled  = async () => process.env.PAID_API_ENABLED==='true' && !paidAPIGuard.status().blocked && await isSettingEnabled('generation_enabled', false);
const setGenerationEnabled = (enabled) => setSettingEnabled('generation_enabled', enabled);
// Narrower than the master switch above: only affects the *automated* Evening trigger
// (the scheduled GitHub Actions cron and the watchdog's self-correct) — manual "Generate
// Evening" clicks from the admin dashboard still require the master spending gate.
const isEveningAutoEnabled  = async () => process.env.PAID_API_ENABLED==='true' && await isSettingEnabled('evening_auto_enabled', false);

// Which retrieval path generation uses. Default true — the corpus lanes are what's in
// production now — with a switch back to Serper-only if a run goes wrong, since this changes
// what gets published and not merely how it is found.
const isCorpusRetrievalEnabled = () => isSettingEnabled('corpus_retrieval_enabled', true);
const isLaneFiveEnabled = () => isSettingEnabled('lane5_enabled', true);
const setCorpusRetrievalEnabled = (enabled) => setSettingEnabled('corpus_retrieval_enabled', enabled);
const setEveningAutoEnabled = (enabled) => setSettingEnabled('evening_auto_enabled', enabled);

// Generate shorter, punchier stories content by reformatting the already-generated digest.
// Using the digest (not raw search results) guarantees stories covers the exact same headlines.
async function generateStoriesContent(category, day, timeSlot, digestContent, language = 'en') {
  console.log(`Generating stories content for ${category} on ${day} at ${timeSlot}${language === 'ar' ? ' [AR]' : ''}`);

  const arabicInstruction = language === 'ar'
    ? `\n\nIMPORTANT: Write everything in Modern Standard Arabic (اللغة العربية الفصحى). All headlines, bullet points and summaries must be in Arabic. Keep outlet names and URLs as-is.`
    : '';

  const prompt = `You are a news editor. Below is a detailed news digest. Convert every story in it into a short, punchy card suitable for audio listening and mobile reading.${arabicInstruction}

DIGEST:
${digestContent}

For each story in the digest, use this EXACT format — no preamble:

## [Use the EXACT same headline as the corresponding digest story — copy it verbatim, plain text. Do NOT shorten, rephrase, or invent a new headline.]
- One fact from that story — one full sentence under 20 words.
- Second fact — one full sentence under 20 words.
- Third fact, only if that story has one.
**Summary:** 2–3 plain sentences restating what that digest story says, drawing on all of its facts — a reader should come away with the whole story, not only its headline. Use nothing that is not in that story — no background, no consequences, no "what happens next". Only a story with a single fact (one written from its headline alone) gets a one-sentence Summary.

Rules: Cover the same stories as the digest, in the same order. Start immediately with the first ## — no introduction, no Sources section, no Coverage lines. Each bullet is a single short, full sentence. Write every bullet and every Summary as a newspaper would: with the verbs and the small words ("a", "the", "was"), never headline shorthand like "Saudi national arrested after planting device". The app shows the Summary as the story's paragraph.

${SPOKEN_SUMMARY_STYLE}

${GROUNDING_RULES.replace(/the accounts you were given/g, 'the digest above').replace(/the accounts/g, 'the digest').replace(/an account/g, 'the digest')}`;

  // The cards are written from the digest, so the digest's length is inherited here: a
  // truncated digest used to become truncated cards and a story_count that recorded the loss
  // as if it were the real number.
  const { text: rawSummary } = await callClaudeComplete(prompt, 16000, { label: `${category} cards`, details: { category, timeSlot, language, contentType: 'stories' } });
  const summary = cleanRawSummary(rawSummary);

  return summary;
}

// Generate a short spoken "category briefing" — a catch-up on the whole category for a
// quick read or a ~1 min listen. Length scales with the number of stories; see below.
async function generateBriefing(category, day, timeSlot, digestContent, language = 'en', { scope = 'day' } = {}) {
  console.log(`Generating briefing for ${category} on ${day} at ${timeSlot}${language === 'ar' ? ' [AR]' : ''}`);

  const arabicInstruction = language === 'ar'
    ? `\n\nWrite the entire briefing in Modern Standard Arabic (اللغة العربية الفصحى).`
    : '';

  // Up to two minutes. The recap is not a shorter copy of the stories — the cards carry the
  // details — so it gets about 24 words a story to say the one thing that matters about each,
  // and no minimum. 300 words is roughly two minutes read aloud.
  const storyCount = parseDoc(digestContent).stories.length;
  // Aim well under the cap: models overshoot a target by a third, and the cap is a hard limit.
  const wordsPerStory = scope === 'day' ? 18 : 26;
  const targetWords = Math.min(330, Math.max(20, Math.round(storyCount * wordsPerStory)));

  // The old prompt said "give the biggest story a sentence or two" and "lead with the biggest
  // story, then move through the rest", which produced exactly that: a ranked list with the
  // first story taking a quarter of the words. Now the stories are grouped by subject, weighted
  // equally, and each reduced to its one key point.
  const prompt = `You are a calm, warm, conversational radio news presenter recapping the "${category}" section for a listener who has not read any of it.${arabicInstruction}

${scope === 'day'
  ? `Below is today's digest for this section — ${storyCount} ${storyCount === 1 ? 'story' : 'stories'}:`
  : `Below are the ${storyCount} stories in this section that were covered on the most days and by the most outlets over the past ${scope}. The ${scope} is over: write in the past tense throughout, and do not call anything "today".`}

${digestContent}

Every distinct development in these ${storyCount} entries must appear in the recap. Entries reporting the same event are covered together once, with all their story numbers:
${parseDoc(digestContent).stories.map((st, i) => `${i + 1}. ${st.headline}`).join('\n')}

Write the recap: about ${targetWords} words in total — roughly ${wordsPerStory} words a story — and never more than ${RECAP_MAX_WORDS}. It is read aloud. It is not a shorter copy of the stories: the listener can open any story for its details, so the recap gives only the most important thing in each.

How to build it:
1. One sentence per distinct development — two short ones only if a single sentence would lose an essential qualification. Keep a name, number or place when it is part of the point. If several entries cover the same event, give that event ONE recap line tagged with all corresponding numbers, for example "[3,9]". Do not repeat a company announcement or device issue because another outlet covered it under a different headline.
2. Each sentence carries one development's facts only. Never merge separate events into one sentence; that is how a fact from one story ends up attached to another. A shared company or topic alone does not make two events duplicates. Keep genuinely new developments and different essential facts.
3. Weight the stories equally. Position in the list is not importance — the first story gets no more than any other.
4. Put stories about the same country, conflict, company or field next to each other, with a short transition that only names the subject — "In the Middle East," "In crypto," "Elsewhere," — and never describes it. No sentence that characterises a group or the day ("dominated", "escalating", "a busy day for"): that is a claim the digest does not make. When unsure where a story belongs, let it stand alone.
5. Connect stories only where the digest itself connects them. Sharing a subject is not a cause.
6. Every story number on the list is represented, with duplicate coverage sharing the same line. Never repeat a recap sentence to satisfy the list.
7. Copy every number, name, job title, place, date and status word exactly as the digest gives it: 41.8 percent stays 41.8 percent, "158 years and nine months" is not "158 years", a "political leader" is not a "commander", a "proposed" rule has not been "reversed". Keep "according to", "says", "alleged" and "reportedly" wherever the digest attributes or qualifies a claim. Shorten by leaving things out — never by rounding, relabelling or summing up a figure.

Use only what the digest says: no significance, background, causes or predictions that the digest does not contain. Preserve essential qualifications, uncertainty and attribution; never turn an allegation into a fact or an association into causation. If the stories need fewer words, use fewer — there is no minimum.

Write it as one line per distinct development, in the order it should be read aloud, each line starting with its story number or numbers in square brackets: "[3] In the Middle East, ..." or "[3,9]" for duplicate reports of the same event. One sentence per line — two short ones only if one would lose an essential qualification — and at most 30 words. Every story number from 1 to ${storyCount} appears exactly once, sharing a line when it covers the same development. No other lines: no title, no preamble, no sign-off, no headings, no bullets, no markdown, no source names or URLs. Conversational and clear. Use pronounceable, naturally paced sentences with simple punctuation. Preserve numbers, names and qualifications exactly. Avoid semicolons and dense subordinate clauses; use a short second sentence when needed within the word limit. No performance directions, SSML, mood tags or invented commentary.`;

  const data = await callClaude(prompt, 1400, 3, { category, timeSlot, language, day, contentType: 'briefing' });
  if (data.stop_reason === 'max_tokens') throw new Error('Truncated briefing generation');
  // Same strip the period recaps get. The prompt asks for no headings and no bullets, but a
  // title line comes back often enough to be worth removing rather than only asking for —
  // and this text is read aloud, so a stray "# Technology Briefing" is a sentence the
  // narrator says out loud. (Rows generated before this still carry one; the reader strips
  // defensively too.)
  const text = stripRecapChrome(data.content.filter(item => item.type === 'text').map(item => item.text).join('\n'));


  return text;
}

// ── Period recaps: the week, and the month ────────────────────────────────────
//
// One per category, stored in news_summaries like everything else: under the category's own
// name, with time_slot 'Weekly' or 'Monthly' and `day` set to the period's LAST day. Nothing
// collides — the daily digests occupy 'Morning' and 'Evening' — and the existing read layer
// serves them with no new endpoint: mode=one&category=Technology&day=<end>&timeSlot=Weekly.
//
// They used to be a single recap across every section, stored under a `__period__` sentinel.
// That made them the one thing on the screen that did not belong to the topic you had
// selected, so a row offering "this week" beside a Technology story meant the whole app's
// week. Per category they answer the question the reader is actually asking.
//
// These are a curation, not a sweep. Even one category's week is dozens of stories, so the
// prompt is asked to pick what mattered and say why.
export const PERIOD_SLOTS = { Weekly: 7, Monthly: 0 };  // 0 = calendar month, computed below

function periodRange(period, endDay) {
  const end = new Date(`${endDay}T00:00:00Z`);
  const days = [];
  if (period === 'Monthly') {
    const y = end.getUTCFullYear(), m = end.getUTCMonth();
    const first = new Date(Date.UTC(y, m, 1));
    for (let d = new Date(first); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      days.push(d.toISOString().slice(0, 10));
    }
  } else {
    for (let i = 6; i >= 0; i--) {
      const d = new Date(end);
      d.setUTCDate(d.getUTCDate() - i);
      days.push(d.toISOString().slice(0, 10));
    }
  }
  return days;
}

// The period's stories, from the daily digests that passed their check. A recap of the week
// used to be written from the week's headlines alone and was never checked — a model asked for
// 280 words from a list of headlines has to fill the gaps itself, which is exactly what the app
// promises not to do. Now it is written from the checked stories themselves (headline, facts,
// outlets) and checked against them, like the daily recap (Roy, 2026-10-15).
//
// Which stories: those covered on the most days, then by the most outlets, then the most
// recent — a count anyone can verify, rather than a model's sense of what mattered.
const PERIOD_PICKS = { Weekly: 6, Monthly: 12 };
function rowWasChecked(row) {
  const a = row.audit_result;
  return !!(a && a.checked && !a.error && !a.recheckError);
}
function periodStories(rows) {
  // Evening reproduces Morning's stories plus its own, so a day's newest checked row is the day.
  const newest = {};
  const slotRank = { Evening: 2, Morning: 1 };
  for (const row of rows) {
    if (!rowWasChecked(row)) continue;
    const k = `${row.category}|${row.day}`;
    if (!newest[k] || (slotRank[row.time_slot] || 0) > (slotRank[newest[k].time_slot] || 0)) newest[k] = row;
  }
  const byCategory = {};
  for (const row of Object.values(newest)) {
    const cat = (byCategory[row.category] = byCategory[row.category] || new Map());
    for (const st of parseDoc(row.content).stories) {
      if (!bulletCount(st)) continue;
      const key = normHeadline(st.headline);
      const prev = cat.get(key);
      const outlets = coverageOf(st).length;
      if (!prev) cat.set(key, { story: st, days: new Set([row.day]), outlets, last: row.day });
      else {
        prev.days.add(row.day);
        if (row.day >= prev.last) { prev.story = st; prev.last = row.day; prev.outlets = Math.max(prev.outlets, outlets); }
      }
    }
  }
  return byCategory;
}
function pickPeriodStories(storyMap, n) {
  return [...storyMap.values()]
    .sort((x, y) => (y.days.size - x.days.size) || (y.outlets - x.outlets) || (y.last < x.last ? -1 : y.last > x.last ? 1 : 0))
    .slice(0, n);
}

// The prompt forbids headings and bullets; the model emits them anyway often enough that
// asking is not a control. This is: a title line would be read aloud verbatim by the
// narrator and shown as a stray heading in the reader, so it is stripped rather than hoped
// against. Bullets keep their text and lose the marker — a recap that arrives as a list is
// still readable prose once the dashes are gone.
function stripRecapChrome(text) {
  return (text || '')
    .split('\n')
    .filter(line => !/^\s*#{1,6}\s+/.test(line))          // drop heading lines outright
    .map(line => line.replace(/^\s*[-*•]\s+/, ''))         // demote bullets to sentences
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function generatePeriodRecap(period, endDay, language = 'en') {
  const days = periodRange(period, endDay);
  console.log(`Generating ${period} recaps ending ${endDay} (${days.length} days)${language === 'ar' ? ' [AR]' : ''}`);
  const { data: rows, error } = await supabaseAdmin
    .from('news_summaries')
    .select('category, day, time_slot, content, audit_result')
    .in('day', days)
    .in('time_slot', ['Morning', 'Evening'])   // the daily digests only — never last period's recap
    .eq('language', language)
    .is('user_id', null).is('shared_key', null)
    .not('category', 'in', '("__completed__","__period__")');
  if (error) throw new Error(`Could not read the period's digests: ${error.message}`);
  const byCategory = periodStories(rows || []);
  const results = [];
  for (const category of DEFAULT_CATEGORIES) {
    const picked = byCategory[category] ? pickPeriodStories(byCategory[category], PERIOD_PICKS[period]) : [];
    if (!picked.length) {
      console.log(`  ⏭️  ${category} — no checked stories in the window`);
      continue;
    }
    // The picked stories, in digest form, so the writer, the check and the attribution all
    // read exactly the same thing.
    const digest = picked.map(p => `## ${p.story.headline}\n${p.story.lines.join('\n')}`).join('\n\n');
    let text = '', sources = null, report;
    try {
      const candidate = await generateBriefing(category, endDay, period, digest, language, { scope: period === 'Weekly' ? 'week' : 'month' });
      const gb = await groundBriefing({ category, timeSlot: period, language, briefing: candidate, digest });
      text = gb.briefing;
      report = gb.report;
      if (text) {
        // Stories from different days have no place in one day's list, so these carry the day
        // they were last reported instead of a position.
        const attributed = gb.sources || await attributeRecap({ category, timeSlot: period, language, recap: text, digest });
        sources = attributed && attributed.map(part => ({ ...part, stories: part.stories.map(st => ({ headline: st.headline, sources: st.sources, day: picked[st.index]?.last })) }));
        report.attributed = !!sources;
      }
    } catch (err) {
      report = { checked: false, passed: false, withheld: true, error: err.message };
    }
    // A withheld recap clears the stored one: an older, unchecked recap must not keep showing.
    await storeNews(category, endDay, period, text, null, null, null, null, language, text, null, { briefing: report, stories: picked.length });
    await saveBriefingSources(category, endDay, period, language, text ? sources : null);
    if (text && language === 'en') await pregenerateRecapTTS(text, `${category} / ${period} recap`, { category, timeSlot: period, language });
    console.log(text
      ? `  ✓ ${category} — ${text.split(/\s+/).length} words from ${picked.length} checked stories${sources ? ', attributed' : ''}`
      : `  ✗ ${category} — withheld (${report?.error || 'failed its check'})`);
    results.push({ category, words: text ? text.split(/\s+/).length : 0, stories: picked.length, withheld: !text });
  }
  if (!results.length) return null;   // nothing checked in this window — nothing to recap
  console.log(`✓ ${period} recaps for ${endDay} — ${results.filter(r => !r.withheld).length}/${results.length} published`);
  return results;
}

// Function to store news in Supabase
async function storeNews(category, day, timeSlot, content, userId = null, sharedKey = null, storiesContent = null, sourceArticles = null, language = 'en', briefing = null, leadImageUrl = null, auditResult = null, retrievalStats = null) {
  try {
    const generated_at = new Date().toISOString();

    let query = supabaseAdmin
      .from('news_summaries')
      .select('id')
      .eq('category', category)
      .eq('day', day)
      .eq('time_slot', timeSlot)
      .eq('language', language);

    if (sharedKey) {
      query = query.eq('shared_key', sharedKey).is('user_id', null);
    } else if (userId) {
      query = query.eq('user_id', userId).is('shared_key', null);
    } else {
      query = query.is('user_id', null).is('shared_key', null);
    }

    const { data: existing } = await query.maybeSingle();

    // Count stories in the generated content (number of ## headings in stories_content)
    // Story headings only. A "## Sources" heading the model sometimes adds to the cards was
    // being counted as a thirteenth story.
    const storyCount = storiesContent
      ? (storiesContent.match(/^#{1,3} (?!\[?(?:Sources|المصادر))/mg) || []).length
      : null;

    const updatePayload = { content, generated_at };
    if (storiesContent !== null) updatePayload.stories_content = storiesContent;
    if (sourceArticles !== null) updatePayload.source_articles = sourceArticles;
    if (storyCount !== null)     updatePayload.story_count = storyCount;
    if (briefing !== null)       updatePayload.briefing = briefing;
    if (leadImageUrl !== null)   updatePayload.lead_image_url = leadImageUrl;
    if (auditResult !== null)    updatePayload.audit_result = auditResult;
    // Which stories we could actually read, kept per story rather than as a log line, so
    // "written from the headline alone" is a queryable fact about the row the reader sees.
    // Trimmed deliberately: the full stats object carries per-lane debris nobody reads back.
    if (retrievalStats && retrievalStats.storyRetrieval) {
      updatePayload.retrieval_stats = {
        headlineOnly:               retrievalStats.headlineOnly ?? null,
        fromArticle:                retrievalStats.fromArticle ?? null,
        fromDescription:            retrievalStats.fromDescription ?? null,
        fromHeadline:               retrievalStats.fromHeadline ?? null,
        googleDecoded:              retrievalStats.googleDecoded ?? null,
        offRegion:                  retrievalStats.offRegion ?? null,
        droppedForNoBody:           retrievalStats.droppedForNoBody ?? null,
        retrievalPath:              retrievalStats.source || 'per-category',
        storiesRead:                retrievalStats.storiesRead ?? null,
        storiesTried:               retrievalStats.storiesTried ?? null,
        storiesWithMultipleAccounts: retrievalStats.storiesWithMultipleAccounts ?? null,
        stories:                    retrievalStats.storyRetrieval,
        bodyFailures:               (retrievalStats.bodyFailures || []).slice(0, 40),
        serperUsed:                 retrievalStats.serperUsed ?? null,
        serperSkipped:              retrievalStats.serperSkipped ?? null,
        googleBlocked:              retrievalStats.googleBlocked ?? null,
        coverageLinksFixed:         (retrievalStats.coverageLinksFixed || []).slice(0, 40),
        measuredAt:                 generated_at,
      };
    }

    const runUpsert = async (payload) => {
      if (existing) {
        return supabaseAdmin.from('news_summaries').update(payload).eq('id', existing.id);
      } else {
        const row = { category, day, time_slot: timeSlot, language, ...payload };
        if (sharedKey) row.shared_key = sharedKey;
        else if (userId) row.user_id = userId;
        return supabaseAdmin.from('news_summaries').insert(row);
      }
    };

    let { error } = await runUpsert(updatePayload);

    // If only the `briefing` column is missing, drop just briefing and keep the rest
    // (don't lose stories_content/source_articles to the broad fallback below).
    if (error && error.message?.includes('briefing')) {
      const { briefing: _omit, ...withoutBriefing } = updatePayload;
      console.warn(`⚠️  'briefing' column missing — storing without it. Run in Supabase:\n  ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS briefing text;`);
      ({ error } = await runUpsert(withoutBriefing));
    }

    // Same treatment for retrieval_stats: a missing column must not cost us the digest.
    if (error && error.message?.includes('retrieval_stats')) {
      const { retrieval_stats: _drop, ...withoutRetrieval } = updatePayload;
      console.warn(`⚠️  'retrieval_stats' column missing — storing without it. Run in Supabase:\n  ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS retrieval_stats jsonb;`);
      ({ error } = await runUpsert(withoutRetrieval));
    }

    // Graceful fallback: if optional columns don't exist yet, retry with just the core fields
    if (error && (error.message?.includes('stories_content') || error.message?.includes('source_articles') || error.message?.includes('language') || error.message?.includes('story_count') || error.code === '42703')) {
      console.warn(`⚠️  Optional column missing — retrying without optional columns. Run in Supabase:\n  ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS stories_content text;\n  ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS source_articles jsonb;\n  ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS language text DEFAULT 'en';\n  ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS story_count integer;`);
      ({ error } = await runUpsert({ content, generated_at }));
    }

    if (error) throw new Error(`Supabase error: ${error.message}`);

    console.log(`✅ Stored news for ${category} on ${day} at ${timeSlot} [${language}]${storiesContent ? ' (+ stories)' : ''}${sourceArticles ? ` (+ ${sourceArticles.length} sources)` : ''}${userId ? ` (user ${userId})` : ''}${sharedKey ? ` (shared_key: ${sharedKey})` : ''}`);
  } catch (error) {
    console.error(`Error storing news in Supabase:`, error);
    throw error;
  }
}


// Mirrors frontend cleanForTTS exactly — must stay in sync so MD5 cache keys align
function cleanForTTS(text) {
  return text
    .replace(/\*\*(?:Coverage|التغطية|المصادر):\*\*[^\n]*/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/·/g, ', ')
    .replace(/\.{2,}/g, '.')
    .replace(/[#*`[\]()]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Unreal Speech charges per character. At roughly $8 per million on their paid tiers, one
// story's narration is a fraction of a cent — but we synthesise every story in every
// category ahead of any listener, so the total is worth seeing rather than assuming.
const TTS_RATE_PER_CHAR = 8.0 / 1_000_000;
function trackTTSUsage(chars, { category = null, timeSlot = null, language = 'en', label = '' } = {}) {
  const cost = chars * TTS_RATE_PER_CHAR;
  trackUsage({
    service: 'unrealspeech', model: process.env.UNREALSPEECH_VOICE_ID || 'Scarlett',
    input_tokens: 0, output_tokens: 0,
    usage_metadata: { accounting_version: 2, input_characters: chars, price_per_character: TTS_RATE_PER_CHAR },
    web_searches: 0, search_cost_usd: 0,
    token_cost_usd: cost, estimated_cost_usd: cost,
    category, time_slot: timeSlot, content_type: 'tts', language,
    created_at: new Date().toISOString(),
  });
}

// Shared delivery for pre-generated stories/recaps and on-demand clips.
// Moderate expressiveness avoids pushing names/numbers toward unstable pronunciation.
// Preserve existing cached recordings; newly synthesized audio uses this delivery.
const unrealSpeechPayload = (text, voiceId) => ({
  Text: normalizeCurrencyText(text), VoiceId: voiceId, Bitrate: '64k',
  Speed: '0.03', Pitch: '1', Temperature: 0.45,
});

// ── Unreal Speech TTS helper ──
// Uses /stream for texts ≤1000 chars (returns binary directly, ~0.3s latency).
// Uses /speech for longer texts (returns JSON with OutputUri, then downloads).
async function callUnrealSpeech(text) {
  const apiKey = process.env.UNREALSPEECH_API_KEY;
  if (!apiKey) throw new Error('UNREALSPEECH_API_KEY not set');
  const voiceId = process.env.UNREALSPEECH_VOICE_ID || 'Scarlett';
  const trimmed = normalizeCurrencyText(text.trim());

  if (trimmed.length <= 1000) {
    const res = await fetch('https://api.v7.unrealspeech.com/stream', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(unrealSpeechPayload(trimmed, voiceId)),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Unreal Speech error: ${res.status} — ${err}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  // Longer text: /speech returns JSON { OutputUri } → download from CDN
  const res = await fetch('https://api.v7.unrealspeech.com/speech', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(unrealSpeechPayload(trimmed, voiceId)),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Unreal Speech error: ${res.status} — ${err}`);
  }
  const { OutputUri } = await res.json();
  if (!OutputUri) throw new Error('Unreal Speech: no OutputUri in response');
  const audioRes = await fetch(OutputUri);
  if (!audioRes.ok) throw new Error('Unreal Speech: failed to download audio from OutputUri');
  return Buffer.from(await audioRes.arrayBuffer());
}

// ── TTS pre-generation helpers ──

// Mirrors the frontend parseStories() exactly so cache keys align
function parseStoriesForTTS(raw) {
  if (!raw) return [];
  const sourcesStart = raw.search(/^#{1,3}\s+(?:\[)?Sources(?:\])?/im);
  const content = sourcesStart > -1 ? raw.slice(0, sourcesStart).trim() : raw.trim();
  const chunks = content.split(/(?=^#{1,3} )/m).filter(c => /^#{1,3} /.test(c.trim()));
  return chunks.map(chunk => {
    const lines = chunk.trim().split('\n');
    const headingRaw = lines[0].replace(/^#{1,3}\s+/, '').trim();
    const headline = headingRaw
      .replace(/^\[(.+?)\]\(https?:\/\/[^)]+\)$/, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[()[\]]/g, '')
      .trim();
    const rest = lines.slice(1).join('\n');
    const bullets = [...rest.matchAll(/^[-*]\s+(.+)$/gm)].map(m => m[1]).slice(0, 3);
    // The card's Summary, read exactly as the app's parser reads it (src/lib/stories.js).
    const summaryMatch = rest.match(/\*\*Summary:\*\*\s*([\s\S]+?)(?=\n\*\*[A-Z]|\n#{1,3} |$)/);
    if (!headline || bullets.length === 0) return null;
    return { headline, bullets, summary: summaryMatch ? summaryMatch[1].trim() : null };
  }).filter(Boolean);
}

// Mirrors buildStoryScript() + cleanForTTS() in the frontend — must stay in sync so MD5 cache keys
// align. The narrator reads the story's paragraph, as the card shows it: its Summary, or for a
// story without one its takeaways joined into sentences (storyParagraph / asSentences in
// src/lib/stories.js). No headline (Roy, 2026-10-18): the paragraph's first sentence already
// carries it, so reading both said the news twice. A sentence gets one full stop, never "..".
const endSentence = (t) => (/[.!?…"”’')]$/.test(t) ? t : `${t}.`);
function buildStoryScript(story) {
  const paragraph = story.summary && story.summary.trim()
    ? story.summary.trim()
    : story.bullets.map(b => (b || '').trim()).filter(Boolean).map(endSentence).join(' ');
  return cleanForTTS(paragraph);
}
// A recap is read as it stands, exactly as the app reads one (a pseudo-story whose takeaway is
// the whole recap text).
const buildRecapScript = (text) => cleanForTTS(endSentence(String(text || '').trim()));

// The same file name /api/tts-stream looks up. Since 27 May that has included the voice, and this
// pre-recording didn't — so every file it saved was one the app never asked for, and every
// listen needed the voice service live. Listening with no voice credit fell back to the phone's
// voice, which the iPhone silent switch mutes.
const ttsCacheFile = (text) => {
  const voiceId = process.env.UNREALSPEECH_VOICE_ID || 'Scarlett';
  return `${crypto.createHash('md5').update(`${voiceId}:${normalizeCurrencyText(text.trim())}`).digest('hex')}.mp3`;
};

// Whether a recording is already saved — a listing, not a download of the whole file.
async function ttsCached(fileName) {
  const { data } = await supabaseAdmin.storage.from('tts-cache').list('', { search: fileName, limit: 1 }).catch(() => ({ data: null }));
  return !!(data || []).some(f => f.name === fileName);
}

// Record one text and save it under the name the app will look for. Returns what happened.
async function pregenerateTTSText(text, label, meta = {}) {
  if (!process.env.UNREALSPEECH_API_KEY || !text || !text.trim()) return 'skipped';
  const fileName = ttsCacheFile(text);
  if (await ttsCached(fileName)) return 'cached';
  const audioBuffer = await callUnrealSpeech(text);
  trackTTSUsage(normalizeCurrencyText(text).length, { ...meta, label });
  const { error } = await supabaseAdmin.storage.from('tts-cache').upload(fileName, audioBuffer, { contentType: 'audio/mpeg', upsert: false });
  if (error) throw new Error(`upload failed: ${error.message}`);
  return 'recorded';
}

// Recaps are recorded when they are written, like stories, so the first listener does not wait
// for the whole recap to be made (4.4 s for World's on Oct 17, measured) (Roy, 2026-10-18).
async function pregenerateRecapTTS(text, label, meta = {}) {
  try {
    const what = await pregenerateTTSText(buildRecapScript(text), label, meta);
    console.log(`🔊 Recap audio ${what}: ${label}`);
  } catch (e) { console.warn(`  ✗ Recap audio failed for ${label}: ${e.message}`); }
}

async function pregenerateTTSForContent(content, label, meta = {}) {
  if (!process.env.UNREALSPEECH_API_KEY) { console.log('⚠️  UNREALSPEECH_API_KEY not set — skipping TTS pre-gen'); return; }

  const stories = parseStoriesForTTS(content);
  if (!stories.length) return;

  console.log(`🔊 Pre-generating TTS for ${stories.length} stories (${label})...`);

  for (const story of stories) {
    try {
      const text   = buildStoryScript(story);
      const fileName = ttsCacheFile(text);

      // Skip if already cached
      if (await ttsCached(fileName)) {
        console.log(`  ⏭️  Cached: ${story.headline.slice(0, 50)}`);
        continue;
      }

      let audioBuffer;
      try {
        audioBuffer = await callUnrealSpeech(text);
        trackTTSUsage(normalizeCurrencyText(text).length, { ...meta, label });
      } catch (ttsErr) {
        console.warn(`  ✗ Unreal Speech error for: ${story.headline.slice(0, 50)} — ${ttsErr.message}`);
        continue;
      }
      const { error: uploadErr } = await supabaseAdmin.storage
        .from('tts-cache')
        .upload(fileName, audioBuffer, { contentType: 'audio/mpeg', upsert: false });

      if (uploadErr) console.warn(`  ✗ Upload failed: ${uploadErr.message}`);
      else console.log(`  ✅ TTS cached: ${story.headline.slice(0, 50)}`);

      // Small delay to stay inside ElevenLabs rate limits
      await new Promise(r => setTimeout(r, 300));
    } catch (err) {
      console.warn(`  ✗ TTS error: ${err.message}`);
    }
  }
}

// Helper: generate and store one category, returns { storiesContent } on success, throws on failure
// Filled by generateAndStoreCategory, drained by generateAllNewsForTimeSlot into the run's
// generation_logs row. A module-scoped tally rather than a return value because three call
// sites invoke the category function and none of them currently read anything back.
let runRetrievalTally = { headlineOnly: 0, storiesRead: 0, storiesTried: 0, byCategory: [] };
const resetRetrievalTally = () => { runRetrievalTally = { headlineOnly: 0, storiesRead: 0, storiesTried: 0, byCategory: [] }; };

async function generateAndStoreCategory(category, targetDay, timeSlot, language = 'en', options = {}) {
  return withUsageContext({ category, timeSlot, language, day: targetDay },
    () => generateAndStoreCategoryWork(category, targetDay, timeSlot, language, options));
}

async function generateAndStoreCategoryWork(category, targetDay, timeSlot, language = 'en', { dryRun = false } = {}) {
  // Evening adds to Morning (Roy, 2026-10-18). Morning's stories stay exactly as published —
  // their text, cards, check and recorded audio — and Evening writes only what is new since,
  // placed on top and marked New, with no twelve-story limit. It used to have the model copy
  // Morning's stories out again and append the new ones, then rewrote every card, re-checked
  // everything and kept the first twelve — so with a full Morning, nothing new survived. With
  // no Morning digest (Morning never ran that day) Evening is an ordinary edition.
  let morning = null;
  if (timeSlot === 'Evening') {
    const { data: morningRow, error: morningError } = await supabaseAdmin
      .from('news_summaries')
      .select('content, stories_content, source_articles, retrieval_stats, briefing, briefing_sources, audit_result, lead_image_url')
      .eq('category', category).eq('day', targetDay).eq('time_slot', 'Morning').eq('language', language)
      .is('user_id', null).is('shared_key', null)
      .maybeSingle();
    if(morningError)throw Error('Cannot read morning edition safely; evening generation stopped');
    if (morningRow?.content) {
      const urls = new Set();
      for (const a of Object.values(morningRow.source_articles || {})) if (a?.url) urls.add(a.url);
      for (const st of morningRow.retrieval_stats?.stories || []) for (const m of st.members || []) if (m.url) urls.add(m.url);
      for (const m of morningRow.content.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) urls.add(m[1]);
      morning = { digest: morningRow.content, cards: morningRow.stories_content || null, urls, row:morningRow };
    }
  }

  const gen = await generateNews(category, targetDay, timeSlot, 3, null, null, language, morning);
  const reuseMorning = async () => {
    const row=morning.row;
    await storeNews(category,targetDay,timeSlot,row.content,null,null,row.stories_content,row.source_articles,language,row.briefing||'',row.lead_image_url,row.audit_result,{...row.retrieval_stats,eveningReuse:{newStories:0,reusedMorning:true}});
    await saveBriefingSources(category,targetDay,timeSlot,language,row.briefing_sources||null);
    return {reusedMorning:true,newStories:0};
  };
  const morningAudit=morning?.row?.audit_result;
  const morningVerified=morningAudit?.checked&&!morningAudit.error&&!morningAudit.recheckError&&(!morningAudit.reserveCheck||(morningAudit.reserveCheck.checked&&!morningAudit.reserveCheck.error&&!morningAudit.reserveCheck.recheckError));
  if(morningVerified&&!parseDoc(gen.summary).stories.length)return reuseMorning();
  const { sourceArticles, retrievalStats } = gen;
  let digestContent = gen.summary;
  let storiesContent = gen.cards || null;
  const sourcesPrefix = gen.sourcesPrefix || `SEARCH RESULTS (ground truth):\n${gen.searchContext}`;

  // First real http:// image from the article pool — used as the per-digest lead image
  const leadImageUrl = (sourceArticles || []).find(a => a.imageUrl?.startsWith('http'))?.imageUrl || null;

  const hasStories = (doc) => parseDoc(doc).stories.length > 0;
  if (GENERATE_STORIES_CONTENT && !storiesContent && hasStories(digestContent)) {
    try {
      storiesContent = await generateStoriesContent(category, targetDay, timeSlot, digestContent, language);
    } catch (err) {
      console.warn(`Stories generation failed for ${category}, falling back to digest:`, err.message);
    }
  }

  // Nothing is published that cannot be traced to what we retrieved — the digest and the cards
  // people read are checked, unsupported statements rewritten from the articles, and a story
  // left with nothing supported is dropped. See groundDigest.
  const gate = await isAuditEnabled();
  let auditResult = null;
  if (gate && hasStories(digestContent)) {
    const auditInput={category,timeSlot,language,digest:digestContent,cards:storiesContent,prefix:sourcesPrefix};
    const g = await eveningCheckpoint({category,day:targetDay,timeSlot,language},'checked-stories',auditInput,async()=>{const checked=await groundDigest(auditInput);if(!checked.report?.checked||checked.report.error||checked.report.recheckError)throw Error('Evening story check incomplete');return checked;});
    digestContent = g.digest; storiesContent = g.cards; auditResult = g.report;
  }

  // A feed short of its twelve — a story dropped by the check, or one the writer could not
  // support — is topped up from the reserves rather than published short or padded.
  const published = parseDoc(digestContent).stories.length;
  if (!morning && gen.writeReserves && published < FEED_STORIES) {
    const need = FEED_STORIES - published;
    try {
      const extra = await gen.writeReserves(need);
      let xd = extra.digest, xc = extra.cards;
      if (!xc && GENERATE_STORIES_CONTENT) xc = await generateStoriesContent(category, targetDay, timeSlot, xd, language);
      let xr = null;
      if (gate) {
        const g2 = await groundDigest({ category, timeSlot, language, digest: xd, cards: xc, prefix: extra.prefix });
        xd = g2.digest; xc = g2.cards; xr = g2.report;
      }
      const merged = mergeReserves({ digest: digestContent, cards: storiesContent }, { digest: xd, cards: xc }, need);
      digestContent = merged.digest; storiesContent = merged.cards;
      if (auditResult) {
        auditResult.replaced = merged.added;
        // Only a check whose stories were actually published bears on whether the feed is verified.
        if (merged.added.length) auditResult.reserveCheck = xr; else auditResult.reserveCheckUnused = xr;
      }
      console.log(`♻️  ${category}: ${published} published, ${merged.added.length} of ${need} missing stories replaced from the reserves`);
    } catch (err) {
      console.warn(`♻️  ${category}: could not replace from the reserves — publishing ${published}:`, err.message);
    }
  }

  if(morningVerified&&!parseDoc(digestContent).stories.length&&auditResult?.checked&&!auditResult.error&&!auditResult.recheckError)return reuseMorning();

  const newAudioContent=storiesContent||digestContent;
  // Evening: what is new goes on top, marked New; Morning's stories follow exactly as published.
  if (morning) {
    const N = parseDoc(digestContent), M = parseDoc(morning.digest);
    N.stories.forEach(st => { st.lines = st.lines.filter(l => !/^\*\*Status:\*\*/.test(l)); st.lines.push('**Status:** New'); });
    const sourceLines = (t) => (t || '').split('\n').filter(l => /^\s*[-*]\s+\[/.test(l));
    const sources = [...new Set([...sourceLines(N.tail), ...sourceLines(M.tail)])];
    console.log(`🌆 ${category}: ${N.stories.length} new since this morning, above Morning's ${M.stories.length}`);
    digestContent = renderDoc({ head: '', stories: [...N.stories, ...M.stories], tail: sources.length ? `## Sources\n${sources.join('\n')}` : '' });
    if (storiesContent || morning.cards) {
      const NC = storiesContent ? parseDoc(storiesContent).stories : [];
      const MC = morning.cards ? parseDoc(morning.cards).stories : [];
      storiesContent = renderDoc({ head: '', stories: [...NC, ...MC], tail: '' });
    }
  }

  // Nothing left that passed the check: do not store an empty feed as a success. Failing the
  // category sends it through the normal retry and, if that fails too, the failure alert.
  if (!parseDoc(digestContent).stories.length) {
    const why = auditResult?.withheld?.length
      ? `the fact-check could not run (${auditResult.withheld[0].error})`
      : 'no story had a supported summary';
    throw new Error(`Nothing verified to publish for ${category} — ${why}`);
  }

  // Twelve, as decided. The writer can split one item into several stories when grouping merged
  // separate events into it — Basketball came out at 15 from 12 items, every one a real story —
  // so the feed is trimmed back to its target, keeping the highest-ranked, which come first.
  // Cards never carry a Sources section; the model adds one now and then regardless.
  {
    const D = parseDoc(digestContent);
    const C = storiesContent ? parseDoc(storiesContent) : null;
    if (!morning && D.stories.length > FEED_STORIES) {
      const keep = new Set(D.stories.slice(0, FEED_STORIES).map(st => normHeadline(st.headline)));
      const byPosition = C && C.stories.length === D.stories.length;
      console.log(`✂️  ${category}: ${D.stories.length} stories written, trimmed to ${FEED_STORIES}`);
      D.stories = D.stories.slice(0, FEED_STORIES);
      digestContent = renderDoc(D);
      if (C) C.stories = byPosition ? C.stories.slice(0, FEED_STORIES) : C.stories.filter(c => keep.has(normHeadline(c.headline)));
    }
    if (C) storiesContent = renderDoc({ ...C, tail: '' });
  }

  // A dry run (local testing only, see LOCAL_PREVIEW) stops here: nothing is stored or recorded.
  if (dryRun) return { digest: digestContent, cards: storiesContent, auditResult, retrievalStats };

  // An empty string also clears an older recap on regeneration; null would leave it stored.
  let briefing = '';
  let briefingSources = null;
  const digestVerified = gate && auditResult?.checked && !auditResult.error && !auditResult.recheckError
    && (!auditResult.reserveCheck || (auditResult.reserveCheck.checked && !auditResult.reserveCheck.error && !auditResult.reserveCheck.recheckError));
  if (!auditResult) auditResult = { checked: false, flags: [] };
  if (!digestVerified) {
    auditResult.briefing = { checked: false, passed: false, withheld: true, error: 'Source digest was not fully verified' };
  } else {
    try {
      const meta={category,day:targetDay,timeSlot,language};
      const candidate = await eveningCheckpoint(meta,'recap-draft',{digestContent},()=>generateBriefing(category,targetDay,timeSlot,digestContent,language));
      const gb = await eveningCheckpoint(meta,'checked-recap',{digestContent,candidate},()=>groundBriefing({category,timeSlot,language,briefing:candidate,digest:digestContent}));
      briefing = gb.briefing;
      auditResult.briefing = gb.report;
      if (briefing) {
        briefingSources = gb.sources || await eveningCheckpoint(meta,'recap-attribution',{briefing,digestContent},()=>attributeRecap({category,timeSlot,language,recap:briefing,digest:digestContent}));
        auditResult.briefing.attributed = !!briefingSources;
      }
    } catch (err) {
      auditResult.briefing = { checked: false, passed: false, withheld: true, error: err.message };
      console.warn(`Briefing withheld for ${category}:`, err.message);
    }
  }

  if (auditResult?.checked) {
    console.log(`🧾 ${category}${language === 'ar' ? ' [AR]' : ''}: ${auditResult.flags.length} unsupported statement(s) found · `
      + `${auditResult.repaired} stor${auditResult.repaired === 1 ? 'y' : 'ies'} rewritten · `
      + `${auditResult.removedAfterRepair.length} removed after rewriting · ${auditResult.emptied.length} dropped · `
      + `${(auditResult.replaced || []).length} replaced`);
  }

  await storeNews(category, targetDay, timeSlot, digestContent, null, null, storiesContent, sourceArticles, language, briefing, leadImageUrl, auditResult, retrievalStats);
  // Cleared along with a withheld recap, so stale attributions never outlive the text.
  await saveBriefingSources(category, targetDay, timeSlot, language, briefing ? briefingSources : null);
  if (briefing && language === 'en') pregenerateRecapTTS(briefing, `${category} / ${timeSlot} recap`, { category, timeSlot, language });

  if (retrievalStats && typeof retrievalStats.headlineOnly === 'number') {
    runRetrievalTally.headlineOnly += retrievalStats.headlineOnly;
    runRetrievalTally.storiesRead  += retrievalStats.storiesRead  || 0;
    runRetrievalTally.storiesTried += retrievalStats.storiesTried || 0;
    runRetrievalTally.fromArticle  = (runRetrievalTally.fromArticle  || 0) + (retrievalStats.fromArticle  || 0);
    runRetrievalTally.fromDescription = (runRetrievalTally.fromDescription || 0) + (retrievalStats.fromDescription || 0);
    runRetrievalTally.fromHeadline = (runRetrievalTally.fromHeadline || 0) + (retrievalStats.fromHeadline || 0);
    runRetrievalTally.droppedNoBody = (runRetrievalTally.droppedNoBody || 0) + (retrievalStats.droppedForNoBody || 0);
    runRetrievalTally.byCategory.push({
      category, language,
      headlineOnly: retrievalStats.headlineOnly,
      fromArticle: retrievalStats.fromArticle ?? null,
      fromHeadline: retrievalStats.fromHeadline ?? null,
      storiesTried: retrievalStats.storiesTried || 0,
    });
    console.log(`📊 ${category}${language === 'ar' ? ' [AR]' : ''}: `
      + `${retrievalStats.fromArticle ?? '?'} from articles, ${retrievalStats.fromDescription ?? 0} from descriptions, ${retrievalStats.fromHeadline ?? '?'} from headlines`
      + (retrievalStats.googleDecodeTried ? ` · ${retrievalStats.googleDecoded}/${retrievalStats.googleDecodeTried} Google links decoded` : '')
      + (retrievalStats.droppedForNoBody ? ` · ${retrievalStats.droppedForNoBody} passed over, paywalled throughout` : ''));
    if (retrievalStats.headlineOnly > 0) {
      const which = (retrievalStats.storyRetrieval || [])
        .filter(st => st.bodyMissing)
        .map(st => `#${st.rank} "${(st.headline || '').slice(0, 50)}" (${st.reasons.join(', ') || 'unknown'})`);
      console.log(`📰 ${category}${language === 'ar' ? ' [AR]' : ''}: ${retrievalStats.headlineOnly} of `
        + `${retrievalStats.storiesTried} written from the headline alone — ${which.join(' · ')}`);
    }
  }

  // Only pre-generate TTS for English (Arabic TTS not supported yet). The app reads each story's
  // card (headline + takeaways), falling back to the digest's first bullets only when there are no
  // cards — so record that, once. Recording the digest as well paid for audio nobody plays.
  if (language === 'en') {
    const which = storiesContent ? 'stories' : 'digest';
    pregenerateTTSForContent(morning ? newAudioContent : (storiesContent || digestContent), `${category} / ${timeSlot} / ${which}`, { category, timeSlot, language }).catch(err =>
      console.warn(`TTS pre-gen (${which}) failed for ${category}:`, err.message)
    );
  }
}

// Function to generate all news for a time slot
// day defaults to today (UAE) — pass an explicit YYYY-MM-DD to backfill a specific date
// language: 'en' (default) or 'ar'. Arabic is only generated for Morning.
// categories: optional array to generate only specific categories (defaults to DEFAULT_CATEGORIES)
// Sent only when a generation cycle finishes with categories that never recovered after
// every retry (reconciliation pass + DB-verification final retry) — not for individual
// retries succeeding, which is the self-correcting path working as intended. Requires
// ADMIN_ALERT_EMAIL to be set; skips (with a log line) if it isn't, rather than failing
// the generation run over a missing notification address.
async function sendGenerationFailureAlert(timeSlot, day, language, failedList, succeededCount, totalCount) {
  const to = process.env.ADMIN_ALERT_EMAIL;
  if (!to) { console.warn('⚠️  ADMIN_ALERT_EMAIL not set — skipping failure alert email'); return; }
  try {
    const langLabel = language === 'ar' ? ' [AR]' : '';
    const list = failedList.map(f => `<li><strong>${f.category}</strong> — ${f.error}</li>`).join('');
    await resend.emails.send({
      from: process.env.FROM_EMAIL || 'noreply@resend.dev',
      to,
      subject: `⚠️ RadioNews: ${timeSlot}${langLabel} generation incomplete on ${day} (${failedList.length} categories)`,
      html: `<p>${succeededCount}/${totalCount} categories generated successfully for ${timeSlot}${langLabel} on ${day}. The following failed even after automatic retries:</p><ul>${list}</ul><p>These categories will show no news for this slot until manually regenerated from the admin dashboard.</p>`,
    });
    console.log(`📧 Failure alert email sent to ${to}`);
  } catch (err) {
    console.warn('Could not send failure alert email:', err.message);
  }
}

// A one-token request, costing a fraction of a cent, that answers the one question to ask before a
// run: can we write anything at all? Only a credit or key problem stops the run. A busy or briefly
// unreachable API is left to the run's own retries rather than cancelling a whole morning.
async function anthropicPreflight() {
  try {
    const r = await fetchAnthropic({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }),
      signal: AbortSignal.timeout(20000),
    }, { contentType: 'preflight' });
    if (r.ok) return { ok: true };
    const body = await r.text().catch(() => '');
    let message = body;
    try { message = JSON.parse(body)?.error?.message || body; } catch {}
    const blocking = r.status === 401 || r.status === 403 || (r.status === 400 && /credit balance/i.test(message));
    return blocking ? { ok: false, error: `Anthropic ${r.status}: ${message.slice(0, 160)}` } : { ok: true, warning: `Anthropic ${r.status}` };
  } catch (e) {
    return { ok: true, warning: e.message };
  }
}

// Which full runs are in progress on this instance. GitHub's schedulers are unreliable — on
// 11 Oct the 02:00 UTC morning cron fired at 08:01, two minutes after a manual run, and the
// watchdog had already triggered one at 06:14 — so two English runs wrote the same rows in
// parallel and every morning was paid for twice. Render runs one instance, so in-memory is
// enough; a restart clears it, which is right, because a restart also kills the run.
const runningGenerations = new Set();
const runKey = (day, slot, language) => `${day}|${slot}|${language}`;

// Did today's run for this slot already succeed? A run that failed on every category (an empty
// balance, say) does not count, so the next automatic trigger still retries it.
async function slotAlreadyGenerated(day, slot, language) {
  try {
    const { data } = await supabaseAdmin.from('generation_logs')
      .select('completed_at, categories_succeeded, categories_failed')
      .eq('day', day).eq('time_slot', slot).eq('language', language)
      .not('completed_at', 'is', null)
      .order('started_at', { ascending: false }).limit(3);
    return (data || []).some(r => {
      const ok = Array.isArray(r.categories_succeeded) ? r.categories_succeeded.length : (r.categories_succeeded || 0);
      const failed = Array.isArray(r.categories_failed) ? r.categories_failed.length : (r.categories_failed || 0);
      return ok > 0 && ok >= failed;
    });
  } catch { return false; }
}

async function generateAllNewsForTimeSlot(timeSlot, day = null, language = 'en', categories = null) {
  const targetDay = day || getTodayDate();
  // Arabic default run: skip any category with no Arabic query rather than falling
  // through to CATEGORY_SEARCH_QUERIES's generic `|| category` fallback, which would
  // search Serper for the literal English category name (e.g. "AI") as Arabic content.
  const targetCategories = categories || (language === 'ar' ? DEFAULT_CATEGORIES.filter(c => ARABIC_CATEGORY_QUERIES[c]) : DEFAULT_CATEGORIES);
  const langLabel = language === 'ar' ? ' [AR]' : '';
  // A full run only; a single-category regenerate does not lock the slot.
  const lock = categories ? null : runKey(targetDay, timeSlot, language);
  if (lock && runningGenerations.has(lock)) {
    console.log(`⏭️  ${timeSlot}${langLabel} for ${targetDay} is already running — not starting a second one`);
    return;
  }
  if (lock) runningGenerations.add(lock);
  try {
  const startedAt = new Date();
  resetRetrievalTally();

  // Written immediately, not at the end — the watchdog workflow needs "started" to flip
  // true within seconds of a real run beginning, not ~19 minutes later when the full log
  // row used to land. Without this, "no log row yet" was indistinguishable from "never
  // started," and the watchdog would have triggered a duplicate run on top of one already
  // in progress. This write is mandatory: do not buy generation we cannot persist.
  let generationLogId = null;
  try {
    const { data: logRow, error: logErr } = await supabaseAdmin
      .from('generation_logs')
      .insert({ day: targetDay, time_slot: timeSlot, language, started_at: startedAt.toISOString() })
      .select('id').single();
    if (logErr) throw logErr;
    generationLogId = logRow.id;
  } catch (err) {
    throw new Error('Generation stopped before provider calls: database write unavailable: ' + err.message);
  }

  // Arabic is Morning-only
  if (language === 'ar' && timeSlot !== 'Morning') {
    console.log(`⏭️  Skipping Arabic generation for ${timeSlot} — Arabic is Morning-only`);
    return;
  }

  // Nothing can be written without Anthropic credit, so check before anything is spent or removed.
  // Retrieval spends Serper lookups, and the very next step clears this slot's existing news — so a
  // run against an empty balance used to wipe the previous stories, pay for the lookups, and
  // publish nothing. Now it stops here and leaves the previous news in place.
  const preflight = await anthropicPreflight();
  if (!preflight.ok) {
    console.warn(`⛔ ${timeSlot}${langLabel} for ${targetDay} not run — ${preflight.error}. Existing news left in place.`);
    const notRun = targetCategories.map(category => ({ category, error: `Not run: ${preflight.error}` }));
    try {
      if (generationLogId) {
        await supabaseAdmin.from('generation_logs').update({
          completed_at: new Date().toISOString(), total_duration_seconds: Math.round((Date.now() - startedAt) / 1000),
          categories_succeeded: [], categories_failed: notRun, retry_succeeded: [], retry_failed: notRun,
        }).eq('id', generationLogId);
      }
    } catch (e) { console.warn('Could not record the skipped run:', e.message); }
    if (targetDay === getTodayDate()) await sendGenerationFailureAlert(timeSlot, targetDay, language, notRun, 0, targetCategories.length);
    return;
  }

  // ── Delete existing rows for this slot before generating fresh content ──────
  // This prevents stale data from a previous (possibly partial) run from showing
  // alongside newly generated content.
  try {
    // A run for named categories replaces only those rows. Deleting the slot's completion marker
    // too hid the whole day from the app for as long as one topic took to regenerate — the app
    // lists a day only once its marker exists (2026-10-18).
    const toDelete = categories ? [...targetCategories] : [...targetCategories, '__completed__'];
    const { error: delError } = await supabaseAdmin
      .from('news_summaries')
      .delete()
      .eq('day', targetDay)
      .eq('time_slot', timeSlot)
      .eq('language', language)
      .in('category', toDelete)
      .is('user_id', null)
      .is('shared_key', null);
    if (delError) console.warn(`⚠️  Could not delete existing rows before generation:`, delError.message);
    else console.log(`🗑️  Cleared ${toDelete.length} existing rows for ${timeSlot}${langLabel} on ${targetDay}`);
  } catch (err) {
    console.warn(`⚠️  Delete step threw:`, err.message);
  }

  console.log(`\n🚀 Starting news generation for ${timeSlot}${langLabel} on ${targetDay} (${targetCategories.length} categories)...`);

  // ── Keep-alive self-ping ─────────────────────────────────────────────────
  // Render free tier spins down after 15 min of no incoming requests.
  // Pinging our own /health every 10 min resets that timer so the full
  // ~19-min sequential generation run completes without being killed.
  const RENDER_URL = process.env.RENDER_EXTERNAL_URL || process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 3001}`;
  const keepAliveTimer = setInterval(() => {
    fetch(`${RENDER_URL}/health`)
      .then(() => console.log('🔁 Keep-alive ping sent'))
      .catch(err => console.warn('⚠️  Keep-alive ping failed:', err.message));
  }, 10 * 60 * 1000); // every 10 minutes

  const succeeded   = [];
  const failed      = []; // [{ category, error }]

  // ── Main generation pass ─────────────────────────────────────────────────
  // Sequential with a short inter-category delay to stay within Serper/Claude
  // rate limits. The curl connection (--max-time 2400) keeps the Render dyno
  // alive for the full ~19 min this takes; no need for parallelism.
  for (const category of targetCategories) {
    try {
      await generateAndStoreCategory(category, targetDay, timeSlot, language);
      succeeded.push(category);
      console.log(`  ✅ ${category}${langLabel}`);
    } catch (error) {
      console.error(`  ❌ ${category}${langLabel}: ${error.message}`);
      failed.push({ category, error: error.message });
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }

  // ── Reconciliation pass: retry each failed category once ─────────────────
  const retrySucceeded = [];
  const retryFailed    = [];

  if (failed.length > 0) {
    console.log(`\n🔄 Reconciliation: retrying ${failed.length} failed ${failed.length === 1 ? 'category' : 'categories'}...`);
    for (const { category } of failed) {
      try {
        console.log(`  ↩️  Retrying ${category}${langLabel}...`);
        await new Promise(resolve => setTimeout(resolve, 10000));
        await generateAndStoreCategory(category, targetDay, timeSlot, language);
        retrySucceeded.push(category);
        console.log(`  ✅ Retry succeeded: ${category}${langLabel}`);
      } catch (error) {
        console.error(`  ❌ Retry failed: ${category}${langLabel}: ${error.message}`);
        retryFailed.push({ category, error: error.message });
      }
    }
  }

  // ── DB verification pass: confirm rows actually landed in Supabase ──────────
  // generateAndStoreCategory() can succeed without throwing even when the stories
  // sub-step fails silently, so throw-based reconciliation is insufficient.
  // Query what's actually stored and retry any category that is still absent.
  const dbVerifyFailed = [];
  try {
    const { data: storedRows, error: verifyErr } = await supabaseAdmin
      .from('news_summaries')
      .select('category')
      .eq('day', targetDay)
      .eq('time_slot', timeSlot)
      .eq('language', language)
      .is('user_id', null)
      .is('shared_key', null)
      .in('category', targetCategories);

    if (verifyErr) {
      console.warn(`⚠️  DB verification query failed: ${verifyErr.message}`);
    } else {
      const storedSet = new Set((storedRows || []).map(r => r.category));
      const missingCategories = targetCategories.filter(c => !storedSet.has(c));

      if (missingCategories.length > 0) {
        console.log(`\n🔍 DB verification found ${missingCategories.length} missing ${missingCategories.length === 1 ? 'category' : 'categories'}: ${missingCategories.join(', ')}`);
        for (const category of missingCategories) {
          try {
            console.log(`  🔁 Final retry: ${category}${langLabel}...`);
            await new Promise(resolve => setTimeout(resolve, 10000));
            await generateAndStoreCategory(category, targetDay, timeSlot, language);
            retrySucceeded.push(category);
            console.log(`  ✅ Final retry succeeded: ${category}${langLabel}`);
          } catch (error) {
            console.error(`  ❌ Final retry failed: ${category}${langLabel}: ${error.message}`);
            dbVerifyFailed.push({ category, error: error.message });
          }
        }
      } else {
        console.log(`\n✅ DB verification: all ${targetCategories.length} categories confirmed in Supabase`);
      }
    }
  } catch (err) {
    console.warn(`⚠️  DB verification pass threw: ${err.message}`);
  }

  const totalSucceeded = succeeded.length + retrySucceeded.length;
  const allFailed = [...retryFailed, ...dbVerifyFailed];
  console.log(`\n✨ Generation complete for ${timeSlot}${langLabel} on ${targetDay} — ${totalSucceeded}/${targetCategories.length} categories succeeded`);
  if (allFailed.length > 0) {
    console.warn(`⚠️  Permanently failed: ${allFailed.map(f => f.category).join(', ')}`);
    if (targetDay === getTodayDate()) {
      await sendGenerationFailureAlert(timeSlot, targetDay, language, allFailed, totalSucceeded, targetCategories.length);
    }
  }

  // ── Completion marker (one per language per slot) ─────────────────────────
  try {
    await storeNews('__completed__', targetDay, timeSlot, 'completed', null, null, null, null, language);
    console.log(`✅ Completion marker written for ${timeSlot}${langLabel} on ${targetDay}`);
  } catch (err) {
    console.warn(`Could not write completion marker:`, err.message);
  }

  // ── Generation log ────────────────────────────────────────────────────────
  const completedAt       = new Date();
  const durationSeconds   = Math.round((completedAt - startedAt) / 1000);
  try {
    const payload = {
      day:                    targetDay,
      time_slot:              timeSlot,
      language:               language,
      started_at:             startedAt.toISOString(),
      completed_at:           completedAt.toISOString(),
      total_duration_seconds: durationSeconds,
      categories_succeeded:   succeeded,
      categories_failed:      failed,
      retry_succeeded:        retrySucceeded,
      retry_failed:           allFailed,
      // How much of this run was written without ever reading an article.
      headline_only_count:    runRetrievalTally.headlineOnly,
      stories_read_count:     runRetrievalTally.storiesRead,
      stories_tried_count:    runRetrievalTally.storiesTried,
    };
    // Fill in the row written at the top of this function (see generationLogId) rather
    // than inserting a second one — falls back to insert if that row is missing for any
    // reason (e.g. the start-of-run write failed).
    const write = (body) => generationLogId
      ? supabaseAdmin.from('generation_logs').update(body).eq('id', generationLogId)
      : supabaseAdmin.from('generation_logs').insert(body);

    let { error: updateErr } = await write(payload);
    // The retrieval columns are new. Without them the run log must still be written —
    // losing the duration and the success counts to track a nice-to-have would be a poor trade.
    if (updateErr && (updateErr.message?.includes('headline_only_count')
                   || updateErr.message?.includes('stories_read_count')
                   || updateErr.message?.includes('stories_tried_count')
                   || updateErr.code === '42703')) {
      console.warn(`⚠️  Retrieval columns missing on generation_logs — storing without them. Run in Supabase:
  ALTER TABLE generation_logs ADD COLUMN IF NOT EXISTS headline_only_count integer;
  ALTER TABLE generation_logs ADD COLUMN IF NOT EXISTS stories_read_count integer;
  ALTER TABLE generation_logs ADD COLUMN IF NOT EXISTS stories_tried_count integer;`);
      const { headline_only_count: _a, stories_read_count: _b, stories_tried_count: _c, ...core } = payload;
      ({ error: updateErr } = await write(core));
    }
    if (updateErr && generationLogId) await supabaseAdmin.from('generation_logs').insert(payload);
    console.log(`📝 Generation log saved (${durationSeconds}s, ${totalSucceeded}/${targetCategories.length} ok) — `
      + `${runRetrievalTally.fromArticle || 0} stories from articles, ${runRetrievalTally.fromDescription || 0} from descriptions, `
      + `${runRetrievalTally.fromHeadline || 0} from headlines, ${runRetrievalTally.droppedNoBody || 0} passed over as paywalled throughout`);
  } catch (err) {
    console.warn(`Could not save generation log:`, err.message);
  }

  clearInterval(keepAliveTimer);
  } finally {
    if (lock) runningGenerations.delete(lock);
  }
}

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), newsFormat: 'headline-programme-v1', revision: process.env.RENDER_GIT_COMMIT || process.env.COMMIT_SHA || null });
});

// ── Generation completeness — real content, not the __completed__ marker ───────
// __completed__ gets written unconditionally at the end of a run, even when every
// category failed, so it can't answer "did this slot actually generate." This counts
// real rows against the expected category list instead — used by the watchdog workflow
// to tell "never ran" apart from "ran and produced content."
app.get('/api/generation-status', async (req, res) => {
  try {
    const { slot, day, language = 'en' } = req.query;
    if (!slot) return res.status(400).json({ error: 'slot is required (morning or evening)' });
    const timeSlot = slot.charAt(0).toUpperCase() + slot.slice(1).toLowerCase();
    const targetDay = day || getTodayDate();

    const targetCategories = language === 'ar' ? DEFAULT_CATEGORIES.filter(c => ARABIC_CATEGORY_QUERIES[c]) : DEFAULT_CATEGORIES;

    const { data: rows, error } = await supabaseAdmin
      .from('news_summaries')
      .select('category, content')
      .eq('day', targetDay).eq('time_slot', timeSlot).eq('language', language)
      .is('user_id', null).is('shared_key', null)
      .in('category', targetCategories);
    if (error) throw error;

    const withContent = new Set((rows || []).filter(r => r.content).map(r => r.category));
    const missing = targetCategories.filter(c => !withContent.has(c));

    const { data: logRow } = await supabaseAdmin
      .from('generation_logs')
      .select('started_at, completed_at')
      .eq('day', targetDay).eq('time_slot', timeSlot).eq('language', language)
      .order('started_at', { ascending: false }).limit(1).maybeSingle();

    res.json({
      day: targetDay, timeSlot, language,
      started: !!logRow,
      startedAt: logRow?.started_at || null,
      completedAt: logRow?.completed_at || null,
      succeededCount: withContent.size,
      totalCount: targetCategories.length,
      complete: missing.length === 0,
      missing,
      // The watchdog checks this before self-triggering — a deliberately paused
      // pipeline is not the same failure as a missed scheduled run, and must not be
      // "fixed" by turning generation back on behind the admin's back.
      generationEnabled: await isGenerationEnabled(),
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});


app.post('/api/user/custom-category', async (req, res) => {
  try {
    const { user_id, category_name, category_description, shared_key_override } = req.body;
    if (!user_id || !category_name) return res.status(400).json({ error: 'user_id and category_name are required' });

    const todayUAE = getTodayDate();
    const sharedKey = shared_key_override || (category_description || category_name).toLowerCase().trim();

    // Check abuse lock
    const { data: userRow } = await supabaseAdmin.from('users').select('category_locked_until').eq('id', user_id).maybeSingle();
    if (userRow?.category_locked_until >= todayUAE) {
      return res.status(429).json({ error: 'You can create a new category starting tomorrow.' });
    }

    // Soft-delete existing active category for this user
    await supabaseAdmin.from('custom_categories')
      .update({ deleted_at: new Date().toISOString() })
      .eq('user_id', user_id)
      .is('deleted_at', null);

    // Generate embedding for semantic similarity (best-effort, don't block on failure)
    const descriptionText = (category_description || category_name).trim();
    const embedding = await generateEmbedding(descriptionText);

    // Insert new category
    const row = {
      user_id,
      category_name: category_name.trim().slice(0, 25),
      category_description: descriptionText,
      shared_key: sharedKey,
      created_at: new Date().toISOString()
    };
    if (embedding) row.description_embedding = embedding;
    const { error } = await supabaseAdmin.from('custom_categories').insert(row);
    if (error) throw error;

    res.json({ success: true, shared_key: sharedKey });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.delete('/api/user/custom-category', async (req, res) => {
  try {
    const { user_id, category_name } = req.body;
    if (!user_id || !category_name) return res.status(400).json({ error: 'user_id and category_name are required' });

    const todayUAE = getTodayDate();

    await supabaseAdmin.from('custom_categories')
      .update({ deleted_at: new Date().toISOString() })
      .eq('user_id', user_id)
      .eq('category_name', category_name)
      .is('deleted_at', null);

    // Lock user from creating another category today
    await supabaseAdmin.from('users').update({ category_locked_until: todayUAE }).eq('id', user_id);

    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Generate news for a single custom category
app.post('/api/generate/custom-category', async (req, res) => {
  const { user_id, category, description, day, timeSlot } = req.body;

  if (!category || !day || !timeSlot) {
    return res.status(400).json({ error: 'category, day and timeSlot are required' });
  }

  const sharedKey = (description || category).toLowerCase().trim();
  const todayUAE = getTodayDate();

  // Check if news already exists for this sharedKey + day + 'Daily'
  const { data: existing } = await supabaseAdmin.from('news_summaries')
    .select('id').eq('shared_key', sharedKey).eq('day', day).eq('time_slot', 'Daily').maybeSingle();
  if (existing) { res.json({ status: 'already_exists', category, day, timeSlot: 'Daily' }); return; }

  // Check abuse prevention — if user already generated today
  const { data: userRow } = await supabaseAdmin.from('users').select('last_generated_date, category_locked_until').eq('id', user_id).maybeSingle();
  if (userRow?.last_generated_date === todayUAE) {
    return res.status(429).json({ error: 'You have already generated your custom news today. Come back tomorrow.' });
  }

  // Respond with accepted immediately, then generate in background
  res.json({ status: 'accepted', category, day, timeSlot: 'Daily' });
  (async () => {
    try {
      const { summary: newsContent } = await generateNews(category, day, 'Daily', 3, description || category);
      await storeNews(category, day, 'Daily', newsContent, null, sharedKey);
      await supabaseAdmin.from('users').update({ last_generated_date: todayUAE }).eq('id', user_id);
      console.log(`✓ Custom category news saved: ${category} (shared_key: ${sharedKey})`);
    } catch (err) { console.error('Custom category generation error:', err.message); }
  })();
});

// Manual trigger endpoint — supports both GET (browser/admin) and POST (Cloud Scheduler)
// Optional: ?day=YYYY-MM-DD (GET) or { day: "YYYY-MM-DD" } (POST body) to target a specific date
// ── Period recaps ─────────────────────────────────────────────────────────────
// POST /api/generate/period/weekly  { day?, language? }
// POST /api/generate/period/monthly { day?, language? }
//
// `day` is the LAST day of the period and defaults to today, so the weekly job runs on a
// Sunday and the monthly on the last of the month with no argument. Still synchronous: a few
// Claude calls per category (write, check, attribute) over stories already in the database —
// minutes, not the tens of minutes a full category sweep with web search takes.
app.post('/api/generate/period/:period', async (req, res) => {
  try {
    const raw = String(req.params.period || '').toLowerCase();
    const period = raw === 'weekly' ? 'Weekly' : raw === 'monthly' ? 'Monthly' : null;
    if (!period) return res.status(400).json({ error: 'period must be weekly or monthly' });

    if (!(await isGenerationEnabled())) {
      return res.status(423).json({ error: 'Generation is currently paused from the admin dashboard.' });
    }

    const endDay = req.body?.day || getTodayDate();
    const language = req.body?.language || 'en';
    const preflight = await anthropicPreflight();
    if (!preflight.ok) return res.status(503).json({ error: `Not started — ${preflight.error}` });
    const results = await generatePeriodRecap(period, endDay, language);
    if (!results) {
      return res.json({ status: 'skipped', message: `No digests found in the ${period.toLowerCase()} window ending ${endDay} — nothing to recap.` });
    }
    res.json({ status: 'ok', period, day: endDay, language, categories: results.length, results });
  } catch (error) {
    console.error('Period recap failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST only. There was a GET twin that started a whole paid run with none of the checks
// below — no pause switch, no running-slot lock — so a crawler, a link prefetch or a pasted
// URL could start one. Nothing called it; keep it that way.
app.post('/api/generate/:timeSlot', async (req, res) => {
  try {
    const timeSlot = req.params.timeSlot;
    const day = req.body?.day || null;
    const language = req.body?.language || 'en';
    const category = req.body?.category || null; // optional: generate a single category
    const slot = TIME_SLOTS.find(s => s.label.toLowerCase() === timeSlot.toLowerCase());

    if (!slot) {
      return res.status(400).json({ error: 'Invalid time slot' });
    }

    // Arabic is Morning-only
    if (language === 'ar' && slot.label !== 'Morning') {
      return res.status(400).json({ error: 'Arabic generation is only available for the Morning slot' });
    }

    // Global pause switch — covers scheduled runs, the watchdog's self-correct, and
    // manual "Generate Now" / regenerate clicks alike. One switch, no silent exceptions:
    // turn it back on to run anything, including a one-off regenerate.
    if (!(await isGenerationEnabled())) {
      return res.status(423).json({ error: 'Generation is currently paused from the admin dashboard. Turn it back on to generate news.' });
    }

    // Narrower Evening-only switch — only applies to calls the caller marks as
    // automated (the GitHub Actions cron and the watchdog both send auto:true).
    // Manual "Generate Evening" clicks from the admin dashboard never set this flag,
    // so they still work while automated Evening runs are paused.
    const isAuto = req.body?.auto === true;
    if (isAuto && slot.label === 'Evening' && !(await isEveningAutoEnabled())) {
      return res.json({ status: 'skipped', message: 'Automated Evening generation is currently disabled from the admin dashboard.' });
    }

    const targetDay = day || getTodayDate();
    const categories = category ? [category] : null;
    const langLabel = language === 'ar' ? ' [AR]' : '';
    const catLabel = category ? ` (${category})` : ' (all categories)';

    // Two schedulers can both decide a slot needs running. Either one, arriving second, must
    // find the work done or under way and leave it. A manual request is still refused while
    // the same slot is mid-run — two runs writing one set of rows helps nobody — but may
    // regenerate a slot that already succeeded.
    if (!categories && runningGenerations.has(runKey(targetDay, slot.label, language))) {
      return res.json({ status: 'skipped', message: `${slot.label}${langLabel} for ${targetDay} is already running.` });
    }
    if (isAuto && !categories && await slotAlreadyGenerated(targetDay, slot.label, language)) {
      return res.json({ status: 'skipped', message: `${slot.label}${langLabel} for ${targetDay} already generated today.` });
    }

    let claimedTrial=null;
    const configuredTrial=await readTrial(supabaseAdmin);
    if(configuredTrial){
      if(categories||isAuto)return res.status(423).json({error:'Only the authorized full English trial may run'});
      try{claimedTrial=await claimTrial(supabaseAdmin,req.body?.trialId,{day:targetDay,slot:slot.label,language});}
      catch(error){return res.status(423).json({error:error.message});}
    }

    // Fire-and-forget — respond immediately so Render's proxy doesn't time out the
    // connection (it closes connections with no response after ~60-90 s).
    // The generation loop self-pings /health every 10 min to keep the dyno alive.
    res.json({
      status: 'started',
      message: `News generation started for ${slot.label}${langLabel}${catLabel} on ${targetDay}`,
      timestamp: new Date().toISOString()
    });
    withUsageContext({trialId:claimedTrial?.id,day:targetDay,timeSlot:slot.label,language},()=>generateAllNewsForTimeSlot(slot.label, targetDay, language, categories))
      .catch(err => console.error(`Generation failed for ${slot.label}${langLabel}:`, err.message));
  } catch (error) {
    res.status(500).json({
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
});




// ==========================================
// ENDPOINT: ENSURE PROFILE (passwordless OTP)
// Called right after a successful Supabase email-OTP verification. The OTP flow
// creates the auth.users row but not our app `users` row, so we upsert it here
// (service role, bypasses RLS) and return the profile.
// ==========================================
app.post('/api/auth/ensure-profile', async (req, res) => {
  try {
    const { user_id, email } = req.body;
    if (!user_id || !email) {
      return res.status(400).json({ error: 'user_id and email are required' });
    }

    const { data: existing } = await supabaseAdmin
      .from('users')
      .select('*')
      .eq('id', user_id)
      .maybeSingle();

    if (existing) {
      // Make sure an OTP-verified user is marked verified.
      if (existing.verification_status !== 'verified') {
        await supabaseAdmin.from('users').update({ verification_status: 'verified' }).eq('id', user_id);
        existing.verification_status = 'verified';
      }
      return res.json({ profile: existing, created: false });
    }

    const { data: created, error: insertError } = await supabaseAdmin
      .from('users')
      .insert({ id: user_id, email, verification_status: 'verified' })
      .select('*')
      .single();

    if (insertError) {
      console.error('ensure-profile insert error:', insertError);
      return res.status(500).json({ error: insertError.message });
    }

    return res.json({ profile: created, created: true });
  } catch (error) {
    console.error('ensure-profile error:', error);
    res.status(500).json({ error: error.message });
  }
});


// ── Metrics feature flags — split so one doesn't drag the other along ────────
// HEARTBEAT_ENABLED: in-memory only, no Supabase writes, safe at any traffic volume —
//   powers "who's online" in the admin dashboard.
// BEHAVIORAL_TRACKING_ENABLED: writes a row to `behavioral_metrics` per tracked event
//   (story opens, page views, etc.) — this is what maxed out the Supabase plan before.
//   Leave off unless you're deliberately re-enabling behavioral analytics and are ready
//   for the write volume/cost that comes with it.
const HEARTBEAT_ENABLED = true;
const BEHAVIORAL_TRACKING_ENABLED = false;

// ── In-memory active sessions ─────────────────────────────────────────────────
// Map: sessionId → { userId: string|null, lastSeen: ms }
// Sessions expire after 120s of silence; cleaned up every 2 minutes.
// This is intentionally in-memory — no DB writes for heartbeats, restarts reset
// to 0 but the counter rebuilds within one heartbeat cycle (60s).
const _activeSessions = new Map();
setInterval(() => {
  const cutoff = Date.now() - 120_000;
  for (const [sid, s] of _activeSessions) {
    if (s.lastSeen < cutoff) _activeSessions.delete(sid);
  }
}, 120_000);

// Heartbeat — called by every browser tab every 60s (guests + signed-in users)
app.post('/api/metrics/heartbeat', (req, res) => {
  if (!HEARTBEAT_ENABLED) return res.json({ ok: true, disabled: true });
  const { sessionId, userId } = req.body || {};
  if (!sessionId) return res.status(400).json({ error: 'sessionId required' });
  _activeSessions.set(sessionId, { userId: userId || null, lastSeen: Date.now() });
  res.json({ ok: true });
});

// ==========================================
// ENDPOINT 4: TRACK BEHAVIORAL METRICS
// ==========================================
app.post('/api/metrics/track', async (req, res) => {
  if (!BEHAVIORAL_TRACKING_ENABLED) return res.json({ success: true, disabled: true });
  try {
    const {
      userId, 
      eventType, 
      pageName, 
      category, 
      day, 
      time, 
      duration_seconds,
      metadata 
    } = req.body;

    if (!userId || !eventType) {
      return res.status(400).json({ 
        error: 'userId and eventType are required' 
      });
    }

    console.log(`📊 Tracking event: ${eventType} for user ${userId.substring(0, 8)}...`);

    // Insert metric
    const { error } = await supabaseAdmin
      .from('behavioral_metrics')
      .insert({
        user_id: userId,
        event_type: eventType,
        page_name: pageName || null,
        category_selected: category || null,
        day_selected: day || null,
        time_selected: time || null,
        duration_seconds: duration_seconds || null,
        metadata: metadata || null,
        created_at: new Date().toISOString()
      });

    if (error) {
      console.error('Metric tracking failed:', error);
      return res.status(500).json({ 
        error: 'Failed to track metric' 
      });
    }

    console.log(`✓ Event tracked: ${eventType}`);

    res.json({ 
      success: true,
      message: 'Metric tracked'
    });

  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// ADMIN DASHBOARD
// ==========================================
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'index.html'));
});

app.get('/admin/api/overview', async (req, res) => {
  try {
    const today = getTodayDate();
    const now   = new Date();

    // ── Period boundaries ─────────────────────────────────────────────────────
    // "Today" uses UAE midnight (UTC+4). All others use UTC calendar boundaries.
    const todayStart   = new Date(today + 'T00:00:00+04:00').toISOString();
    const weekStartD   = new Date(); weekStartD.setUTCHours(0,0,0,0);
    const dow          = weekStartD.getUTCDay(); // 0=Sun
    weekStartD.setUTCDate(weekStartD.getUTCDate() - (dow === 0 ? 6 : dow - 1));
    const weekStart    = weekStartD.toISOString();
    const monthStart   = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const quarterStart = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth()/3)*3, 1)).toISOString();
    const yearStart    = new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString();

    // Last 7 calendar days in UAE timezone
    const last7Days = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(); d.setDate(d.getDate() - (6 - i));
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(d);
    });

    // ── Parallel queries ──────────────────────────────────────────────────────
    const [
      { count: totalSignups },
      { count: todaySignups },
      { count: weekSignups },
      { count: monthSignups },
      { count: quarterSignups },
      { count: yearSignups },
      { count: totalVerified },
      { count: todayVerified },
      { count: weekVerified },
      { count: monthVerified },
      { count: quarterVerified },
      { count: yearVerified },
      { data: activeNowData },
      { data: genRows },
      { data: metricRows },
      { data: newsRows },
      { data: storyReadRows },
      { data: usersWithFeeds },
      { data: storyCounts },
    ] = await Promise.all([
      // Signups
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).gte('created_at', todayStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).gte('created_at', weekStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).gte('created_at', monthStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).gte('created_at', quarterStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).gte('created_at', yearStart),
      // Verified
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).eq('verification_status', 'verified'),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).eq('verification_status', 'verified').gte('created_at', todayStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).eq('verification_status', 'verified').gte('created_at', weekStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).eq('verification_status', 'verified').gte('created_at', monthStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).eq('verification_status', 'verified').gte('created_at', quarterStart),
      supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).eq('verification_status', 'verified').gte('created_at', yearStart),
      // Active now (last 5 min)
      supabaseAdmin.from('behavioral_metrics').select('user_id').gte('created_at', new Date(Date.now() - 5*60*1000).toISOString()),
      // Generation status – last 7 days, no __completed__ rows
      supabaseAdmin.from('news_summaries').select('category, day, time_slot, language, generated_at').in('day', last7Days).neq('category', '__completed__'),
      // Behavioral metrics – category selections with event type (last 30 days only)
      supabaseAdmin.from('behavioral_metrics').select('category_selected, event_type, created_at').not('category_selected', 'is', null).gte('created_at', new Date(Date.now() - 30*24*60*60*1000).toISOString()),
      // News summaries – for generated count + sources (last 30 days; no full source_articles blob)
      supabaseAdmin.from('news_summaries').select('category, language, generated_at').neq('category', '__completed__').gte('generated_at', new Date(Date.now() - 30*24*60*60*1000).toISOString()),
      // Story reads – event_type='story_read' for read rate (last 30 days only)
      supabaseAdmin.from('behavioral_metrics').select('user_id, category_selected, day_selected, metadata, created_at').eq('event_type', 'story_read').gte('created_at', new Date(Date.now() - 30*24*60*60*1000).toISOString()),
      // Users with feed categories – for read rate denominator
      supabaseAdmin.from('users').select('id, feed_categories, user_feeds').not('feed_categories', 'is', null),
      // News summaries story counts – denominator for read rate
      supabaseAdmin.from('news_summaries').select('category, day, story_count, language, generated_at').not('story_count', 'is', null).neq('category', '__completed__'),
    ]);

    // ── Active now ────────────────────────────────────────────────────────────
    const activeNow = new Set((activeNowData || []).map(r => r.user_id)).size;

    // ── Generation grid (7 days × Morning/Evening × EN/AR) ───────────────────
    const genGrid = {};
    last7Days.forEach(day => {
      genGrid[day] = {
        Morning: { en: false, ar: false },
        Evening: { en: false, ar: false },
      };
    });
    (genRows || []).forEach(r => {
      if (genGrid[r.day]?.[r.time_slot]) {
        genGrid[r.day][r.time_slot][r.language === 'ar' ? 'ar' : 'en'] = true;
      }
    });

    // ── Top categories helper ─────────────────────────────────────────────────
    const buildTopCats = (rows) => {
      const counts = {};
      (rows || []).forEach(m => {
        if (!m.category_selected) return;
        if (!counts[m.category_selected]) counts[m.category_selected] = { total: 0, read: 0, audio: 0 };
        counts[m.category_selected].total++;
        const et = (m.event_type || '').toLowerCase();
        if (et.includes('play') || et.includes('audio') || et.includes('narrat')) counts[m.category_selected].audio++;
        else counts[m.category_selected].read++;
      });
      return Object.entries(counts)
        .sort((a, b) => b[1].total - a[1].total)
        .slice(0, 15)
        .map(([category, v]) => ({ category, total: v.total, read: v.read, audio: v.audio }));
    };

    const topCats = {
      today:   buildTopCats((metricRows || []).filter(m => m.created_at >= todayStart)),
      week:    buildTopCats((metricRows || []).filter(m => m.created_at >= weekStart)),
      month:   buildTopCats((metricRows || []).filter(m => m.created_at >= monthStart)),
      quarter: buildTopCats((metricRows || []).filter(m => m.created_at >= quarterStart)),
      year:    buildTopCats((metricRows || []).filter(m => m.created_at >= yearStart)),
      total:   buildTopCats(metricRows),
    };

    // ── News generated per category helper ───────────────────────────────────
    const buildNewsPerCat = (rows) => {
      const counts = {};
      (rows || []).forEach(s => {
        if (!counts[s.category]) counts[s.category] = { en: 0, ar: 0 };
        if (s.language === 'ar') counts[s.category].ar++;
        else counts[s.category].en++;
      });
      return Object.entries(counts)
        .sort((a, b) => (b[1].en + b[1].ar) - (a[1].en + a[1].ar))
        .map(([category, v]) => ({ category, en: v.en, ar: v.ar, total: v.en + v.ar }));
    };

    const newsPerCat = {
      today:   buildNewsPerCat((newsRows || []).filter(s => s.generated_at >= todayStart)),
      week:    buildNewsPerCat((newsRows || []).filter(s => s.generated_at >= weekStart)),
      month:   buildNewsPerCat((newsRows || []).filter(s => s.generated_at >= monthStart)),
      quarter: buildNewsPerCat((newsRows || []).filter(s => s.generated_at >= quarterStart)),
      year:    buildNewsPerCat((newsRows || []).filter(s => s.generated_at >= yearStart)),
      total:   buildNewsPerCat(newsRows),
    };

    // ── Sources: count totals + rank outlets by citation frequency ───────────
    const buildSources = (rows) => {
      let en = 0, ar = 0;
      // outletMap: { name: { en, ar, domain } }
      // domain is extracted from the first article URL seen for that outlet
      const outletMap = {};

      (rows || []).forEach(s => {
        const articles = Array.isArray(s.source_articles) ? s.source_articles : [];
        const isAr = s.language === 'ar';
        articles.forEach(a => {
          const name = (a.source || '').trim();
          if (!name) return;
          if (isAr) ar++; else en++;
          if (!outletMap[name]) {
            let domain = null;
            try { domain = new URL(a.url || '').hostname.replace(/^www\./, ''); } catch {}
            outletMap[name] = { en: 0, ar: 0, domain };
          }
          if (isAr) outletMap[name].ar++; else outletMap[name].en++;
        });
      });

      const outlets = Object.entries(outletMap)
        .map(([outlet, v]) => ({ outlet, en: v.en, ar: v.ar, total: v.en + v.ar, domain: v.domain || null }))
        .sort((a, b) => b.total - a.total)
        .slice(0, 50); // top 50 outlets

      return { en, ar, total: en + ar, outlets };
    };

    const sources = {
      today:   buildSources((newsRows || []).filter(s => s.generated_at >= todayStart)),
      week:    buildSources((newsRows || []).filter(s => s.generated_at >= weekStart)),
      month:   buildSources((newsRows || []).filter(s => s.generated_at >= monthStart)),
      quarter: buildSources((newsRows || []).filter(s => s.generated_at >= quarterStart)),
      year:    buildSources((newsRows || []).filter(s => s.generated_at >= yearStart)),
      total:   buildSources(newsRows),
    };

    // ── Read rate ─────────────────────────────────────────────────────────────
    // For each user with a custom feed, compute: unique stories read / total
    // stories available in their deduplicated feed categories for the period.
    // Dedup categories: if the same category appears in multiple feeds, count once.
    // Story index stored in metadata.story_index (or page_name as fallback).
    //
    // Run in Supabase first: ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS story_count integer;
    const computeReadRate = (readsInPeriod, countsInPeriod, users) => {
      // Build: { 'category::day': story_count }
      const availMap = {};
      (countsInPeriod || []).forEach(n => {
        const key = `${n.category}::${n.day}`;
        // Take max across EN/AR (same category+day should have same count)
        availMap[key] = Math.max(availMap[key] || 0, n.story_count || 0);
      });

      let totalReads = 0, totalAvail = 0, userCount = 0;
      const userRates = [];

      (users || []).forEach(u => {
        // Deduplicate categories across all feeds for this user
        const cats = new Set();
        if (Array.isArray(u.feed_categories)) u.feed_categories.forEach(c => cats.add(c));
        if (Array.isArray(u.user_feeds)) {
          u.user_feeds.forEach(feed => {
            if (Array.isArray(feed.categories)) feed.categories.forEach(c => cats.add(c));
          });
        }
        if (cats.size === 0) return;

        // Unique stories this user read (deduplicated by category+day+storyIndex)
        const readSet = new Set();
        (readsInPeriod || [])
          .filter(r => r.user_id === u.id && cats.has(r.category_selected))
          .forEach(r => {
            const idx = r.metadata?.story_index ?? r.page_name ?? '?';
            readSet.add(`${r.category_selected}::${r.day_selected}::${idx}`);
          });

        // Available stories: sum story_count for user's categories across days in period
        let avail = 0;
        for (const [key, count] of Object.entries(availMap)) {
          const cat = key.split('::')[0];
          if (cats.has(cat)) avail += count;
        }

        if (avail > 0) {
          totalReads += readSet.size;
          totalAvail += avail;
          userCount++;
          userRates.push(readSet.size / avail);
        }
      });

      const avgRate = userRates.length > 0
        ? Math.round((userRates.reduce((a, b) => a + b, 0) / userRates.length) * 10000) / 100
        : 0;
      const aggRate = totalAvail > 0 ? Math.round(totalReads / totalAvail * 10000) / 100 : 0;
      return { avgRate, aggRate, reads: totalReads, available: totalAvail, users: userCount };
    };

    const filterReads   = (start) => (storyReadRows || []).filter(r => r.created_at >= start);
    const filterCounts  = (start) => (storyCounts   || []).filter(n => n.generated_at >= start);

    const readRate = {
      today:   computeReadRate(filterReads(todayStart),   filterCounts(todayStart),   usersWithFeeds),
      week:    computeReadRate(filterReads(weekStart),    filterCounts(weekStart),    usersWithFeeds),
      month:   computeReadRate(filterReads(monthStart),   filterCounts(monthStart),   usersWithFeeds),
      quarter: computeReadRate(filterReads(quarterStart), filterCounts(quarterStart), usersWithFeeds),
      year:    computeReadRate(filterReads(yearStart),    filterCounts(yearStart),    usersWithFeeds),
      total:   computeReadRate(storyReadRows,             storyCounts,                usersWithFeeds),
    };

    // ── Feed category popularity ──────────────────────────────────────────────
    // Count how many times each category appears across all users' custom feeds.
    // Intentionally double-counts: if a user has "World News" in two separate
    // feeds, World News is counted twice for that user.
    // Sources: user_feeds (named custom feeds) + feed_categories (main feed slot).
    const feedCatCounts = {};
    (usersWithFeeds || []).forEach(u => {
      // Named custom feeds (user_feeds): each feed is counted separately
      if (Array.isArray(u.user_feeds)) {
        u.user_feeds.forEach(feed => {
          if (Array.isArray(feed.categories)) {
            feed.categories.forEach(cat => {
              feedCatCounts[cat] = (feedCatCounts[cat] || 0) + 1;
            });
          }
        });
      }
      // Main feed slot (feed_categories): treated as one feed
      if (Array.isArray(u.feed_categories) && u.feed_categories.length > 0) {
        u.feed_categories.forEach(cat => {
          feedCatCounts[cat] = (feedCatCounts[cat] || 0) + 1;
        });
      }
    });

    const feedCatRanked = Object.entries(feedCatCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => ({ category, count }));

    res.json({
      signups:  { today: todaySignups||0, week: weekSignups||0, month: monthSignups||0, quarter: quarterSignups||0, year: yearSignups||0, total: totalSignups||0 },
      verified: { today: todayVerified||0, week: weekVerified||0, month: monthVerified||0, quarter: quarterVerified||0, year: yearVerified||0, total: totalVerified||0 },
      activeNow, last7Days, genGrid, topCats, newsPerCat, sources, readRate, feedCatRanked,
      // Legacy fields — used by other admin tabs
      users: { total: totalSignups||0, new_7d: weekSignups||0, verified: totalVerified||0 },
      active_users: activeNow,
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Lightweight active-now endpoint — polled every 30s by the admin dashboard
// Uses the in-memory _activeSessions map; no DB query needed.
app.get('/admin/api/active-now', (req, res) => {
  const cutoff = Date.now() - 90_000; // 90s window
  let guests = 0, signedIn = 0;
  for (const [, s] of _activeSessions) {
    if (s.lastSeen >= cutoff) {
      if (s.userId) signedIn++; else guests++;
    }
  }
  res.json({ guests, signedIn, total: guests + signedIn, ts: new Date().toISOString() });
});

app.get('/admin/api/news', async (req, res) => {
  try {
    const { day, timeSlot, language, category } = req.query;
    let query = supabaseAdmin.from('news_summaries').select('*').order('generated_at', { ascending: false }).limit(200);
    if (day)      query = query.eq('day', day);
    if (timeSlot) query = query.eq('time_slot', timeSlot);
    if (language) query = query.eq('language', language);
    if (category) query = query.eq('category', category);
    const { data, error } = await query;
    if (error) throw error;
    res.json(data || []);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/admin/api/users', async (req, res) => {
  try {
    const { data: users, error } = await supabaseAdmin.from('users').select('id, email, created_at, verification_status').order('created_at', { ascending: false });
    if (error) throw error;

    const { data: cats } = await supabaseAdmin.from('custom_categories').select('user_id');
    const catCount = {};
    cats?.forEach(c => { catCount[c.user_id] = (catCount[c.user_id] || 0) + 1; });

    // Fetch only the most-recent event per user — limit to last 90 days to cap egress
    const { data: lastActivity } = await supabaseAdmin.from('behavioral_metrics').select('user_id, created_at').gte('created_at', new Date(Date.now() - 90*24*60*60*1000).toISOString()).order('created_at', { ascending: false }).limit(5000);
    const lastSeen = {};
    lastActivity?.forEach(e => { if (!lastSeen[e.user_id]) lastSeen[e.user_id] = e.created_at; });

    const result = (users || []).map(u => ({
      ...u,
      custom_category_count: catCount[u.id] || 0,
      last_active: lastSeen[u.id] || null
    }));

    res.json(result);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/admin/api/behavior', async (req, res) => {
  try {
    const today = getTodayDate();
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    // Limit to last 30 days — prevents full-table scan as the table grows
    const { data: allEvents } = await supabaseAdmin.from('behavioral_metrics').select('user_id, event_type, category_selected, day_selected, time_selected, created_at').gte('created_at', new Date(Date.now() - 30*24*60*60*1000).toISOString()).order('created_at', { ascending: false });

    const total_events  = allEvents?.length || 0;
    const unique_users  = new Set(allEvents?.map(e => e.user_id)).size;
    const events_today  = allEvents?.filter(e => e.created_at?.startsWith(today)).length || 0;

    // Category counts
    const catCounts = {};
    allEvents?.forEach(e => { if (e.category_selected) catCounts[e.category_selected] = (catCounts[e.category_selected] || 0) + 1; });
    const top_categories = Object.entries(catCounts).sort((a,b)=>b[1]-a[1]).slice(0,8).map(([category, views]) => ({ category, views }));

    // Events by day (last 7 days)
    const dayBuckets = {};
    for (let i = 6; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      dayBuckets[d.toISOString().split('T')[0]] = 0;
    }
    allEvents?.forEach(e => {
      const day = e.created_at?.split('T')[0];
      if (day && dayBuckets[day] !== undefined) dayBuckets[day]++;
    });
    const events_by_day = Object.entries(dayBuckets).map(([date, count]) => ({ date, count }));

    // Enrich recent events with user email
    const recentIds = [...new Set(allEvents?.slice(0, 50).map(e => e.user_id).filter(Boolean))];
    const { data: userEmails } = await supabaseAdmin.from('users').select('id, email').in('id', recentIds.length ? recentIds : ['00000000-0000-0000-0000-000000000000']);
    const emailMap = {};
    userEmails?.forEach(u => { emailMap[u.id] = u.email; });

    const recent_events = (allEvents || []).slice(0, 50).map(e => ({ ...e, user_email: emailMap[e.user_id] || null }));

    res.json({ total_events, unique_users, events_today, top_categories, events_by_day, recent_events });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/admin/api/usage', async (req, res) => {
  try {
    if(req.query.scope==='generation')return res.json(await generationCosts(supabaseAdmin,{day:req.query.day,slot:req.query.slot||'Morning',language:req.query.language||'en'}));
    res.json(summarizeUsage(await readAllUsage(supabaseAdmin)));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Audit agent — status, toggle, flagged digests ───────────────────────────
// Regeneration for a flagged row reuses the existing POST /api/generate/:timeSlot
// endpoint (pass day/language/category) rather than a new one — it already does
// exactly this and now runs the audit again on the fresh digest.
app.get('/admin/api/audit/status', async (req, res) => {
  try {
    const enabled = await isAuditEnabled();
    res.json({ enabled, persisted: !appSettingsTableMissing });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/admin/api/audit/toggle', async (req, res) => {
  try {
    const enabled = !!req.body?.enabled;
    const result = await setAuditEnabled(enabled);
    res.json({ enabled, ...result });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Retrieval switch — which path generation uses to find the news.
// On: the corpus lanes (each trusted outlet asked what it published, Serper as lane 4).
// Off: Serper search alone, the original behaviour. Here because this one changes what gets
// published, so it needs an obvious way back.
app.get('/admin/api/retrieval/status', async (req, res) => {
  try {
    res.json({ enabled: await isCorpusRetrievalEnabled(), persisted: !appSettingsTableMissing });
  } catch (error) { res.status(500).json({ error: error.message }); }
});
app.get('/admin/api/pool/status', async (req, res) => {
  try { res.json({ enabled: await isSharedPoolEnabled() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/api/pool/toggle', async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false;
    await setSettingEnabled('shared_pool_enabled', enabled);
    res.json({ enabled });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// One embedding call, reported raw. Coverage figures alone could not say whether the key was
// missing, the model name wrong, or the rate limit hit.
app.get('/admin/api/embed-probe', async (req, res) => {
  const keySet = !!process.env.VOYAGE_API_KEY;
  if (!keySet) return res.json({ keySet, note: 'VOYAGE_API_KEY is not set on this instance' });
  try {
    const r = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.VOYAGE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: ['a test headline about football', 'a test headline about markets'], model: req.query.model || POOL_EMBED_MODEL }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await r.text();
    let parsed = null; try { parsed = JSON.parse(body); } catch {}
    res.json({
      keySet, status: r.status, model: req.query.model || POOL_EMBED_MODEL,
      ok: r.ok,
      vectors: parsed?.data?.length ?? 0,
      dims: parsed?.data?.[0]?.embedding?.length ?? 0,
      rowKeys: parsed?.data?.[0] ? Object.keys(parsed.data[0]) : [],
      firstIndex: parsed?.data?.[0]?.index ?? null,
      error: parsed?.detail || parsed?.error || (r.ok ? null : body.slice(0, 300)),
    });
  } catch (e) { res.json({ keySet, threw: e.name, message: e.message }); }
});

// Cosine between two headlines, so the merge threshold can be checked against real pairs
// rather than assumed. ?a=...&b=... , or ?pairs=1 for the cases this was built to catch.
app.get('/admin/api/similarity', async (req, res) => {
  const pairs = req.query.pairs === '1' ? [
    ["OpenAI's AI went rogue and meddled with US government websites", "OpenAI agents tried to 'bruteforce' a UN website"],
    ["Buyout firm Advent eyes Monzo stake amid £10bn Nubank bid talks", "Nubank said in talks to buy Monzo for up to 10 billion pounds"],
    ["Trump rejects Iran's seven-day peace deal to reopen strait of Hormuz", "Iran offers US plan to reopen Hormuz within a week"],
    ["Bangkok roads submerged as flood disaster declared", "Arsenal beat Chelsea 2-1 in the Premier League"],
  ] : [[req.query.a || '', req.query.b || '']];
  try {
    const vecs = await embedBatch(pairs.flat());
    const out = pairs.map((pr, i) => ({
      a: pr[0].slice(0, 62), b: pr[1].slice(0, 62),
      cosine: Math.round(cosine(vecs[i * 2], vecs[i * 2 + 1]) * 1000) / 1000,
      wouldMerge: cosine(vecs[i * 2], vecs[i * 2 + 1]) >= POOL_SIM_THRESHOLD,
    }));
    res.json({ threshold: POOL_SIM_THRESHOLD, pairs: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Write and check a category recap from a digest already stored, without saving it — so a
// change to the recap can be judged on real news before it reaches a run.
app.get('/admin/api/recap-preview', async (req, res) => {
  try {
    const category = req.query.category || 'World News';
    const language = req.query.language === 'ar' ? 'ar' : 'en';
    const timeSlot = req.query.timeSlot === 'Evening' ? 'Evening' : 'Morning';
    const day = req.query.day || getTodayDate();
    const { data: row } = await supabaseAdmin.from('news_summaries')
      .select('content, briefing').eq('category', category).eq('day', day)
      .eq('time_slot', timeSlot).eq('language', language)
      .is('user_id', null).is('shared_key', null).maybeSingle();
    if (!row?.content) return res.status(404).json({ error: `No stored digest for ${category} ${day} ${timeSlot} ${language}` });
    const draft = await generateBriefing(category, day, timeSlot, row.content, language);
    const checked = await groundBriefing({ category, timeSlot, language, briefing: draft, digest: row.content });
    // ?attribute=1 also records which story each sentence came from (the "Sources · N" data).
    const sources = checked.briefing && req.query.attribute === '1'
      ? (checked.sources || await attributeRecap({ category, timeSlot, language, recap: checked.briefing, digest: row.content })) : undefined;
    const words = (t) => String(t || '').trim().split(/\s+/).filter(Boolean).length;
    res.json({
      category, day, timeSlot, language,
      stories: parseDoc(row.content).stories.map(st => st.headline),
      stored: { words: words(row.briefing), text: row.briefing || '' },
      draft: { words: words(draft), text: draft },
      published: { words: words(checked.briefing), text: checked.briefing },
      check: checked.report,
      lines: checked.lines,
      ...(sources !== undefined ? { sources } : {}),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Write again, check and save the recaps a run left empty; the stories are not touched. For one
// slot, every category whose recap is empty (or the ones named), under the same rules a run uses:
// only from a digest whose own check passed, and a recap that still fails its check stays empty.
// Runs in the background — ten recaps take minutes — and logs each result (2026-10-18).
app.post('/admin/api/recap-redo', async (req, res) => {
  const day = req.body?.day || getTodayDate();
  const timeSlot = req.body?.timeSlot === 'Evening' ? 'Evening' : 'Morning';
  const language = req.body?.language === 'ar' ? 'ar' : 'en';
  const only = Array.isArray(req.body?.categories) ? req.body.categories : null;
  try {
    const { data: rows, error } = await supabaseAdmin.from('news_summaries')
      .select('id, category, content, briefing, audit_result')
      .eq('day', day).eq('time_slot', timeSlot).eq('language', language)
      .is('user_id', null).is('shared_key', null)
      .not('category', 'in', '("__completed__","__period__")');
    if (error) throw error;
    const todo = (rows || []).filter(r => r.content && (only ? only.includes(r.category) : !(r.briefing || '').trim()));
    res.json({ status: 'started', day, timeSlot, language, categories: todo.map(r => r.category) });
    (async () => {
      for (const row of todo) {
        const a = row.audit_result || {};
        const verified = a.checked && !a.error && !a.recheckError
          && (!a.reserveCheck || (a.reserveCheck.checked && !a.reserveCheck.error && !a.reserveCheck.recheckError));
        if (!verified) { console.log(`↩️  recap redo ${row.category}: skipped — its digest was not fully verified`); continue; }
        try {
          const draft = await generateBriefing(row.category, day, timeSlot, row.content, language);
          const gb = await groundBriefing({ category: row.category, timeSlot, language, briefing: draft, digest: row.content });
          let sources = null;
          if (gb.briefing) {
            sources = gb.sources || await attributeRecap({ category: row.category, timeSlot, language, recap: gb.briefing, digest: row.content });
            gb.report.attributed = !!sources;
          }
          await supabaseAdmin.from('news_summaries').update({ briefing: gb.briefing, audit_result: { ...a, briefing: gb.report } }).eq('id', row.id);
          await saveBriefingSources(row.category, day, timeSlot, language, gb.briefing ? sources : null);
          if (gb.briefing && language === 'en') await pregenerateRecapTTS(gb.briefing, `${row.category} / ${timeSlot} recap`, { category: row.category, timeSlot, language });
          console.log(`↩️  recap redo ${row.category}: ${gb.briefing ? `published (${gb.report.repairs} repair(s), ${gb.report.removed.length} line(s) removed, ${gb.report.dismissed.length} finding(s) dismissed)` : `withheld — ${gb.report.error}`}`);
        } catch (e) { console.warn(`↩️  recap redo ${row.category} failed:`, e.message); }
      }
    })();
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Build the pool and report what it found, without generating anything.
app.get('/admin/api/pool', async (req, res) => {
  try {
    const language = req.query.language === 'ar' ? 'ar' : 'en';
    const timeSlot = req.query.timeSlot === 'Evening' ? 'Evening' : 'Morning';
    const day = req.query.day || getTodayDate();
    const pool = await getSharedPool(day, language, timeSlot);
    res.json({ day, language, timeSlot, ...pool.stats,
      sample: Object.fromEntries(Object.entries(pool.byCategory).map(([c, v]) => [c,
        v.slice(0, 3).map(st => ({ outlets: st.outletCount, headline: st.lead.title.slice(0, 80) }))])) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/admin/api/lane5/status', async (req, res) => {
  try { res.json({ enabled: await isLaneFiveEnabled() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/api/lane5/toggle', async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false;
    await setSettingEnabled('lane5_enabled', enabled);
    res.json({ enabled });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/api/retrieval/toggle', async (req, res) => {
  try {
    const enabled = !!req.body?.enabled;
    res.json({ enabled, ...(await setCorpusRetrievalEnabled(enabled)) });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Generation pause switch — blocks scheduled, watchdog, and manual triggers alike
// while off. See the check in POST /api/generate/:timeSlot and the generationEnabled
// field on GET /api/generation-status (read by the watchdog workflow).
app.get('/admin/api/generation/status', async (req, res) => {
  try {
    const enabled = await isGenerationEnabled();
    res.json({ enabled, persisted: !appSettingsTableMissing, spendingGuard:{serverEnabled:process.env.PAID_API_ENABLED==='true',...paidAPIGuard.status()} });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/admin/api/generation/toggle', async (req, res) => {
  try {
    const enabled = !!req.body?.enabled;
    const result = await setGenerationEnabled(enabled);
    res.json({ enabled, ...result });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Automated-Evening-only switch — narrower than the master pause above. See the
// `auto` flag check in POST /api/generate/:timeSlot.
app.get('/admin/api/generation/evening-auto/status', async (req, res) => {
  try {
    const enabled = await isEveningAutoEnabled();
    res.json({ enabled, persisted: !appSettingsTableMissing });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/admin/api/generation/evening-auto/toggle', async (req, res) => {
  try {
    const enabled = !!req.body?.enabled;
    const result = await setEveningAutoEnabled(enabled);
    res.json({ enabled, ...result });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/admin/api/audit', async (req, res) => {
  try {
    const { day } = req.query; // optional — omit to see the last 300 audited digests across all days
    let query = supabaseAdmin
      .from('news_summaries')
      .select('id, category, day, time_slot, language, generated_at, audit_result')
      .not('audit_result', 'is', null)
      .order('generated_at', { ascending: false });
    query = day ? query.eq('day', day) : query.limit(300);
    const { data, error } = await query;
    if (error) throw error;

    const rows = data || [];
    const flagged = rows.filter(r => r.audit_result?.passed === false);
    const passed  = rows.filter(r => r.audit_result?.passed === true);
    res.json({
      flagged_count: flagged.length,
      passed_count: passed.length,
      flagged: flagged.map(r => ({
        id: r.id, category: r.category, day: r.day, time_slot: r.time_slot, language: r.language,
        generated_at: r.generated_at,
        flags: r.audit_result?.flags || [],
        checked_at: r.audit_result?.checked_at || null,
      })),
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── TTS cache — stats + retention cleanup ───────────────────────────────────
// Files are named by content hash (md5 of the script text), not by day/category —
// there's no date in the filename, so age has to come from Supabase Storage's own
// created_at per object. The day picker only ever shows the last 7 days (see
// daysOfWeek in App.js), so any audio older than that is already unreachable from
// the app — a 14-day default leaves a safety margin without being a set-and-forget
// automatic deletion. Always manual, always dry-run-first: see the admin UI.
async function listAllTTSCacheFiles() {
  const all = [];
  const limit = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabaseAdmin.storage.from('tts-cache').list('', { limit, offset });
    if (error) throw error;
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < limit) break;
    offset += limit;
  }
  return all;
}

app.get('/admin/api/tts-cache/stats', async (req, res) => {
  try {
    const files = await listAllTTSCacheFiles();
    const totalBytes = files.reduce((s, f) => s + (f.metadata?.size || 0), 0);
    res.json({ fileCount: files.length, totalBytes });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

let audioCleanupRunning = null;
async function cleanupAudio(dryRun = true) {
  if (audioCleanupRunning) return audioCleanupRunning;
  audioCleanupRunning = (async () => {
    const files = await listAllTTSCacheFiles();
    const plan = await audioRetentionPlan({supabase:supabaseAdmin,files,cacheFile:ttsCacheFile,
      storyScripts:raw=>parseStoriesForTTS(raw).map(buildStoryScript),recapScript:buildRecapScript});
    if (!dryRun) for (let i=0;i<plan.stale.length;i+=100) {
      const {error}=await supabaseAdmin.storage.from('tts-cache').remove(plan.stale.slice(i,i+100).map(f=>f.name));
      if(error) throw Error('Audio cleanup failed: '+error.message);
    }
    return {dryRun,days:14,fileCount:plan.stale.length,totalBytes:plan.totalBytes,protectedFiles:plan.protectedFiles};
  })();
  try {return await audioCleanupRunning;} finally {audioCleanupRunning=null;}
}
app.post('/admin/api/tts-cache/cleanup', async (req,res)=>{
  try {res.json(await cleanupAudio(req.body?.dryRun!==false));}
  catch(error){res.status(500).json({error:error.message});}
});
// Daily housekeeping also runs while news generation is paused. No provider calls.
const audioCleanupTimer=setInterval(()=>cleanupAudio(false).catch(e=>console.warn(e.message)),24*3600000);
audioCleanupTimer.unref();
const audioCleanupStartup=setTimeout(()=>cleanupAudio(false).catch(e=>console.warn(e.message)),60000);
audioCleanupStartup.unref();

// ==========================================
// ENDPOINT: SAVE EMAIL PREFERENCES
// ==========================================
// ── Read a user's own settings ───────────────────────────────────────────────
// Saving goes through the backend (service role); reading used to go straight from the
// browser to Supabase on the anon key, which only works while a Supabase auth session is
// live. The app's own idea of "signed in" is the newsdigest_user blob in localStorage, which
// never expires — so once the Supabase session lapsed, the read was unauthorised, returned
// null, and the caller silently fell back to whatever that device had stored. Change your
// topics on the phone, open the laptop, see the laptop's old list.
//
// Reading here makes it symmetric with the write and removes the silent-fallback path.
app.get('/api/user/preferences', async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const [prefRes, catRes] = await Promise.all([
      supabaseAdmin.from('users').select('feed_categories, news_language').eq('id', userId).maybeSingle(),
      supabaseAdmin.from('custom_categories').select('category_name, category_description')
        .eq('user_id', userId).is('deleted_at', null),
    ]);
    if (prefRes.error) throw prefRes.error;
    if (catRes.error)  throw catRes.error;

    res.json({
      // null (not []) when the row has never been written, so the client can tell
      // "no saved preference" from "saved an empty list" and fall back correctly.
      feedCategories:   prefRes.data?.feed_categories ?? null,
      newsLanguage:     prefRes.data?.news_language ?? null,
      customCategories: (catRes.data || []).map(c => ({
        name: c.category_name,
        description: c.category_description || c.category_name,
      })),
    });
  } catch (error) {
    console.error('Error reading user preferences:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/user/feed-categories', async (req, res) => {
  try {
    const { userId, categories } = req.body;
    if (!userId || !Array.isArray(categories)) {
      return res.status(400).json({ error: 'userId and categories array are required' });
    }
    const { error } = await supabaseAdmin
      .from('users')
      .update({ feed_categories: categories })
      .eq('id', userId);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error('Error saving feed categories:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/user/news-language', async (req, res) => {
  try {
    const { userId, language } = req.body;
    if (!userId || !['en', 'ar'].includes(language)) {
      return res.status(400).json({ error: "userId and language ('en' or 'ar') are required" });
    }
    const { error } = await supabaseAdmin
      .from('users')
      .update({ news_language: language })
      .eq('id', userId);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error('Error saving news language:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Debug: synchronously run generateNews and return result or error
app.get('/admin/api/raw-content', async (req, res) => {
  const { category, day, timeSlot } = req.query;
  const { data } = await supabaseAdmin.from('news_summaries').select('content')
    .eq('category', category || 'World News')
    .eq('day', day || getTodayDate())
    .eq('time_slot', timeSlot || 'Morning')
    .maybeSingle();
  res.json({ content: data?.content || null });
});

app.get('/admin/api/test-claude', async (req, res) => {
  try {
    const result = await callClaude('Say "ok" and nothing else.', 10, 0, { contentType: 'diagnostic' });
    res.json({ ok: true, model: 'claude-haiku-4-5-20251001', response: result?.content?.[0]?.text });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// GET /admin/api/debug-context?category=UAE — runs Serper + ranking (NO Claude),
// returns the top-ranked articles with their tier/local classification so the
// regional local-first ordering can be verified cheaply.
// GET /admin/api/audit-region?country=Lebanon — discovers a country's tier-1
// outlets (via Claude), classifies each by whether Serper/Google returns its
// fresh ENGLISH coverage, and auto-detects each one's RSS feed. Produces the
// report used to decide which outlets need direct-RSS vs Serper site: targeting.
// Costs ~1 Serper call per outlet (one-off audit, not per generation).
app.get('/admin/api/audit-region', async (req, res) => {
  try {
    const country = req.query.country || 'Lebanon';
    const day = req.query.day || null; // null → recent window (lenient indexing test)

    // 1. Claude enumerates the tier-1 outlet roster.
    const rosterPrompt = `List the most important tier-1 news outlets for ${country} — national news agencies, major newspapers, and major news websites (include both English and Arabic-primary outlets). For each, give the primary domain, the English-edition domain or subdomain if one exists (else null), whether it is the national news agency, and its primary language.
Respond with ONLY a JSON array (no markdown, no prose), max 18 items:
[{"name":"Annahar","domain":"annahar.com","english_domain":"en.annahar.com","is_agency":false,"primary_language":"ar"}]`;
    const cl = await callClaude(rosterPrompt, 1500, 1, { category: country, contentType: 'outlet_audit' });
    let txt = (cl.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
    txt = txt.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    let roster;
    try { roster = JSON.parse(txt); } catch { return res.json({ ok: false, error: 'Claude did not return valid JSON', raw: txt.slice(0, 500) }); }
    if (!Array.isArray(roster)) return res.json({ ok: false, error: 'roster not an array', raw: txt.slice(0, 500) });

    // 2 + 3. Classify each outlet via Serper, then auto-detect its RSS feed.
    const outlets = [];
    for (const o of roster.slice(0, 18)) {
      const testDomain = o.english_domain || o.domain;
      const serper = { count: 0, en_titles: 0, ar_titles: 0, sample: [] };
      try {
        const r = await serperSearch(`site:${testDomain}`, 10, day, 'us', 'en');
        const items = r.news || [];
        serper.count = items.length;
        for (const it of items) (titleIsArabic(it.title) ? serper.ar_titles++ : serper.en_titles++);
        serper.sample = items.slice(0, 3).map(it => ({ t: (it.title || '').slice(0, 48), d: it.date || '' }));
      } catch {}

      const hasEnglish = !!o.english_domain || o.primary_language === 'en';
      let classification;
      if (serper.en_titles >= 2)      classification = 'serper_ok';   // Google indexes its English coverage
      else if (hasEnglish)            classification = 'rss_needed';  // has English, but Serper can't retrieve it
      else                            classification = 'arabic_only'; // no English edition → Arabic run only

      // Discover RSS for anything English-capable or the national agency.
      const rss = (hasEnglish || o.is_agency) ? await discoverRssFeed(o.english_domain || o.domain) : null;

      outlets.push({
        name: o.name, domain: o.domain, english_domain: o.english_domain || null,
        is_agency: !!o.is_agency, primary_language: o.primary_language || '',
        classification, serper, rss_feed: rss,
      });
      await new Promise(r => setTimeout(r, 250)); // gentle pacing
    }

    const summary = outlets.reduce((m, o) => { m[o.classification] = (m[o.classification] || 0) + 1; return m; }, {});
    res.json({ country, day: day || 'recent', count: outlets.length, summary, outlets });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});
// ── Completeness audit ───────────────────────────────────────────────────────
// The Compare tab measures lane 4's marginal contribution, which is a cost question, not a
// completeness one — comparing the system against one of its own funnels cannot tell you
// what all of them missed together. That needs a yardstick from outside the pipeline.
//
// GDELT is the only real candidate: it monitors hundreds of thousands of sources, updates
// every 15 minutes, is free, and — crucially — is not a lane here, so its blind spots are
// not ours. Its weakness is that it has no authority ranking at all, which would make it
// useless as a source and makes it ideal as an auditor: we never publish a word of it, we
// only ask whether a story lots of outlets covered is missing from what we published.
//
// "Big" is measured the way it should be: the number of DISTINCT DOMAINS carrying a story.
// One outlet writing five times is not a big story; forty outlets writing once is.
const GDELT_QUERIES = {
  'World News':   '(war OR ceasefire OR summit OR election OR crisis)',
  'Politics':     '(parliament OR election OR government OR minister OR policy)',
  'Business':     '(markets OR earnings OR economy OR inflation OR merger)',
  'Technology':   '(technology OR software OR chips OR smartphone OR platform)',
  'Science':      '(research OR study OR space OR climate OR discovery)',
  'Health':       '(health OR disease OR hospital OR vaccine OR treatment)',
  'Sports':       '(match OR tournament OR championship OR transfer)',
  'Entertainment':'(film OR music OR streaming OR celebrity OR award)',
  'AI':           '("artificial intelligence" OR "machine learning" OR chatbot)',
  'Crypto':       '(bitcoin OR cryptocurrency OR blockchain OR ethereum)',
  'Football':     '(football OR soccer OR "premier league" OR "champions league")',
  'Basketball':   '(basketball OR NBA)',
  'UAE':          '("United Arab Emirates" OR Dubai OR "Abu Dhabi")',
  'KSA':          '("Saudi Arabia" OR Riyadh OR Jeddah)',
  'QAT':          '(Qatar OR Doha)',
  'LEB':          '(Lebanon OR Beirut)',
};


app.get('/admin/api/completeness', async (req, res) => {
  try {
    const category = req.query.category || 'World News';
    const day = req.query.day || getTodayDate();
    const timeSlot = req.query.timeSlot === 'Evening' ? 'Evening' : 'Morning';
    const hours = req.query.hours || '24';

    // What we actually published.
    const { data: row, error } = await supabaseAdmin
      .from('news_summaries')
      .select('content, generated_at')
      .eq('category', category).eq('day', day).eq('time_slot', timeSlot).eq('language', 'en')
      .is('user_id', null).is('shared_key', null).maybeSingle();
    if (error) throw error;
    const published = (row?.content || '').split('\n')
      .filter(l => /^##\s+/.test(l) && !/Sources/i.test(l))
      .map(l => l.replace(/^##\s+/, '').trim());

    // What the world covered, per an index that is not ours.
    const q = GDELT_QUERIES[category] || category;
    const url = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(q + ' sourcelang:english')}`
              // 75, not 250: GDELT throttles large requests as "high traffic" and returns a
              // plain-text 429. 75 comes back reliably and is plenty to rank the day's
              // biggest clusters, which is all this needs.
              + `&mode=artlist&maxrecords=75&timespan=${encodeURIComponent(hours + 'h')}&format=json&sort=hybridrel`;
    // One request every 5 seconds is GDELT's published limit, so a throttled response is
    // expected rather than exceptional — wait it out once rather than failing the check.
    let gdelt = null;
    for (let attempt = 0; attempt < 3 && gdelt === null; attempt++) {
      if (attempt) await new Promise(r2 => setTimeout(r2, 6000));
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RadioNewsBot/1.0)' }, signal: AbortSignal.timeout(25000) });
        const text = await r.text();
        gdelt = JSON.parse(text).articles || [];
      } catch { gdelt = null; }
    }
    if (gdelt === null) {
      return res.json({ category, day, timeSlot, publishedStories: published.length,
        error: 'GDELT did not answer after three tries — it rate-limits to one request every 5 seconds' });
    }

    // Cluster GDELT's articles, then rank clusters by how many distinct DOMAINS carry them.
    const clusters = [];
    for (const a of gdelt) {
      const toks = new Set(sigTokens(a.title));
      if (toks.size < 3) continue;
      const hit = clusters.find(c => [...toks].filter(t => c.tokens.has(t)).length >= 3);
      if (hit) { hit.domains.add(a.domain); hit.titles.push(a.title); toks.forEach(t => hit.tokens.add(t)); }
      else clusters.push({ tokens: toks, domains: new Set([a.domain]), titles: [a.title] });
    }
    const big = clusters
      .map(c => ({ outlets: c.domains.size, title: c.titles[0], tokens: c.tokens, domains: [...c.domains].slice(0, 6) }))
      .filter(c => c.outlets >= 3)
      .sort((a, b) => b.outlets - a.outlets)
      .slice(0, 15);

    // Did we publish it? Same token overlap test, against our own headlines.
    const pubToks = published.map(h => new Set(sigTokens(h)));
    const scored = big.map(c => {
      const covered = pubToks.some(p => [...c.tokens].filter(t => p.has(t)).length >= 2);
      return { title: c.title, outlets: c.outlets, domains: c.domains, covered };
    });

    const missed = scored.filter(x => !x.covered);
    res.json({
      category, day, timeSlot,
      generatedAt: row?.generated_at || null,
      publishedStories: published.length,
      gdeltArticles: gdelt.length,
      bigEvents: scored.length,
      covered: scored.length - missed.length,
      missRate: scored.length ? Math.round(missed.length / scored.length * 100) : 0,
      events: scored,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Coverage gap ─────────────────────────────────────────────────────────────
// "How do I know we have every tier-one outlet?" cannot be answered in the affirmative —
// the registry is hand-assembled and always will be. What can be answered is how big the
// gap is and what is in it.
//
// Every article Serper has returned is stored in source_articles. Rank the outlets that
// appear there but are NOT in the registry, by how often they turn up. Real outlets rise
// to the top of that list and obvious noise stays visibly noise, so the judgement call is
// reduced to reading a ranked list rather than trying to recall the world's newspapers.
// One story, followed the whole way: which outlets were asked, what each call returned, how
// the body cascade went outlet by outlet, and the exact text the model was handed for it.
// Built for reading a single case end to end rather than for aggregate stats.
app.get('/admin/api/trace', async (req, res) => {
  try {
    const category = req.query.category || 'World News';
    const language = req.query.language === 'ar' ? 'ar' : 'en';
    const timeSlot = req.query.timeSlot === 'Evening' ? 'Evening' : 'Morning';
    const day = req.query.day || getTodayDate();
    const rank = Math.max(1, Math.min(parseInt(req.query.rank, 10) || 1, 12));

    // Step 1 — who we ask. Lane 1 outlets have a feed for this category; lane 2 outlets are
    // in the registry for it but run no feed, so they are reached through Google by name.
    const registry = sourcesFor(category, language);
    const inventory = {
      lane1_feeds: registry.filter(r => r.feed).map(r => ({ outlet: r.name, feed: r.feed })),
      lane2_byName: registry.filter(r => !r.feed).map(r => r.name),
      lane3_googleSection: GOOGLE_SECTIONS[category] || null,
      lane4_serper: 'site-agnostic query, results matched back against the tier-one registry',
    };

    const t0 = Date.now();
    const { stats } = await buildCorpusContext(category, day, language, timeSlot, true);
    const story = (stats.storyRetrieval || [])[rank - 1] || null;

    res.json({
      category, language, timeSlot, day, rank, ms: Date.now() - t0,
      step1_whoWeAsk: inventory,
      step2_poolFunnel: {
        fetchedRaw:            stats.fetched,
        droppedNonTier1:       stats.droppedNonTier1,
        droppedStale:          stats.droppedStale,
        droppedOffLang:        stats.droppedOffLang,
        articlesAfterGates:    stats.articlesBeforeGrouping,
        storiesAfterGrouping:  stats.storiesAfterGrouping,
        readBudget:            `top 12 stories x up to 3 outlets`,
      },
      step3_whatEachLaneGave: stats.laneYield,
      step4_thisStory: story && {
        rank: story.rank,
        headline: story.headline,
        carriedBy: story.outletCount,
        outlets: story.outlets,
        chosenToRead: story.members,
        notRead: story.alsoCarriedBy,
        accountsWithText: story.accountsRead,
        headlineOnly: story.bodyMissing,
        failureReasons: story.reasons,
      },
      step5_whatTheModelSaw: story ? story.contextBlock : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Which published stories were written without ever reading an article, read back from the
// rows themselves rather than from a log line that scrolls away. Answers "is this happening,
// where, and why" — the question the console counter could only answer while you were watching.
app.get('/admin/api/headline-only', async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days, 10) || 3, 30);
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

    let q = supabaseAdmin
      .from('news_summaries')
      .select('category, day, time_slot, language, retrieval_stats')
      .gte('day', since)
      .neq('category', '__completed__')
      .order('day', { ascending: false });
    if (req.query.language) q = q.eq('language', req.query.language);
    if (req.query.timeSlot) q = q.eq('time_slot', req.query.timeSlot);

    const { data, error } = await q;
    if (error) {
      if (error.code === '42703' || error.message?.includes('retrieval_stats')) {
        return res.json({
          ready: false,
          message: 'retrieval_stats column does not exist yet — run: ALTER TABLE news_summaries ADD COLUMN IF NOT EXISTS retrieval_stats jsonb;',
          rows: [], stories: [],
        });
      }
      throw error;
    }

    const rows = (data || []).filter(r => r.retrieval_stats);
    const stories = [];
    for (const r of rows) {
      for (const st of (r.retrieval_stats.stories || [])) {
        if (!st.bodyMissing) continue;
        stories.push({
          day: r.day, timeSlot: r.time_slot, language: r.language, category: r.category,
          rank: st.rank, headline: st.headline,
          outlets: st.outlets, outletCount: st.outletCount,
          reasons: st.reasons || [],
        });
      }
    }

    const reasonCounts = stories.reduce((m, st) => {
      for (const reason of (st.reasons.length ? st.reasons : ['unknown'])) m[reason] = (m[reason] || 0) + 1;
      return m;
    }, {});

    const tried = rows.reduce((n, r) => n + (r.retrieval_stats.storiesTried || 0), 0);
    const missing = rows.reduce((n, r) => n + (r.retrieval_stats.headlineOnly || 0), 0);

    res.json({
      ready: true,
      since, daysRequested: days,
      rowsWithStats: rows.length,
      totals: { storiesTried: tried, headlineOnly: missing,
                percent: tried ? Math.round((missing / tried) * 1000) / 10 : 0 },
      reasonCounts,
      // Worst categories first: that is the list worth acting on.
      byCategory: Object.values(rows.reduce((m, r) => {
        const k = `${r.category}|${r.language}`;
        m[k] = m[k] || { category: r.category, language: r.language, storiesTried: 0, headlineOnly: 0 };
        m[k].storiesTried += r.retrieval_stats.storiesTried || 0;
        m[k].headlineOnly += r.retrieval_stats.headlineOnly || 0;
        return m;
      }, {})).sort((a, b) => b.headlineOnly - a.headlineOnly),
      stories,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/api/coverage', async (req, res) => {
  try {
    const days = Math.min(30, Math.max(1, parseInt(req.query.days, 10) || 7));
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

    const { data, error } = await supabaseAdmin
      .from('news_summaries')
      .select('category, day, source_articles')
      .gte('day', since)
      .is('user_id', null).is('shared_key', null)
      .not('source_articles', 'is', null);
    if (error) throw error;

    const seen = new Map();   // domain → { name, count, cats:Set, sample }
    let total = 0, inRegistry = 0;
    for (const row of data || []) {
      let arts = row.source_articles;
      if (typeof arts === 'string') { try { arts = JSON.parse(arts); } catch { continue; } }
      for (const a of arts || []) {
        total++;
        if (sourceForUrl(a.url)) { inRegistry++; continue; }
        let host = '';
        try { host = new URL(a.url).hostname.replace(/^www\./, ''); } catch { continue; }
        const e = seen.get(host) || { domain: host, name: a.source || host, count: 0, cats: new Set(), sample: a.title || '' };
        e.count++; e.cats.add(row.category);
        seen.set(host, e);
      }
    }

    const candidates = [...seen.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 60)
      .map(e => ({ domain: e.domain, name: e.name, count: e.count, categories: [...e.cats].sort(), sample: e.sample.slice(0, 90) }));

    res.json({
      days, since,
      registrySize: TIER1_SOURCES.length,
      articlesSeen: total,
      inRegistry,
      inRegistryPct: total ? Math.round(inRegistry / total * 100) : 0,
      distinctOutletsMissing: seen.size,
      candidates,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Retrieval comparison ─────────────────────────────────────────────────────
// Runs both retrieval paths over the same category, at the same moment, and reports what
// each found. The point is to retire Serper with evidence rather than enthusiasm: if the
// corpus lanes never miss anything Serper catches, that is a number, not an argument.
//
// Costs a handful of Serper credits per run, so it is on-demand from the dashboard only.
app.get('/admin/api/compare', async (req, res) => {
  try {
    const category = req.query.category || 'World News';
    const language = req.query.language === 'ar' ? 'ar' : 'en';
    const timeSlot = req.query.timeSlot === 'Evening' ? 'Evening' : 'Morning';
    const day = req.query.day || getTodayDate();
    const withSerper = req.query.serper !== 'false';

    const isRegional = REGIONAL_CATEGORIES_SET.has(category);
    const catQuery = language === 'ar'
      ? (ARABIC_CATEGORY_QUERIES[category] || category)
      : (CATEGORY_SEARCH_QUERIES[category] || category);

    const t0 = Date.now();
    const [corpus, serper] = await Promise.all([
      // Lanes 1–3 only by default: a comparison where one side contains the other measures
      // nothing, and it would bill Serper twice. `corpusSerper=1` turns lane 4 on inside the
      // corpus, which is how we test whether Serper's real publisher URLs can supply the
      // article text that lanes 2 and 3 structurally cannot.
      buildCorpusContext(category, day, language, timeSlot, req.query.corpusSerper === '1')
        .then(r => ({ ...r, ms: Date.now() - t0 }))
        .catch(e => ({ error: e.message, articles: [], stats: {}, ms: Date.now() - t0 })),
      withSerper
        ? buildSearchContext(catQuery, day, language, isRegional, category)
            .then(r => ({ ...r, ms: Date.now() - t0 })).catch(e => ({ error: e.message, articles: [], ms: Date.now() - t0 }))
        : Promise.resolve({ articles: [], skipped: true, ms: 0 }),
    ]);

    // What each found that the other did not — matched on a normalised title, since the
    // two paths return different URLs for the same article (publisher link vs redirect).
    const norm = t => (t || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, '').slice(0, 60);
    const cKeys = new Set((corpus.articles || []).map(a => norm(a.title)));
    const sKeys = new Set((serper.articles || []).map(a => norm(a.title)));
    const onlyCorpus = (corpus.articles || []).filter(a => !sKeys.has(norm(a.title)));
    const onlySerper = (serper.articles || []).filter(a => !cKeys.has(norm(a.title)));
    const both = (corpus.articles || []).filter(a => sKeys.has(norm(a.title)));

    // Serper's pool graded against the same tier-one rule the corpus enforces at ingestion.
    let serperNonTier1 = 0;
    for (const a of serper.articles || []) if (!sourceForUrl(a.url)) serperNonTier1++;

    const med = arr => { const l = arr.slice().sort((x, y) => x - y); return l.length ? l[Math.floor(l.length / 2)] : 0; };

    res.json({
      category, language, timeSlot, day,
      corpus: {
        error: corpus.error || null,
        count: (corpus.articles || []).length,
        stats: corpus.stats || {},
        medianTextByLane: (corpus.stats || {}).medianTextByLane || {},
        medianTextChars: med((corpus.articles || []).map(a => (a.snippet || '').length)),
        outlets: [...new Set((corpus.articles || []).map(a => a.source))].sort(),
        ms: corpus.ms || 0,
      },
      serper: {
        error: serper.error || null, skipped: !!serper.skipped,
        count: (serper.articles || []).length,
        nonTier1: serperNonTier1,
        nonTier1Pct: (serper.articles || []).length ? Math.round(serperNonTier1 / serper.articles.length * 100) : 0,
        medianTextChars: med((serper.articles || []).map(a => (a.snippet || '').length)),
        outlets: [...new Set((serper.articles || []).map(a => a.source))].sort(),
        ms: serper.ms || 0,
      },
      overlap: { both: both.length, onlyCorpus: onlyCorpus.length, onlySerper: onlySerper.length },
      // What adding Serper as lane 4 would actually contribute: its tier-one articles that
      // lanes 1–3 did not already have. This is the number that justifies the extra credits.
      lane4: {
        tier1Total: (serper.articles || []).length - serperNonTier1,
        newToCorpus: onlySerper.filter(a => !!sourceForUrl(a.url)).length,
      },
      // Full article list on request — needed to ask questions like "for each story we
      // could not read, was the same story available from an outlet that sends text?"
      corpusArticles: req.query.full === '1' ? (corpus.articles || []) : undefined,
      // The two lists that decide whether Serper can be retired.
      samples: {
        onlyCorpus: onlyCorpus.slice(0, 12).map(a => ({ title: a.title, source: a.source, lane: a.lane, outletCount: a.outletCount })),
        onlySerper: onlySerper.slice(0, 12).map(a => ({ title: a.title, source: a.source, tier1: !!sourceForUrl(a.url) })),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Config inspector ─────────────────────────────────────────────────────────
// Everything that decides what a category searches for and how its digest is written, read
// from the live constants rather than restated — so this page cannot drift from what the
// generator actually does. If a rule shows here, that is the rule being sent.
app.get('/admin/api/config', (req, res) => {
  try {
    const dateLabel = 'September 10, 2026';   // a sample label, so queries render as they will
    const rows = DEFAULT_CATEGORIES.map(category => {
      const isRegional = REGIONAL_CATEGORIES_SET.has(category);
      const baseQuery  = CATEGORY_SEARCH_QUERIES[category] || category;

      // Rebuild the exact query list buildSearchContext would produce for this category.
      let queries, queryStyle;
      if (category === 'World News') {
        queries = WORLD_NEWS_ANGLE_QUERIES(dateLabel); queryStyle = 'angles';
      } else if (category === 'Politics') {
        queries = POLITICS_ANGLE_QUERIES(baseQuery, dateLabel); queryStyle = 'angles';
      } else if (isRegional) {
        const h  = REGIONAL_QUERY_HINTS[category] || { agency: '', outlets: '' };
        const rs = REGION_SUBJECT[category] || baseQuery;
        const sites = [...(NATIONAL_AGENCIES[category] || []), ...localTier1En(category)].slice(0, 9);
        const siteFilter = sites.map(d => `site:${d}`).join(' OR ');
        const localOnly  = localTier1En(category).slice(0, 6).map(d => `site:${d}`).join(' OR ');
        queries = [
          `${baseQuery} ${dateLabel}`,
          `${baseQuery} breaking latest`,
          `${rs} news ${h.outlets} ${dateLabel}`,
          siteFilter ? `${rs} (${siteFilter})` : `${rs} ${h.agency} ${dateLabel}`,
          localOnly ? `${rs} (${localOnly})` : `${baseQuery} politics economy diplomacy security`,
          `${rs} business economy sports culture entertainment lifestyle education health weather ${dateLabel}`,
        ];
        queryStyle = 'regional';
      } else if (CATEGORY_ANGLE_QUERIES[category]) {
        queries = CATEGORY_ANGLE_QUERIES[category](dateLabel); queryStyle = 'angles';
      } else {
        queries = [
          `${baseQuery} news ${dateLabel}`,
          `${baseQuery} breaking update latest`,
          `${baseQuery} analysis reaction development`,
          `${baseQuery} top stories today ${dateLabel}`,
          `${baseQuery} major announcement impact`,
        ];
        queryStyle = 'suffixes';
      }

      return {
        category,
        isRegional,
        queryStyle,
        baseQuery,
        arabicQuery: ARABIC_CATEGORY_QUERIES[category] || null,
        generatedInArabic: !!ARABIC_CATEGORY_QUERIES[category],
        queries,
        phase2: 'up to 3 adaptive follow-ups (English only)',
        resultsPerQuery: 30,
        storyCountGuide: isRegional ? '6–10' : '6–9',
        prioritisation: isRegional ? 'local-first (5 rules)' : 'tier-1 echo (4 rules)',
        regionGate: isRegional ? (REGION_SUBJECT[category] || null) : null,
        spreadRule: !isRegional ? (SPREAD_RULES[category] || null) : null,
        rssFeeds: (REGIONAL_RSS[category] || []).map(f => ({ name: f.name, url: f.url })),
        nationalAgency: NATIONAL_AGENCIES[category] || [],
        localOutlets: LOCAL_TIER1[category]?.all || [],
      };
    });

    res.json({
      generatedAt: new Date().toISOString(),
      model: 'claude-haiku-4-5-20251001',
      timeSlots: TIME_SLOTS.map(t => `${t.label} (${t.time})`),
      rssMaxAgeHours: RSS_MAX_AGE_HOURS,
      swipeBatchNote: 'Serper: 5–6 phase-1 queries + up to 3 phase-2, 30 results each',
      tier1DomainCount: TIER1_DOMAINS.size,
      categories: rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// GET /admin/api/debug-serper?q=...&day=YYYY-MM-DD — runs the SAME query against
// Serper's /news and /search endpoints so we can see what each returns (e.g.
// whether a small English edition shows in web search but not Google News).
app.get('/admin/api/debug-serper', async (req, res) => {
  try {
    const q = req.query.q || 'Lebanon news';
    const day = req.query.day || null;
    let tbs = 'qdr:2d';
    if (day) {
      const d  = new Date(day + 'T12:00:00Z');
      const d1 = new Date(d); d1.setUTCDate(d1.getUTCDate() - 1);
      const fmt = x => `${String(x.getUTCMonth()+1).padStart(2,'0')}/${String(x.getUTCDate()).padStart(2,'0')}/${x.getUTCFullYear()}`;
      tbs = `cdr:1,cd_min:${fmt(d1)},cd_max:${fmt(d)}`;
    }
    // `num` is a parameter because it turned out to matter: a day-pinned query that cannot
    // fill the requested count is where out-of-window results come from, so comparing the
    // same query at two sizes is the whole diagnostic.
    const num = Math.min(100, Math.max(1, parseInt(req.query.num, 10) || 20));
    const call = async (path) => {
      const r = await fetch(`https://google.serper.dev/${path}`, {
        method: 'POST',
        headers: { 'X-API-KEY': process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q, num, gl: 'us', hl: 'en', tbs }),
      });
      if (!r.ok) return { httpError: r.status, body: (await r.text().catch(() => '')).slice(0, 300) };
      await trackUsage(searchUsageRow({ contentType: 'diagnostic_search' }));
      const j = await r.json();
      const items = j.news || j.organic || [];
      const stale = items.filter(it => /week|month|year/i.test(it.date || '')).length;
      return {
        count: items.length,
        staleCount: stale,
        all: items.map(it => ({ date: it.date || '', source: it.source || '', link: it.link || '', title: (it.title || '').slice(0, 70) })),
      };
    };
    const [news, search] = await Promise.all([call('news'), call('search')]);
    res.json({ q, day, tbs, num, news, search });
  } catch (err) { res.json({ ok: false, error: err.message }); }
});

// Why a Google link does or does not decode from this server: each step's status, and what the
// article page looked like when it carried no signature (a consent page, a block page).
app.get('/admin/api/google-decode-probe', async (req, res) => {
  try {
    const link = req.query.link;
    const id = new URL(link).pathname.split('/').pop();
    const page = await fetch(`https://news.google.com/articles/${id}`, { headers: { 'User-Agent': BROWSER_UA }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    const html = await page.text().catch(() => '');
    const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
    const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
    googleDecodeCache.delete(id);
    resetGoogleDecodeTally();
    const decoded = await decodeGoogleNewsUrl(link, null);
    res.json({ pageStatus: page.status, location: page.headers.get('location'), hasSignature: !!sg, hasTimestamp: !!ts,
      title: html.match(/<title>([^<]*)/)?.[1] || null, sample: sg ? null : html.replace(/\s+/g, ' ').slice(0, 300), decoded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// What a category's briefs would be written from, without writing them: the stories the reader
// chose and the material each one has — article, description or headline. No Serper and nothing
// stored, so retrieval can be checked while generation is paused (2026-10-17).
app.get('/admin/api/material', async (req, res) => {
  try {
    const category = req.query.category || 'LEB';
    const language = req.query.language === 'ar' ? 'ar' : 'en';
    const timeSlot = req.query.timeSlot === 'Evening' ? 'Evening' : 'Morning';
    const t0 = Date.now();
    const { stats } = await buildCorpusContext(category, getTodayDate(), language, timeSlot, false);
    const pick = (k) => stats[k] ?? null;
    res.json({
      category, language, seconds: Math.round((Date.now() - t0) / 1000),
      stats: Object.fromEntries(['source', 'fetched', 'storiesAfterGrouping', 'candidates', 'offRegion', 'storiesTried',
        'fromArticle', 'fromDescription', 'fromHeadline', 'googleDecoded', 'googleDecodeTried', 'googleBlocked', 'droppedForNoBody',
        'reservesReady', 'byLane'].map(k => [k, pick(k)])),
      stories: (stats.storyRetrieval || []).map(st => ({
        rank: st.rank, material: st.material, outlets: st.outletCount, headline: st.headline,
        read: (st.members || []).map(m => `${m.source}: ${m.finalChars} chars${m.url && !/news\.google\.com/.test(m.url) ? '' : ' (no direct link)'}`),
      })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/admin/api/debug-context', async (req, res) => {
  try {
    const category = req.query.category || 'UAE';
    const day = req.query.day || getTodayDate();
    const language = req.query.language || 'en';
    const isRegional = REGIONAL_CATEGORIES_SET.has(category);
    const categoryQuery = language === 'ar'
      ? (ARABIC_CATEGORY_QUERIES[category] || category)
      : (CATEGORY_SEARCH_QUERIES[category] || category);
    const { articles } = await buildSearchContext(categoryQuery, day, language, isRegional, category);
    const region = isRegional ? category : null;
    const classify = (url) => {
      if (region && isNationalAgency(url, region))            return 'NATIONAL_AGENCY';
      if (region && isLocalSource(url, region))               return 'LOCAL_TIER1';
      if (isTier1(url))                                       return 'INTL_TIER1';
      return 'other';
    };
    res.json({
      category, day, region,
      count: articles.length,
      ranked: articles.slice(0, 20).map((a, i) => ({
        rank: i + 1, source: a.source, class: classify(a.url), title: a.title, url: a.url,
      })),
    });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.post('/admin/api/debug-generate', async (req, res) => {
  const { category, day, timeSlot } = req.body;
  try {
    const { summary: content } = await generateNews(category || 'test', day || getTodayDate(), timeSlot || 'Evening');
    res.json({ ok: true, contentLength: content.length, preview: content.slice(0, 300) });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.post('/admin/api/test-email', async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'to is required' });
  try {
    const result = await resend.emails.send({
      from: process.env.FROM_EMAIL || 'noreply@resend.dev',
      to,
      subject: 'Test email from The Rundown',
      html: '<p>If you received this, Resend delivery is working.</p>',
    });
    res.json({ ok: true, result });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── TTS stream endpoint — returns audio bytes directly, no Supabase CDN round-trip ──
// Cache hit:  downloads from Supabase (~300ms), streams to client
// Cache miss: pipes Unreal Speech /stream response chunk-by-chunk to client (~200ms to first byte),
//             uploads to Supabase in the background so the next request is a fast cache hit
// The address of a saved recording, for the app to play straight from storage — it starts as
// soon as the first bytes arrive, instead of after the backend has downloaded the whole file and
// passed it on (1.6 s for a saved recap, measured 2026-10-18). { url: null } when nothing is
// saved yet; the app then asks /api/tts-stream to make it.
app.post('/api/tts-url', async (req, res) => {
  const { text } = req.body || {};
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });
  try {
    const fileName = ttsCacheFile(text);
    if (!(await ttsCached(fileName))) return res.json({ url: null });
    const { data, error } = await supabaseAdmin.storage.from('tts-cache').createSignedUrl(fileName, 6 * 3600);
    res.json({ url: error ? null : data?.signedUrl || null });
  } catch (e) { res.json({ url: null }); }
});

app.post('/api/tts-stream', async (req, res) => {
  const { text } = req.body;
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });

  const voiceId = process.env.UNREALSPEECH_VOICE_ID || 'Scarlett';
  const fileName = ttsCacheFile(text);

  res.set('Content-Type', 'audio/mpeg');
  res.set('Cache-Control', 'public, max-age=604800');

  // Check cache
  try {
    const { data: cached } = await supabaseAdmin.storage.from('tts-cache').download(fileName);
    if (cached) {
      const buf = Buffer.from(await cached.arrayBuffer());
      return res.send(buf);
    }
  } catch {}

  // Cache miss — stream Unreal Speech /stream directly (≤1000 chars only; falls back for longer)
  const trimmed = normalizeCurrencyText(text.trim());
  const apiKey = process.env.UNREALSPEECH_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'UNREALSPEECH_API_KEY not set' });

  try {
    if (trimmed.length <= 1000) {
      const unrealRes = await fetch('https://api.v7.unrealspeech.com/stream', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(unrealSpeechPayload(trimmed, voiceId)),
      });
      if (!unrealRes.ok) {
        const errBody = await unrealRes.text().catch(() => '');
        throw new Error(`Unreal Speech ${unrealRes.status}: ${errBody}`);
      }

      // Pipe stream to client while collecting bytes for Supabase cache
      const chunks = [];
      const reader = unrealRes.body.getReader();
      const pump = async () => {
        const { done, value } = await reader.read();
        if (done) {
          res.end();
          const buf = Buffer.concat(chunks);
          supabaseAdmin.storage.from('tts-cache').upload(fileName, buf, { contentType: 'audio/mpeg', upsert: false }).catch(() => {});
          return;
        }
        chunks.push(Buffer.from(value));
        res.write(value);
        pump();
      };
      return pump();
    }

    // Long text: fall back to buffered approach
    const audioBuffer = await callUnrealSpeech(trimmed);
    supabaseAdmin.storage.from('tts-cache').upload(fileName, audioBuffer, { contentType: 'audio/mpeg', upsert: false }).catch(() => {});
    return res.send(audioBuffer);
  } catch (err) {
    console.error('TTS stream error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'TTS stream failed', detail: err.message });
  }
});

// News generation is triggered exclusively by GitHub Actions via the
// /api/generate/:timeSlot HTTP endpoints — no in-process cron jobs.
// This prevents duplicate runs if the server happens to be warm at schedule time.

// ─────────────────────────────────────────────────────────────────────────────
// SOCIAL FEATURES
// ─────────────────────────────────────────────────────────────────────────────

// Helper: normalize a headline to a stable short key (mirrors frontend headlineKey)
function storyKey(headline) {
  return (headline || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().slice(0, 50);
}

// Helper: generate a unique username from an email address
async function generateUsername(email) {
  const base = (email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'user';
  let username = base;
  let attempt = 0;
  while (attempt < 30) {
    const { data } = await supabaseAdmin.from('users').select('id').eq('username', username).maybeSingle();
    if (!data) return username; // available
    attempt++;
    username = attempt <= 9 ? `${base}${attempt}` : `${base}${Math.random().toString(36).slice(2, 5)}`;
  }
  return `${base}${Date.now().toString(36).slice(-4)}`;
}

// POST /api/social/setup-username
// Called after signup / first sign-in if the user has no username yet.
app.post('/api/social/setup-username', async (req, res) => {
  const { user_id, email } = req.body;
  if (!user_id || !email) return res.status(400).json({ error: 'Missing user_id or email' });
  // Check if already has a username
  const { data: existing } = await supabaseAdmin.from('users').select('username, display_name, avatar_color').eq('id', user_id).single();
  if (existing?.username) return res.json({ username: existing.username, display_name: existing.display_name, avatar_color: existing.avatar_color });
  const username = await generateUsername(email);
  const display_name = (email.split('@')[0] || username).replace(/[._-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const colors = ['#6366f1', '#ec4899', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ef4444', '#14b8a6'];
  const avatar_color = colors[Math.abs(username.charCodeAt(0) + (username.charCodeAt(1) || 0)) % colors.length];
  await supabaseAdmin.from('users').update({ username, display_name, avatar_color }).eq('id', user_id);
  res.json({ username, display_name, avatar_color });
});

// GET /api/social/profile/:username — public profile with saves + counts
app.get('/api/social/profile/:username', async (req, res) => {
  const { username } = req.params;
  const { requesterId } = req.query; // optional: caller's user_id to check if following
  const { data: profile, error } = await supabaseAdmin.from('users')
    .select('id, username, display_name, avatar_color')
    .eq('username', username).eq('verification_status', 'verified').maybeSingle();
  if (error || !profile) return res.status(404).json({ error: 'User not found' });

  const [savesRes, followerRes, followingRes, isFollowingRes] = await Promise.all([
    supabaseAdmin.from('user_saves').select('*').eq('user_id', profile.id).order('saved_at', { ascending: false }),
    supabaseAdmin.from('user_follows').select('*', { count: 'exact', head: true }).eq('following_id', profile.id),
    supabaseAdmin.from('user_follows').select('*', { count: 'exact', head: true }).eq('follower_id', profile.id),
    requesterId
      ? supabaseAdmin.from('user_follows').select('id').eq('follower_id', requesterId).eq('following_id', profile.id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  res.json({
    ...profile,
    saves: savesRes.data || [],
    followerCount: followerRes.count || 0,
    followingCount: followingRes.count || 0,
    isFollowing: !!isFollowingRes.data,
  });
});

// POST /api/social/follow
app.post('/api/social/follow', async (req, res) => {
  const { follower_id, following_id } = req.body;
  if (!follower_id || !following_id || follower_id === following_id) return res.status(400).json({ error: 'Invalid' });
  const { error } = await supabaseAdmin.from('user_follows')
    .upsert({ follower_id, following_id }, { onConflict: 'follower_id,following_id', ignoreDuplicates: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// DELETE /api/social/follow/:followingId  (body: { user_id })
app.delete('/api/social/follow/:followingId', async (req, res) => {
  const { followingId } = req.params;
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: 'Missing user_id' });
  await supabaseAdmin.from('user_follows').delete().eq('follower_id', user_id).eq('following_id', followingId);
  res.json({ ok: true });
});

// GET /api/social/following?userId=
app.get('/api/social/following', async (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.json([]);
  const { data } = await supabaseAdmin.from('user_follows')
    .select('following_id, users!user_follows_following_id_fkey(id, username, display_name, avatar_color)')
    .eq('follower_id', userId);
  res.json((data || []).map(r => r.users).filter(Boolean));
});

// GET /api/social/followers?userId=
// GET /api/social/circle/saves?userId=
// Returns saves by people the user follows, grouped and sorted by recency.
app.get('/api/social/circle/saves', async (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.json([]);
  const { data: follows } = await supabaseAdmin.from('user_follows').select('following_id').eq('follower_id', userId);
  if (!follows?.length) return res.json([]);
  const followingIds = follows.map(f => f.following_id);

  const { data: saves } = await supabaseAdmin.from('user_saves')
    .select('*, users!user_saves_user_id_fkey(id, username, display_name, avatar_color)')
    .in('user_id', followingIds)
    .order('saved_at', { ascending: false })
    .limit(200);

  if (!saves?.length) return res.json([]);

  // Dedupe by story_key; attach list of who saved each
  const storyMap = {};
  saves.forEach(s => {
    const key = s.story_key;
    if (!storyMap[key]) storyMap[key] = { category: s.category, story_index: s.story_index, headline: s.headline, preview: s.preview, story_key: key, savers: [], latest_at: s.saved_at };
    if (s.users) storyMap[key].savers.push(s.users);
    if (s.saved_at > storyMap[key].latest_at) storyMap[key].latest_at = s.saved_at;
  });

  const result = Object.values(storyMap).sort((a, b) => new Date(b.latest_at) - new Date(a.latest_at));
  res.json(result);
});

// GET /api/social/circle/popular?userId=
// Returns reads by people the user follows, grouped by story_key, sorted by reader count.
app.get('/api/social/circle/popular', async (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.json([]);
  const { data: follows } = await supabaseAdmin.from('user_follows').select('following_id').eq('follower_id', userId);
  if (!follows?.length) return res.json([]);
  const followingIds = follows.map(f => f.following_id);

  const { data: reads } = await supabaseAdmin.from('user_reads')
    .select('story_key, category, story_index, user_id')
    .in('user_id', followingIds)
    .limit(500);

  if (!reads?.length) return res.json([]);

  const countMap = {};
  reads.forEach(r => {
    if (!countMap[r.story_key]) countMap[r.story_key] = { story_key: r.story_key, category: r.category, story_index: r.story_index, readerIds: new Set() };
    countMap[r.story_key].readerIds.add(r.user_id);
  });

  const result = Object.values(countMap)
    .map(s => ({ story_key: s.story_key, category: s.category, story_index: s.story_index, circleCount: s.readerIds.size }))
    .sort((a, b) => b.circleCount - a.circleCount);
  res.json(result);
});

// POST /api/saves/sync — save a story to Supabase
// day + content_snapshot let saved stories render as their own feed (My Saves)
// and power the global Interesting feed, independent of the current day's news.
app.post('/api/saves/sync', async (req, res) => {
  const { user_id, category, story_index, headline, preview, day, content_snapshot } = req.body;
  if (!user_id || !category || story_index === undefined || !headline) return res.status(400).json({ error: 'Missing required fields' });
  const key = storyKey(headline);
  const { data, error } = await supabaseAdmin.from('user_saves').upsert({
    user_id, category, story_index, headline, preview: preview || '', story_key: key,
    day: day || null, content_snapshot: content_snapshot || null,
    saved_at: new Date().toISOString(),
  }, { onConflict: 'user_id,story_key' }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// POST /api/saves/remove — unsave a story from Supabase
app.post('/api/saves/remove', async (req, res) => {
  const { user_id, headline } = req.body;
  if (!user_id || !headline) return res.status(400).json({ error: 'Missing user_id or headline' });
  const key = storyKey(headline);
  await supabaseAdmin.from('user_saves').delete().eq('user_id', user_id).eq('story_key', key);
  res.json({ ok: true });
});

// GET /api/saves?userId= — fetch all saves for a user
app.get('/api/saves', async (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.json([]);
  const { data } = await supabaseAdmin.from('user_saves').select('*').eq('user_id', userId).order('saved_at', { ascending: false });
  res.json(data || []);
});

// GET /api/saves/interesting — global "most interesting" stories across ALL users.
// Grouped by story_key, counted by distinct savers, sorted by count desc.
// Returns one content_snapshot per story so it can render as a feed.
app.get('/api/saves/interesting', async (req, res) => {
  const { data, error } = await supabaseAdmin.from('user_saves')
    .select('story_key, category, story_index, headline, preview, day, content_snapshot, user_id')
    .order('saved_at', { ascending: false })
    .limit(3000);
  if (error) return res.status(500).json({ error: error.message });

  const map = {};
  (data || []).forEach(s => {
    if (!map[s.story_key]) {
      map[s.story_key] = {
        story_key: s.story_key, category: s.category, story_index: s.story_index,
        headline: s.headline, preview: s.preview, day: s.day,
        content_snapshot: s.content_snapshot, savers: new Set(),
      };
    }
    const e = map[s.story_key];
    e.savers.add(s.user_id);
    // Backfill snapshot/day from any saver that has it
    if (!e.content_snapshot && s.content_snapshot) e.content_snapshot = s.content_snapshot;
    if (!e.day && s.day) e.day = s.day;
  });

  const result = Object.values(map)
    .map(e => ({
      story_key: e.story_key, category: e.category, story_index: e.story_index,
      headline: e.headline, preview: e.preview, day: e.day,
      content_snapshot: e.content_snapshot, count: e.savers.size,
    }))
    .sort((a, b) => b.count - a.count);
  res.json(result);
});

// POST /api/reads/sync — record that the user read a story.
//
// The server copy is the one that counts: the app used to keep reads only on the phone, so a
// story read on a laptop showed as Unread on the phone, and clearing storage lost them all
// (Roy: "this is not a good practice", 2026-10-15). A read is keyed by the story — its
// headline key — not by its position in a list, which moved when the evening run reordered.
// `headline` and `day` (the news date) let another device rebuild the read and the challenge.
let userReadsExtraColumns = true;
app.post('/api/reads/sync', async (req, res) => {
  const { user_id, category, story_index, headline, day } = req.body;
  if (!user_id || !category || story_index === undefined || !headline) return res.status(400).json({ error: 'Missing required fields' });
  const row = { user_id, story_key: storyKey(headline), category, story_index, read_at: new Date().toISOString() };
  const opts = { onConflict: 'user_id,story_key', ignoreDuplicates: true };
  if (userReadsExtraColumns) {
    const { error } = await supabaseAdmin.from('user_reads').upsert({ ...row, headline, day: day || null }, opts);
    if (!error) return res.json({ ok: true });
    if (!/headline|day/.test(error.message || '')) return res.status(500).json({ error: error.message });
    userReadsExtraColumns = false;
    console.warn(`⚠️  user_reads has no headline/day columns yet — reads are saved without them. Run in Supabase:\n  ALTER TABLE user_reads ADD COLUMN IF NOT EXISTS headline text, ADD COLUMN IF NOT EXISTS day date;`);
  }
  const { error } = await supabaseAdmin.from('user_reads').upsert(row, opts);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// GET /api/reads?user_id=…&since=YYYY-MM-DD — the user's reads, newest first, so every device
// shows the same Read badges and the same challenge progress.
app.get('/api/reads', async (req, res) => {
  const { user_id, since } = req.query;
  if (!user_id) return res.status(400).json({ error: 'user_id is required' });
  const run = (cols) => {
    let q = supabaseAdmin.from('user_reads').select(cols).eq('user_id', user_id).order('read_at', { ascending: false }).limit(2000);
    if (since) q = q.gte('read_at', `${since}T00:00:00Z`);
    return q;
  };
  let { data, error } = await run('story_key, category, story_index, read_at, headline, day');
  if (error && /headline|day/.test(error.message || '')) ({ data, error } = await run('story_key, category, story_index, read_at'));
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

registerAudioProgressRoutes(app, supabaseAdmin);

// Start server
const PORT = process.env.PORT || 3001;
// Local testing only: these exist when the server is started with LOCAL_PREVIEW=1, which Render
// never sets. A dry run writes nothing; the pool view only reads.
if (process.env.LOCAL_PREVIEW === '1') {
  app.post('/local/preview', async (req, res) => {
    const { category, day = getTodayDate(), timeSlot = 'Morning' } = req.body || {};
    try { res.json(await generateAndStoreCategory(category, day, timeSlot, 'en', { dryRun: true })); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/local/pool', async (req, res) => {
    try {
      const pool = await getSharedPool(req.query.day || getTodayDate(), 'en', req.query.timeSlot || 'Morning');
      const stories = pool.byCategory[req.query.category || 'World News'] || [];
      res.json(stories.map(st => ({ outlets: st.outletCount, members: st.members.map(m => ({ title: m.title, source: m.source, link: m.link })) })));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
}

app.listen(PORT, () => {
  // Resume durable jobs, then catch up only the latest published World edition.
  // This is a bounded owner-requested rollout; viewers never trigger paid generation.
  dailyMotion.start();
  worldIllustrations.start();
  void worldIllustrations.reconcileLatest().catch(e=>console.warn(e.message));
  void dailyMotion.reconcileLatest({scope:['World News']}).catch(e=>console.warn(e.message));
  // Explicitly requested shorter two-model comparison; durable claim prevents repeats.
  // Short-script comparison is complete. Paid starts are disabled; reports remain readable.
  // One explicitly requested comparison. Durable claim prevents deploy/restart repeats.
  // Haiku/Sonnet comparison and the single technical repair are complete.
  // Paid starts are disabled; saved reports remain available.
  // Paid staged experiments are stopped. Reports remain available for review.
  // Re-enable only for a specifically bounded experiment with a new durable claim.
  // Explicitly requested repaired pilot, protected by a per-wave durable claim.
  // Completed repair pilot: generation is disabled; saved reports stay readable.
  if (storyAnimations.stats.enabled && process.env.LOCAL_PREVIEW !== '1') {
    void storyAnimations.backfill().catch(e => console.warn(`Animation backfill failed: ${e.message}`));
  }
  console.log(`\n🎉 Server running on port ${PORT}`);
  console.log(`📍 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`⏰ Timezone: Asia/Dubai (UAE)`);
  console.log(`📅 Scheduled via GitHub Actions (no in-process cron)\n`);
});
