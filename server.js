import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import cron from 'node-cron'
import Parser from 'rss-parser'
import { Readability } from '@mozilla/readability'
import { JSDOM } from 'jsdom'

/** Parse HTML with JSDOM, tolerating invalid CSS in style tags (some sites cause parse errors). */
function parseHtmlWithJSDOM(html, url) {
  try {
    return new JSDOM(html, { url })
  } catch (e) {
    const msg = (e && e.message) || ''
    if (msg.includes('Could not parse CSS') || msg.includes('parse CSS') || msg.includes('stylesheet')) {
      const stripped = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      return new JSDOM(stripped, { url })
    }
    throw e
  }
}
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { v4 as uuidv4 } from 'uuid'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { readFileSync, writeFileSync, existsSync, renameSync, unlinkSync, readdirSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { processTrends } from './services/trendsScraper.js'

const JWT_SECRET = process.env.JWT_SECRET || 'contentflow-dev-secret-change-in-production'

/** Invalid/corrupt bcrypt hashes throw — treat as non-match instead of 500. */
async function bcryptCompareSafe(plain, hash) {
  if (plain == null || hash == null || typeof hash !== 'string') return false
  try {
    return await bcrypt.compare(String(plain), hash)
  } catch {
    return false
  }
}

/** Role → fine-grained permissions (frontend + future API checks) */
const ROLE_PERMISSIONS = {
  super_admin: {
    studio: ['view', 'scrape', 'rewrite', 'approve', 'publish', 'settings', 'team'],
    cms: ['view', 'create', 'edit', 'delete', 'publish', 'schedule', 'settings'],
  },
  admin: {
    studio: ['view', 'scrape', 'rewrite', 'approve', 'publish', 'settings'],
    cms: ['view', 'create', 'edit', 'delete', 'publish', 'schedule'],
  },
  editor: {
    studio: ['view', 'scrape', 'rewrite', 'approve'],
    cms: ['view', 'create', 'edit'],
  },
  publisher: {
    studio: [],
    cms: ['view', 'create', 'edit', 'publish', 'schedule'],
  },
  writer: {
    studio: [],
    cms: ['view', 'create', 'edit'],
  },
}

function defaultAccessForRole(role) {
  if (role === 'super_admin' || role === 'admin') return ['studio', 'cms']
  if (role === 'editor') return ['studio']
  if (role === 'publisher' || role === 'writer') return ['cms']
  return ['studio']
}

function migrateUserRoles(data) {
  let changed = false
  const users = data.users || []
  for (let i = 0; i < users.length; i++) {
    const u = users[i]
    if (!u.role) {
      u.role = i === 0 ? 'super_admin' : 'editor'
      changed = true
    }
    if (!Array.isArray(u.access) || u.access.length === 0) {
      u.access = defaultAccessForRole(u.role)
      changed = true
    }
  }
  return changed
}

function toPublicUser(u, data) {
  const users = data.users || []
  const legacyFirst = users.length > 0 && users[0].id === u.id
  const role = u.role || 'editor'
  const access = Array.isArray(u.access) && u.access.length ? u.access : defaultAccessForRole(role)
  const isAdmin = legacyFirst || role === 'super_admin' || role === 'admin'
  return { id: u.id, email: u.email, name: u.name, role, access, isAdmin }
}

function userHasAccess(u, zone) {
  if (!u) return false
  const access = Array.isArray(u.access) && u.access.length ? u.access : defaultAccessForRole(u.role || 'editor')
  return access.includes(zone)
}

function apiFullPath(req) {
  return ((req.baseUrl || '') + (req.path || '')).replace(/\/$/, '') || ''
}

function isAnonymousWebsiteApiPath(method, fullPath) {
  const p = fullPath.replace(/\/$/, '')
  if (method === 'GET' && p === '/api/website/articles') return true
  if (method === 'GET' && /^\/api\/website\/articles\/(search|trending|breaking)$/.test(p)) return true
  if (method === 'POST' && /^\/api\/website\/articles\/[^/]+\/view$/.test(p)) return true
  if (method === 'GET') {
    const m = p.match(/^\/api\/website\/articles\/([^/]+)$/)
    if (m && !['search', 'trending', 'breaking'].includes(m[1])) return true
  }
  return false
}

/** Cron runner calls trigger via localhost fetch without a user JWT — authenticate with shared secret. */
function isInternalSourceTriggerRequest(req) {
  if (req.method !== 'POST') return false
  const p = apiFullPath(req).replace(/\/$/, '')
  if (!/^\/api\/sources\/[^/]+\/trigger$/.test(p)) return false
  const expected = process.env.INTERNAL_TRIGGER_KEY || 'contentflow-internal-cron-dev'
  const got = req.headers['x-internal-trigger-key']
  return typeof got === 'string' && got.length > 0 && got === expected
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_FILE = join(__dirname, 'data.json')
const UPLOADS_DIR = join(__dirname, 'uploads')
const API_BASE_URL = () => process.env.API_BASE_URL || `http://localhost:${process.env.PORT || 4500}`

/** Fetch image from URL and save to uploads folder for adtech website. Returns new URL or null. */
async function fetchAndSaveImageForWebsite(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string' || !imageUrl.startsWith('http')) return null
  try {
    const res = await fetchWithRetry(imageUrl, { headers: FETCH_HEADERS }, { maxRetries: 2, timeoutMs: 15000 })
    if (!res.ok) return null
    const contentType = res.headers.get('content-type') || 'image/jpeg'
    const buf = Buffer.from(await res.arrayBuffer())
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg'
    const filename = `article-${Date.now()}-${uuidv4().slice(0, 8)}.${ext}`
    if (!existsSync(UPLOADS_DIR)) mkdirSync(UPLOADS_DIR, { recursive: true })
    const filepath = join(UPLOADS_DIR, filename)
    writeFileSync(filepath, buf)
    return `${API_BASE_URL()}/uploads/${filename}`
  } catch {
    return null
  }
}

function extractArticleUrl(item) {
  const link = item.link ?? item.guid
  if (typeof link === 'string') return link.trim() || null
  if (link && typeof link === 'object') return link._ ?? link['#'] ?? link.href ?? null
  return null
}

/** Normalize URL for dedup: strip utm/fbclid, fragments, trailing slash */
function normalizeArticleUrl(url) {
  if (!url || typeof url !== 'string') return ''
  try {
    const u = new URL(url.trim())
    const params = u.searchParams
    for (const key of [...params.keys()]) {
      const k = key.toLowerCase()
      if (k.startsWith('utm_') || k === 'fbclid' || k === 'gclid' || k === 'ref') params.delete(key)
    }
    u.hash = ''
    let s = u.toString()
    if (s.endsWith('/') && s.length > 8) s = s.slice(0, -1)
    return s
  } catch {
    return url.trim()
  }
}

/** Normalize headline for dedup: lowercase, trim, collapse whitespace */
function normalizeHeadline(title) {
  if (!title || typeof title !== 'string') return ''
  return title.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** Jaccard similarity of word sets (0–1). Used for headline similarity dedup. */
function headlineSimilarity(a, b) {
  if (!a || !b) return 0
  const wordsA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean))
  const wordsB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean))
  if (wordsA.size === 0 && wordsB.size === 0) return 1
  const intersection = [...wordsA].filter(w => wordsB.has(w)).length
  const union = wordsA.size + wordsB.size - intersection
  return union === 0 ? 1 : intersection / union
}

function resolveMediaUrl(href, baseUrl) {
  if (!href || typeof href !== 'string') return null
  const t = href.trim()
  if (t.startsWith('http')) return t
  try {
    return new URL(t, baseUrl).href
  } catch {
    return null
  }
}

/** Fetch article HTML once: Readability text + og/twitter image for inbox thumbnails. */
async function fetchFullArticle(url) {
  const u = typeof url === 'string' ? url.trim() : null
  if (!u || !u.startsWith('http')) {
    throw new Error('Invalid or missing article URL')
  }
  const res = await fetchWithRetry(u, {
    headers: { ...FETCH_HEADERS },
  }, { maxRetries: 1, timeoutMs: 12000 })
  if (!res.ok) throw new Error(`Failed to fetch: ${res.status}`)
  const html = await res.text()
  const dom = parseHtmlWithJSDOM(html, u)
  const doc = dom.window.document
  const ogRaw =
    doc.querySelector('meta[property="og:image"]')?.getAttribute('content') ||
    doc.querySelector('meta[property="twitter:image"]')?.getAttribute('content') ||
    doc.querySelector('meta[name="twitter:image"]')?.getAttribute('content') ||
    doc.querySelector('meta[name="og:image"]')?.getAttribute('content') ||
    ''
  const imageUrl = resolveMediaUrl(ogRaw, u)
  const reader = new Readability(doc)
  const article = reader.parse()
  const content = article ? article.textContent || article.content : null
  return { content, imageUrl: imageUrl || null }
}

const parser = new Parser({
  timeout: 22000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  },
})

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
}

const RSS_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.8',
  'Accept-Language': 'en-US,en-IN;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
}

/** Get Referer header from URL origin (helps bypass some 403 blocks). */
function getRefererForUrl(url) {
  try {
    const u = new URL(url)
    return u.origin + '/'
  } catch {
    return null
  }
}

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
]

const FETCH_TIMEOUT_MS = 15000
const FETCH_RETRIES = 2

/** Get ProxyAgent for residential proxy when configured. Use '__none__' to disable. No proxy by default (free proxies are unreliable). */
function getProxyDispatcher() {
  const url = getConfig().residentialProxyUrl
  if (url === '__none__' || url === 'none' || !url) return null
  if (url.startsWith('http')) {
    try {
      return new ProxyAgent(url)
    } catch {
      return null
    }
  }
  return null
}

/** Fetch with timeout. Aborts after ms. Uses undici for proxy support. */
async function fetchWithTimeout(url, options = {}, ms = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), ms)
  const dispatcher = options.dispatcher ?? (options.useProxy !== false ? getProxyDispatcher() : null)
  const fetchOpts = { ...options, signal: ctrl.signal }
  if (dispatcher) fetchOpts.dispatcher = dispatcher
  delete fetchOpts.useProxy
  try {
    const res = await undiciFetch(url, fetchOpts)
    return res
  } finally {
    clearTimeout(t)
  }
}

/** Fetch with retries for transient failures (5xx, 403, network, timeout). Uses Referer + User-Agent rotation on 403. */
async function fetchWithRetry(url, options = {}, { maxRetries = FETCH_RETRIES, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let lastErr
  const baseOpts = { ...options }
  const baseHeaders = baseOpts.headers || {}
  const referer = getRefererForUrl(url)
  for (let i = 0; i <= maxRetries; i++) {
    try {
      const headers = { ...baseHeaders, Referer: referer || baseHeaders.Referer }
      if (i > 0) headers['User-Agent'] = USER_AGENTS[i % USER_AGENTS.length]
      const res = await fetchWithTimeout(url, { ...baseOpts, headers }, timeoutMs)
      if (res.ok) return res
      if (i === maxRetries) return res
      const retryable = res.status >= 500 || res.status === 403
      if (retryable) {
        lastErr = new Error(res.status === 403 ? `Forbidden: ${res.status}` : `Server error: ${res.status}`)
        const delay = res.status === 403 ? 1500 * (i + 1) : 800 * (i + 1)
        await new Promise(r => setTimeout(r, delay))
      } else {
        return res
      }
    } catch (e) {
      lastErr = e
      if (i < maxRetries) await new Promise(r => setTimeout(r, 800 * (i + 1)))
    }
  }
  throw lastErr
}

/** Scrape HTML listing page for article links. Supports card-based (ANI) or link-based (403 sites) modes. */
async function scrapeHtmlListing(listingUrl, config = {}) {
  const baseUrl = config.baseUrl || new URL(listingUrl).origin
  const headers = {
    ...FETCH_HEADERS,
    Referer: getRefererForUrl(listingUrl),
    Origin: new URL(listingUrl).origin,
  }
  const opts = { maxRetries: 3, timeoutMs: 18000 }
  let res = await fetchWithRetry(listingUrl, { headers }, opts)
  const fallbackUrls = config.fallbackUrls ?? null
  if (!res.ok && fallbackUrls?.length) {
    for (const alt of fallbackUrls) {
      res = await fetchWithRetry(alt, { headers: { ...headers, Referer: getRefererForUrl(alt), Origin: new URL(alt).origin } }, opts)
      if (res.ok) {
        listingUrl = alt
        break
      }
    }
  }
  if (!res.ok) throw new Error(`Listing fetch failed: ${res.status}`)
  const html = await res.text()
  const dom = parseHtmlWithJSDOM(html, listingUrl)
  const doc = dom.window.document
  const seen = new Set()
  const items = []

  if (config.linkSelector) {
    const links = doc.querySelectorAll(config.linkSelector)
    for (const a of links) {
      const href = a.getAttribute?.('href') || a.href
      if (!href) continue
      const url = href.startsWith('http') ? href : new URL(href, baseUrl).href
      if (!url.startsWith('http') || seen.has(url)) continue
      const title = (a.textContent || '').trim()
      if (!title || title.length < 10) continue
      seen.add(url)
      items.push({ title, url })
    }
    return items
  }

  const cardSel = config.cardSelector || '.card'
  const titleSel = (config.titleSelector || 'h1.title').replace(/^\.card\s+/, '')
  const urlSel = (config.urlSelector || "a[href^='/news']").replace(/^\.card\s+/, '')
  const cards = doc.querySelectorAll(cardSel)

  for (const card of cards) {
    const titleEl = card.querySelector(titleSel)
    const linkEl = card.querySelector(urlSel)
    const href = linkEl?.getAttribute?.('href') || linkEl?.href
    if (!href) continue
    const url = href.startsWith('http') ? href : new URL(href, baseUrl).href
    if (!url.startsWith('http') || seen.has(url)) continue
    seen.add(url)
    const title = titleEl?.textContent?.trim() || linkEl?.textContent?.trim() || 'Untitled'
    items.push({ title, url })
  }
  return items
}

function loadData() {
  const empty = () => ({
    sources: [], articles: [], settings: {}, users: [], scrapeLogs: [], invites: [], userSourcePrefs: {},
    websiteArticles: [], websiteDrafts: [],
    websiteSettings: {
      siteName: 'CSR Journal', siteUrl: 'https://adtech365.com', description: "India's leading bilingual news portal",
      logo: '', favicon: '', categories: ['politics', 'business', 'sports', 'technology', 'entertainment', 'world'],
      defaultLanguage: 'english',
    },
  })
  const parse = (raw) => {
    const data = JSON.parse(raw)
    return {
      sources: Array.isArray(data.sources) ? data.sources : [],
      articles: Array.isArray(data.articles) ? data.articles : [],
      settings: data.settings && typeof data.settings === 'object' ? data.settings : {},
      users: Array.isArray(data.users) ? data.users : [],
      scrapeLogs: Array.isArray(data.scrapeLogs) ? data.scrapeLogs : [],
      invites: Array.isArray(data.invites) ? data.invites : [],
      userSourcePrefs: data.userSourcePrefs && typeof data.userSourcePrefs === 'object' ? data.userSourcePrefs : {},
      websiteArticles: Array.isArray(data.websiteArticles) ? data.websiteArticles : [],
      websiteDrafts: Array.isArray(data.websiteDrafts) ? data.websiteDrafts : [],
      websiteSettings: data.websiteSettings && typeof data.websiteSettings === 'object'
        ? { ...empty().websiteSettings, ...data.websiteSettings }
        : empty().websiteSettings,
      trends: data.trends && typeof data.trends === 'object' ? data.trends : { lastFetched: null, english: [], hindi: [], realtime: [], all: [] },
    }
  }
  if (!existsSync(DATA_FILE)) return empty()
  try {
    return parse(readFileSync(DATA_FILE, 'utf-8'))
  } catch {
    try {
      const dir = dirname(DATA_FILE)
      const files = readdirSync(dir).filter(f => f.startsWith('data.json.tmp.'))
      for (const f of files.sort().reverse().slice(0, 3)) {
        try {
          return parse(readFileSync(join(dir, f), 'utf-8'))
        } catch {}
      }
    } catch {}
    console.error('[loadData] Corrupt data.json, using empty state')
    return empty()
  }
}

/** One-time migrations for known broken feed URLs */
function runMigrations(data) {
  let changed = false
  const sources = data.sources || []
  for (const s of sources) {
    if (s.url && s.url.includes('bgr.in')) {
      s.url = s.url.replace(/bgr\.in/g, 'bgr.com')
      changed = true
    }
  }
  for (const a of data.articles || []) {
    if (a && !a.approvalStatus) {
      ensureArticleApprovalFields(a)
      changed = true
    }
  }
  if (!Array.isArray(data.websiteArticles)) {
    data.websiteArticles = []
    changed = true
  }
  if (!Array.isArray(data.websiteDrafts)) {
    data.websiteDrafts = []
    changed = true
  }
  if (!data.websiteSettings || typeof data.websiteSettings !== 'object') {
    data.websiteSettings = {
      siteName: 'CSR Journal', siteUrl: 'https://adtech365.com', description: "India's leading bilingual news portal",
      logo: '', favicon: '', categories: ['politics', 'business', 'sports', 'technology', 'entertainment', 'world'],
      defaultLanguage: 'english',
    }
    changed = true
  }
  if (!data.trends || typeof data.trends !== 'object') {
    data.trends = { lastFetched: null, english: [], hindi: [], realtime: [], all: [] }
    changed = true
  }
  if (!data.settings?.trends) {
    if (!data.settings) data.settings = {}
    data.settings.trends = {
      enabled: true, fetchInterval: 15, autoAddToInbox: false, autoRewrite: false, autoPublish: false,
      minTrafficScore: 10000, categories: ['all'], languages: ['english', 'hindi'], geo: 'IN',
    }
    changed = true
  }
  if (migrateUserRoles(data)) changed = true
  return changed
}

function saveData(data) {
  const toSave = {
    sources: data.sources || [],
    articles: data.articles || [],
    settings: data.settings || {},
    users: data.users || [],
    scrapeLogs: data.scrapeLogs || [],
    invites: data.invites || [],
    userSourcePrefs: data.userSourcePrefs || {},
    websiteArticles: data.websiteArticles || [],
    websiteDrafts: data.websiteDrafts || [],
    websiteSettings: data.websiteSettings || {},
    trends: data.trends || { lastFetched: null, english: [], hindi: [], realtime: [], all: [] },
  }
  const tmp = DATA_FILE + '.tmp.' + Date.now()
  try {
    writeFileSync(tmp, JSON.stringify(toSave, null, 2), 'utf-8')
    renameSync(tmp, DATA_FILE)
  } catch (e) {
    try { existsSync(tmp) && unlinkSync(tmp) } catch {}
    throw e
  }
}

const DEFAULT_WP_FIELD_MAP = [
  { passId: 'full', label: 'Full', wpField: 'post_content' },
  { passId: 'shortnews', label: 'Short', wpField: 'post_excerpt + metal_post_app_description' },
  { passId: 'char120', label: 'Mobile desc', wpField: 'metal_post_short_description_mobile + metal_yoast_wpseo_metadesc' },
  { passId: 'char65', label: 'Mobile title', wpField: 'metal_post_title_mobile' },
  { passId: 'keywords', label: 'Focus kw', wpField: 'metal_yoast_wpseo_focuskw + tags_Input' },
]

/** Multiple keys in env: use OLLAMA_API_KEYS or OLLAMA_API_KEY with ||| between keys (keys must not contain |||). */
function parseEnvOllamaKeys() {
  const multi = process.env.OLLAMA_API_KEYS
  if (multi != null && String(multi).trim()) {
    return String(multi)
      .split('|||')
      .map(k => k.trim())
      .filter(Boolean)
  }
  const single = process.env.OLLAMA_API_KEY
  if (single != null && String(single).trim()) {
    const str = String(single).trim()
    if (str.includes('|||')) return str.split('|||').map(k => k.trim()).filter(Boolean)
    return [str]
  }
  return null
}

function ollamaKeysFromEnv() {
  const p = parseEnvOllamaKeys()
  return !!(p && p.length)
}

function resolveOllamaApiKeysFromSettings(s) {
  if (Array.isArray(s.ollamaApiKeys) && s.ollamaApiKeys.length) {
    return s.ollamaApiKeys.map(k => String(k).trim()).filter(Boolean)
  }
  if (s.ollamaApiKey && String(s.ollamaApiKey).trim()) {
    return [String(s.ollamaApiKey).trim()]
  }
  return []
}

/** Env keys override saved settings when present. */
function resolveOllamaApiKeys(s) {
  const envKeys = parseEnvOllamaKeys()
  if (envKeys && envKeys.length) return envKeys
  return resolveOllamaApiKeysFromSettings(s)
}

let _ollamaKeyRoundRobin = 0

function nextOllamaApiKey(cfg) {
  const keys = Array.isArray(cfg.ollamaApiKeys) ? cfg.ollamaApiKeys : []
  if (!keys.length) return ''
  const i = _ollamaKeyRoundRobin % keys.length
  _ollamaKeyRoundRobin++
  return keys[i]
}

function getConfig() {
  const data = loadData()
  const s = data.settings || {}
  const sites = Array.isArray(s.wordpressSites) && s.wordpressSites.length > 0
    ? s.wordpressSites
    : (s.wordpressUrl || s.wordpressUser)
      ? [{ id: 'default', label: 'Default', url: s.wordpressUrl || '', user: s.wordpressUser || '', password: s.wordpressPassword || '' }]
      : []
  const first = sites[0]
  const ollamaFromEnv = process.env.OLLAMA_BASE_URL
  const ollamaBaseUrl =
    ollamaFromEnv !== undefined && ollamaFromEnv !== null
      ? String(ollamaFromEnv).trim() || 'http://127.0.0.1:11434'
      : (s.ollamaBaseUrl && String(s.ollamaBaseUrl).trim() ? String(s.ollamaBaseUrl).trim() : 'http://127.0.0.1:11434')
  const ollamaApiKeysResolved = resolveOllamaApiKeys(s)
  return {
    openaiApiKey: process.env.OPENAI_API_KEY || s.openaiApiKey || '',
    aiModel: s.aiModel || 'gpt-4o-mini',
    /** `ollama_first` (default): Ollama then OpenAI fallback. `openai_only`: ChatGPT only. */
    rewriteProvider: s.rewriteProvider === 'openai_only' ? 'openai_only' : 'ollama_first',
    ollamaBaseUrl,
    ollamaModel: process.env.OLLAMA_MODEL || s.ollamaModel || 'llama3.2',
    /** Ollama Cloud keys; env overrides saved settings. Rotated round-robin per request. */
    ollamaApiKeys: ollamaApiKeysResolved,
    ollamaKeysFromEnv: ollamaKeysFromEnv(),
    wordpressSites: sites,
    wordpressUrl: first?.url || process.env.WORDPRESS_URL || s.wordpressUrl || '',
    wordpressUser: first?.user || process.env.WORDPRESS_USER || s.wordpressUser || '',
    wordpressPassword: first?.password || process.env.WORDPRESS_PASSWORD || s.wordpressPassword || '',
    autoPublishOnRewriteDone: !!s.autoPublishOnRewriteDone,
    autoPublishStatus: s.autoPublishStatus || 'publish',
    globalPrompt: s.globalPrompt ? String(s.globalPrompt).trim() || null : null,
    dedupeHeadlinesAcrossSources: !!s.dedupeHeadlinesAcrossSources,
    headlineSimilarityThreshold: Math.min(1, Math.max(0.5, parseFloat(s.headlineSimilarityThreshold) || 0.85)),
    wpFieldMap: Array.isArray(s.wpFieldMap) && s.wpFieldMap.length > 0 ? s.wpFieldMap : DEFAULT_WP_FIELD_MAP,
    wpCustomFields: Array.isArray(s.wpCustomFields) ? s.wpCustomFields : [],
    teamName: s.teamName ? String(s.teamName).trim() : '',
    teamDescription: s.teamDescription ? String(s.teamDescription).trim() : '',
    environment: ['development', 'staging', 'production'].includes(s.environment) ? s.environment : 'development',
    timezone: s.timezone ? String(s.timezone).trim() || 'UTC' : 'UTC',
    logRetentionHours: Math.min(720, Math.max(24, parseInt(s.logRetentionHours, 10) || 72)),
    residentialProxyUrl: process.env.RESIDENTIAL_PROXY_URL || (s.residentialProxyUrl === '__none__' ? '__none__' : (s.residentialProxyUrl ? String(s.residentialProxyUrl).trim() || null : null)),
    googleAnalyticsMeasurementId:
      (process.env.GOOGLE_ANALYTICS_MEASUREMENT_ID && String(process.env.GOOGLE_ANALYTICS_MEASUREMENT_ID).trim()) ||
      (s.googleAnalyticsMeasurementId ? String(s.googleAnalyticsMeasurementId).trim() : '') ||
      '',
    googleSearchConsoleVerification: s.googleSearchConsoleVerification ? String(s.googleSearchConsoleVerification).trim() : '',
    googleAdsensePublisherId:
      (process.env.GOOGLE_ADSENSE_PUBLISHER_ID && String(process.env.GOOGLE_ADSENSE_PUBLISHER_ID).trim()) ||
      (s.googleAdsensePublisherId ? String(s.googleAdsensePublisherId).trim() : '') ||
      '',
    taboolaPublisherId: s.taboolaPublisherId ? String(s.taboolaPublisherId).trim() : '',
  }
}

function getWpSiteConfig(siteId) {
  const cfg = getConfig()
  if (siteId) {
    const site = (cfg.wordpressSites || []).find(s => s.id === siteId)
    if (site) return { wordpressUrl: site.url, wordpressUser: site.user, wordpressPassword: site.password }
  }
  return { wordpressUrl: cfg.wordpressUrl, wordpressUser: cfg.wordpressUser, wordpressPassword: cfg.wordpressPassword }
}

/** Auto-approve config from settings */
function getAutoApproveConfig() {
  const data = loadData()
  const s = data.settings?.autoApprove || {}
  const trustedDefaults = ['TOI', 'NDTV', 'Hindu', 'ANI', 'PTI', 'HT', 'ET', 'BBC', 'Reuters', 'Moneycontrol']
  const blockedDefaults = ['death', 'murder', 'riot', 'violence', 'rape', 'bomb', 'terror', 'blast', 'attack']
  return {
    enabled: !!s.enabled,
    threshold: Math.min(100, Math.max(0, parseInt(s.threshold, 10) || 80)),
    trustedSources: Array.isArray(s.trustedSources) && s.trustedSources.length > 0 ? s.trustedSources : trustedDefaults,
    blockedKeywords: Array.isArray(s.blockedKeywords) && s.blockedKeywords.length > 0 ? s.blockedKeywords : blockedDefaults,
    publishDelay: parseInt(s.publishDelay, 10) || 0,
    notifyOnReject: !!s.notifyOnReject,
  }
}

/** Calculate auto-approve score for an article. Uses rewrite.passes structure. */
function calculateAutoApproveScore(article, data) {
  let score = 0
  const reasons = []
  const cfg = getAutoApproveConfig()
  const threshold = data?.settings?.autoApprove?.threshold ?? cfg.threshold

  const rewrite = article.rewrite || {}
  const passes = rewrite.passes || []
  const fullPass = passes.find(p => p.id === 'full')
  const fullContent = fullPass?.output || ''
  const char65Pass = passes.find(p => p.id === 'char65')
  const keywordsPass = passes.find(p => p.id === 'keywords')
  const keywordsStr = keywordsPass?.output || ''
  const keywordCount = keywordsStr ? keywordsStr.split(/[,\s]+/).filter(Boolean).length : 0

  const wordCount = fullContent ? fullContent.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length : 0
  if (wordCount >= 300) {
    score += 25
    reasons.push('Good length')
  } else if (wordCount >= 150) {
    score += 15
    reasons.push('Acceptable length')
  } else {
    reasons.push('Too short — needs rewrite')
  }

  if (char65Pass?.output && char65Pass.output.length > 10) {
    score += 20
    reasons.push('Has SEO title')
  }
  if (keywordCount >= 3) {
    score += 15
    reasons.push('Has keywords')
  }

  const sources = data?.sources || []
  const source = article.sourceId ? sources.find(s => s && s.id === article.sourceId) : null
  const sourceName = (source?.name || article.source?.name || '').toUpperCase()
  const trustedSources = cfg.trustedSources.map(t => t.toUpperCase())
  if (trustedSources.some(t => sourceName.includes(t))) {
    score += 20
    reasons.push('Trusted source')
  }

  const blockedKeywords = cfg.blockedKeywords.map(w => w.toLowerCase())
  const fullLower = fullContent.toLowerCase()
  const hasSensitive = blockedKeywords.some(w => fullLower.includes(w))
  if (!hasSensitive) {
    score += 20
    reasons.push('No sensitive content')
  } else {
    reasons.push('Contains sensitive content — human review needed')
  }

  const autoApprove = score >= threshold && cfg.enabled
  return { score, reasons, autoApprove }
}

/** Ensure article has approval fields (migration) */
function ensureArticleApprovalFields(article) {
  if (!article.approvalStatus) article.approvalStatus = 'pending'
  if (article.approvalScore === undefined) article.approvalScore = 0
  if (!Array.isArray(article.approvalReasons)) article.approvalReasons = []
  if (!article.approvedBy) article.approvedBy = null
  if (!article.approvedAt) article.approvedAt = null
  if (!article.rejectedReason) article.rejectedReason = null
}

/** Returns headers for WordPress REST API calls. Use for all wp-json requests. */
function wpAuthHeaders(username, password) {
  const u = String(username || '').trim()
  const p = String(password || '').trim().replace(/\s+/g, '')
  return {
    Authorization: 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64'),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
}

const app = express()
app.use(cors({ origin: true }))
app.use(express.json())
if (!existsSync(UPLOADS_DIR)) mkdirSync(UPLOADS_DIR, { recursive: true })
app.use('/uploads', express.static(UPLOADS_DIR))

// Strip trailing slashes from /api paths (Next.js trailingSlash:true redirects /api/x -> /api/x/)
app.use((req, res, next) => {
  if (req.path.startsWith('/api') && req.path.length > 4 && req.path.endsWith('/')) {
    req.url = req.path.slice(0, -1) + (req.url.slice(req.path.length) || '')
  }
  next()
})

// Health check - so /api and /api/health return valid JSON
app.get('/api', (req, res) => {
  res.json({ ok: true, message: 'ContentFlow API', version: '0.1.0' })
})
app.get('/api/health', (req, res) => {
  res.json({ ok: true, status: 'running' })
})

/** Turn ECONNREFUSED on localhost into actionable copy for the status UI. */
function enhanceOllamaStatusErrorMessage(raw, cfg) {
  try {
    const base = raw || 'Unreachable'
    if (!cfg || typeof cfg !== 'object') return base.length > 300 ? base.slice(0, 297) + '…' : base
    const url = (normalizeOllamaBaseUrl(cfg.ollamaBaseUrl || '') || '').toLowerCase()
    const looksLocal = url.includes('127.0.0.1') || url.includes('localhost')
    if (looksLocal && /ECONNREFUSED/i.test(base)) {
      const hint =
        ' — Start Ollama on this machine (ollama serve) or set Base URL to https://ollama.com and add an API key in Settings → AI.'
      const out = base + hint
      return out.length > 360 ? out.slice(0, 357) + '…' : out
    }
    return base.length > 300 ? base.slice(0, 297) + '…' : base
  } catch {
    return typeof raw === 'string' ? raw : 'Ollama status error'
  }
}

/** Detailed status for frontend — what's working, what's down. Public, no auth. */
app.get('/api/status', async (req, res) => {
  try {
    const services = {
      api: { ok: true, message: 'Running' },
      data: { ok: false, message: 'Unknown' },
      ollama: { ok: false, configured: false, message: 'Not checked' },
      openai: { ok: false, configured: false, message: 'Not configured' },
      wordpress: { ok: false, configured: false, message: 'Not configured' },
    }
    try {
      const data = loadData()
      services.data = { ok: true, message: 'Connected' }
    } catch (e) {
      services.data = { ok: false, message: (e && e.message) || 'Failed to read data' }
    }
    try {
      const cfg = getConfig()
      const hasOpenAi = !!(cfg.openaiApiKey && cfg.openaiApiKey.trim())
      services.openai = {
        ok: hasOpenAi,
        configured: hasOpenAi,
        message: hasOpenAi ? 'API key set (ChatGPT fallback)' : 'Optional — used when Ollama fails',
      }
      const ollamaUrl = normalizeOllamaBaseUrl(cfg.ollamaBaseUrl || 'http://127.0.0.1:11434')
      const ollamaWanted = cfg.rewriteProvider !== 'openai_only'
      services.ollama = {
        ok: false,
        configured: ollamaWanted && !!ollamaUrl,
        message: ollamaWanted ? `Default: ${cfg.ollamaModel || 'llama3.2'} @ ${ollamaUrl || '—'}` : 'Skipped (OpenAI-only mode)',
      }
      if (ollamaWanted && ollamaUrl) {
        try {
          const ctrl = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined
          const r = await fetch(`${ollamaUrl}/api/tags`, {
            ...(ctrl ? { signal: ctrl } : {}),
            headers: ollamaRequestHeaders(cfg),
          })
          services.ollama.ok = r.ok
          services.ollama.message = r.ok ? `Reachable — ${cfg.ollamaModel || 'llama3.2'}` : `HTTP ${r.status}`
        } catch (e) {
          services.ollama.ok = false
          try {
            const raw = formatNodeFetchError(e) || 'Unreachable (start: ollama serve)'
            services.ollama.message = enhanceOllamaStatusErrorMessage(raw, cfg)
          } catch {
            services.ollama.message = (e && e.message) || 'Ollama check failed'
          }
        }
      }
      const wpSites = cfg.wordpressSites || []
      const hasWp = wpSites.some(s => s?.url && s?.user && s?.password)
      services.wordpress = {
        ok: hasWp,
        configured: hasWp,
        message: hasWp ? 'Configured' : 'Add site in Settings',
      }
    } catch (e) {
      services.openai.message = (e && e.message) || 'Error'
      services.wordpress.message = (e && e.message) || 'Error'
    }
    res.json({ ok: true, services })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Status check failed' })
  }
})

// ============ AUTH (public) ============

app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name, inviteToken } = req.body || {}
    const emailStr = (email || '').trim().toLowerCase()
    const passwordStr = String(password || '')
    const nameStr = (name || '').trim() || emailStr.split('@')[0]
    const inviteTokenStr = (inviteToken || '').trim()

    if (!emailStr || !passwordStr) {
      return res.status(400).json({ error: 'Email and password are required' })
    }
    if (passwordStr.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' })
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(emailStr)) {
      return res.status(400).json({ error: 'Invalid email format' })
    }

    const data = loadData()
    const users = data.users || []
    if (users.some(u => (u.email || '').toLowerCase() === emailStr)) {
      return res.status(400).json({ error: 'Email already registered' })
    }

    if (inviteTokenStr) {
      const invite = (data.invites || []).find(i => i.token === inviteTokenStr && !i.usedAt)
      if (!invite || (invite.email || '').toLowerCase() !== emailStr) {
        return res.status(400).json({ error: 'Invalid or expired invite' })
      }
      const expiresAt = invite.expiresAt ? new Date(invite.expiresAt) : null
      if (expiresAt && expiresAt < new Date()) {
        return res.status(400).json({ error: 'Invite has expired' })
      }
    }

    const passwordHash = await bcrypt.hash(passwordStr, 10)
    const isFirstUser = users.length === 0
    const role = isFirstUser ? 'super_admin' : 'editor'
    const access = defaultAccessForRole(role)
    const user = {
      id: uuidv4(),
      email: emailStr,
      name: nameStr,
      passwordHash,
      role,
      access,
      createdAt: new Date().toISOString(),
    }
    users.push(user)
    data.users = users
    if (inviteTokenStr) {
      const invite = (data.invites || []).find(i => i.token === inviteTokenStr)
      if (invite) invite.usedAt = new Date().toISOString()
    }
    saveData(data)

    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' })
    res.json({
      data: {
        user: toPublicUser(user, data),
        token,
      },
    })
  } catch (err) {
    console.error('[POST /api/auth/register]', err)
    res.status(500).json({ error: err.message || 'Registration failed' })
  }
})

app.get('/api/auth/invite/:token', (req, res) => {
  try {
    const token = (req.params.token || '').trim()
    if (!token) return res.status(400).json({ data: { valid: false } })
    const data = loadData()
    const invite = (data.invites || []).find(i => i.token === token && !i.usedAt)
    if (!invite) return res.json({ data: { valid: false } })
    const expiresAt = invite.expiresAt ? new Date(invite.expiresAt) : null
    if (expiresAt && expiresAt < new Date()) return res.json({ data: { valid: false } })
    if ((data.users || []).some(u => (u.email || '').toLowerCase() === (invite.email || '').toLowerCase())) {
      return res.json({ data: { valid: false } })
    }
    res.json({ data: { valid: true, email: invite.email } })
  } catch (err) {
    console.error('[GET /api/auth/invite/:token]', err)
    res.status(500).json({ data: { valid: false } })
  }
})

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {}
    const emailStr = (email || '').trim().toLowerCase()
    const passwordStr = String(password || '')

    if (!emailStr || !passwordStr) {
      return res.status(400).json({ error: 'Email and password are required' })
    }

    const data = loadData()
    const user = (data.users || []).find(u => (u.email || '').toLowerCase() === emailStr)
    if (!user || !user.passwordHash) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }

    const match = await bcryptCompareSafe(passwordStr, user.passwordHash)
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }

    if (!userHasAccess(user, 'studio')) {
      return res.status(403).json({ error: 'No access to CSR Studio. Use CMS login if you are a publisher.' })
    }

    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' })
    res.json({
      data: {
        user: toPublicUser(user, data),
        token,
        redirect: '/scraper/inbox',
      },
    })
  } catch (err) {
    console.error('[POST /api/auth/login]', err)
    res.status(500).json({ error: err.message || 'Login failed' })
  }
})

app.post('/api/auth/studio/login', async (req, res) => {
  try {
    const { email, password } = req.body || {}
    const emailStr = (email || '').trim().toLowerCase()
    const passwordStr = String(password || '')
    if (!emailStr || !passwordStr) {
      return res.status(400).json({ error: 'Email and password are required' })
    }
    const data = loadData()
    const user = (data.users || []).find(u => (u.email || '').toLowerCase() === emailStr)
    if (!user || !user.passwordHash) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }
    const match = await bcryptCompareSafe(passwordStr, user.passwordHash)
    if (!match) return res.status(401).json({ error: 'Invalid email or password' })
    if (!userHasAccess(user, 'studio')) {
      return res.status(403).json({ error: 'No access to CSR Studio' })
    }
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' })
    res.json({
      data: {
        user: toPublicUser(user, data),
        token,
        redirect: '/scraper/inbox',
      },
    })
  } catch (err) {
    console.error('[POST /api/auth/studio/login]', err)
    res.status(500).json({ error: err.message || 'Login failed' })
  }
})

app.post('/api/auth/cms/login', async (req, res) => {
  try {
    const { email, password } = req.body || {}
    const emailStr = (email || '').trim().toLowerCase()
    const passwordStr = String(password || '')
    if (!emailStr || !passwordStr) {
      return res.status(400).json({ error: 'Email and password are required' })
    }
    const data = loadData()
    const user = (data.users || []).find(u => (u.email || '').toLowerCase() === emailStr)
    if (!user || !user.passwordHash) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }
    const match = await bcryptCompareSafe(passwordStr, user.passwordHash)
    if (!match) return res.status(401).json({ error: 'Invalid email or password' })
    if (!userHasAccess(user, 'cms')) {
      return res.status(403).json({ error: 'No access to CMS' })
    }
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' })
    res.json({
      data: {
        user: toPublicUser(user, data),
        token,
        redirect: '/cms',
      },
    })
  } catch (err) {
    console.error('[POST /api/auth/cms/login]', err)
    res.status(500).json({ error: err.message || 'Login failed' })
  }
})

app.post('/api/auth/logout', (_req, res) => {
  res.json({ data: { ok: true } })
})

app.post('/api/auth/refresh', (req, res) => {
  try {
    const authHeader = req.headers.authorization
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
    if (!token) return res.status(401).json({ error: 'No token' })
    let payload
    try {
      payload = jwt.verify(token, JWT_SECRET)
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' })
    }
    const data = loadData()
    const user = (data.users || []).find(u => u.id === payload.userId)
    if (!user) return res.status(401).json({ error: 'User not found' })
    const nextToken = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' })
    res.json({ data: { token: nextToken, user: toPublicUser(user, data) } })
  } catch (err) {
    console.error('[POST /api/auth/refresh]', err)
    res.status(500).json({ error: err.message || 'Refresh failed' })
  }
})

// ============ AUTH MIDDLEWARE ============

function extractBearer(req) {
  const authHeader = req.headers.authorization
  return authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
}

function authMiddleware(req, res, next) {
  const p = apiFullPath(req)

  if (req.method === 'GET' && (p === '/api' || p === '/api/health' || p === '/api/status')) {
    return next()
  }
  if (isAnonymousWebsiteApiPath(req.method, p)) {
    return next()
  }
  if (isInternalSourceTriggerRequest(req)) {
    return next()
  }

  const token = extractBearer(req)
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' })
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET)
    req.userId = payload.userId
    next()
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' })
  }
}

function accessScopeMiddleware(req, res, next) {
  const p = apiFullPath(req)
  if (req.method === 'GET' && (p === '/api' || p === '/api/health' || p === '/api/status')) {
    return next()
  }
  if (isAnonymousWebsiteApiPath(req.method, p)) {
    return next()
  }
  if (isInternalSourceTriggerRequest(req)) {
    return next()
  }

  const data = loadData()
  const user = (data.users || []).find(u => u.id === req.userId)
  if (!user) {
    return res.status(401).json({ error: 'User not found' })
  }

  const shared =
    p === '/api/auth/me' ||
    (req.method === 'PATCH' && p === '/api/auth/me') ||
    (req.method === 'PUT' && p === '/api/auth/password')
  if (shared) return next()

  if (p.startsWith('/api/website/cms')) {
    if (!userHasAccess(user, 'cms')) {
      return res.status(403).json({ error: 'CMS access required' })
    }
    return next()
  }

  if (!userHasAccess(user, 'studio')) {
    return res.status(403).json({ error: 'Studio access required' })
  }
  next()
}

app.use('/api', authMiddleware)
app.use('/api', accessScopeMiddleware)

// ============ TEAM ============

app.get('/api/team/users', (req, res) => {
  try {
    const data = loadData()
    const users = (data.users || []).map(u => toPublicUser(u, data))
    res.json({ data: { users } })
  } catch (err) {
    console.error('[GET /api/team/users]', err)
    res.status(500).json({ error: err.message || 'Failed to list users' })
  }
})

app.put('/api/team/users/:id', (req, res) => {
  try {
    const data = loadData()
    const me = (data.users || []).find(u => u.id === req.userId)
    if (!me || me.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only super_admin can update team members' })
    }
    const id = (req.params.id || '').trim()
    const user = (data.users || []).find(u => u.id === id)
    if (!user) return res.status(404).json({ error: 'User not found' })
    const { name, role, access } = req.body || {}
    if (typeof name === 'string' && name.trim()) user.name = name.trim()
    if (role && typeof role === 'string' && ROLE_PERMISSIONS[role]) {
      user.role = role
    }
    if (Array.isArray(access) && access.length > 0) {
      user.access = access.filter(a => a === 'studio' || a === 'cms')
    }
    if (Array.isArray(access) && access.length === 0) {
      user.access = defaultAccessForRole(user.role || 'editor')
    }
    saveData(data)
    res.json({ data: { user: toPublicUser(user, data) } })
  } catch (err) {
    console.error('[PUT /api/team/users/:id]', err)
    res.status(500).json({ error: err.message || 'Failed to update user' })
  }
})

app.delete('/api/team/users/:id', (req, res) => {
  try {
    const data = loadData()
    const me = (data.users || []).find(u => u.id === req.userId)
    if (!me || me.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only super_admin can remove team members' })
    }
    const id = (req.params.id || '').trim()
    if (id === req.userId) return res.status(400).json({ error: 'Cannot delete yourself' })
    const idx = (data.users || []).findIndex(u => u.id === id)
    if (idx < 0) return res.status(404).json({ error: 'User not found' })
    data.users.splice(idx, 1)
    saveData(data)
    res.json({ data: { ok: true } })
  } catch (err) {
    console.error('[DELETE /api/team/users/:id]', err)
    res.status(500).json({ error: err.message || 'Failed to delete user' })
  }
})

app.get('/api/team/invites', (req, res) => {
  try {
    const data = loadData()
    const now = new Date()
    const invites = (data.invites || [])
      .filter(i => !i.usedAt && (!i.expiresAt || new Date(i.expiresAt) > now))
      .map(i => ({ email: i.email, token: i.token, createdAt: i.createdAt, expiresAt: i.expiresAt }))
    res.json({ data: { invites } })
  } catch (err) {
    console.error('[GET /api/team/invites]', err)
    res.status(500).json({ error: err.message || 'Failed to list invites' })
  }
})

app.post('/api/team/invites', (req, res) => {
  try {
    const { email } = req.body || {}
    const emailStr = (email || '').trim().toLowerCase()
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailStr || !emailRegex.test(emailStr)) {
      return res.status(400).json({ error: 'Valid email is required' })
    }
    const data = loadData()
    if ((data.users || []).some(u => (u.email || '').toLowerCase() === emailStr)) {
      return res.status(400).json({ error: 'User already registered' })
    }
    const existing = (data.invites || []).find(i => !i.usedAt && (i.email || '').toLowerCase() === emailStr)
    if (existing && (!existing.expiresAt || new Date(existing.expiresAt) > new Date())) {
      const baseUrl = process.env.APP_URL || 'http://localhost:3000'
      return res.json({
        data: {
          invite: { email: existing.email, token: existing.token, createdAt: existing.createdAt, expiresAt: existing.expiresAt },
          inviteLink: `${baseUrl}/register?invite=${existing.token}`,
        },
      })
    }
    const token = uuidv4().replace(/-/g, '') + Date.now().toString(36)
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    const invite = { email: emailStr, token, createdAt: new Date().toISOString(), expiresAt: expiresAt.toISOString() }
    data.invites = data.invites || []
    data.invites.push(invite)
    saveData(data)
    const baseUrl = process.env.APP_URL || 'http://localhost:3000'
    res.json({
      data: {
        invite: { email: invite.email, token: invite.token, createdAt: invite.createdAt, expiresAt: invite.expiresAt },
        inviteLink: `${baseUrl}/register?invite=${invite.token}`,
      },
    })
  } catch (err) {
    console.error('[POST /api/team/invites]', err)
    res.status(500).json({ error: err.message || 'Failed to create invite' })
  }
})

app.delete('/api/team/invites/:token', (req, res) => {
  try {
    const token = (req.params.token || '').trim()
    if (!token) return res.status(400).json({ error: 'Token required' })
    const data = loadData()
    const invite = (data.invites || []).find(i => i.token === token)
    if (!invite) return res.status(404).json({ error: 'Invite not found' })
    invite.usedAt = new Date().toISOString()
    saveData(data)
    res.json({ data: { ok: true } })
  } catch (err) {
    console.error('[DELETE /api/team/invites/:token]', err)
    res.status(500).json({ error: err.message || 'Failed to revoke invite' })
  }
})

// ============ AUTH (protected) ============

app.get('/api/auth/me', (req, res) => {
  try {
    const data = loadData()
    const user = (data.users || []).find(u => u.id === req.userId)
    if (!user) {
      return res.status(404).json({ error: 'User not found' })
    }
    res.json({
      data: { user: toPublicUser(user, data) },
    })
  } catch (err) {
    console.error('[GET /api/auth/me]', err)
    res.status(500).json({ error: err.message || 'Failed to get user' })
  }
})

app.patch('/api/auth/me', async (req, res) => {
  try {
    const { name } = req.body || {}
    const nameStr = typeof name === 'string' ? name.trim() : ''
    const data = loadData()
    const user = (data.users || []).find(u => u.id === req.userId)
    if (!user) {
      return res.status(404).json({ error: 'User not found' })
    }
    if (nameStr) user.name = nameStr
    saveData(data)
    res.json({
      data: { user: toPublicUser(user, data) },
    })
  } catch (err) {
    console.error('[PATCH /api/auth/me]', err)
    res.status(500).json({ error: err.message || 'Failed to update profile' })
  }
})

app.put('/api/auth/password', async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {}
    const currentStr = String(currentPassword || '')
    const newStr = String(newPassword || '')
    if (!currentStr || !newStr) {
      return res.status(400).json({ error: 'Current and new password are required' })
    }
    if (newStr.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' })
    }
    const data = loadData()
    const user = (data.users || []).find(u => u.id === req.userId)
    if (!user || !user.passwordHash) {
      return res.status(404).json({ error: 'User not found' })
    }
    const match = await bcryptCompareSafe(currentStr, user.passwordHash)
    if (!match) {
      return res.status(401).json({ error: 'Current password is incorrect' })
    }
    user.passwordHash = await bcrypt.hash(newStr, 10)
    saveData(data)
    res.json({ data: { ok: true } })
  } catch (err) {
    console.error('[PUT /api/auth/password]', err)
    res.status(500).json({ error: err.message || 'Failed to change password' })
  }
})

// ============ SETTINGS ============

function maskKey(key) {
  if (!key || typeof key !== 'string') return ''
  if (key.length <= 8) return '••••'
  return key.slice(0, 8) + '••••' + key.slice(-4)
}

app.get('/api/settings', (req, res) => {
  try {
    const cfg = getConfig()
    const sites = (cfg.wordpressSites || []).map(s => ({
      id: s.id,
      label: s.label || s.url || 'Site',
      url: s.url,
      configured: !!(s.user && s.password),
    }))
    res.json({
      data: {
        openai: { configured: !!cfg.openaiApiKey, keyMask: maskKey(cfg.openaiApiKey) },
        aiModel: cfg.aiModel,
        rewriteProvider: cfg.rewriteProvider || 'ollama_first',
        ollamaBaseUrl: cfg.ollamaBaseUrl || 'http://127.0.0.1:11434',
        ollamaModel: cfg.ollamaModel || 'llama3.2',
        ollama: (() => {
          const keys = Array.isArray(cfg.ollamaApiKeys) ? cfg.ollamaApiKeys : []
          return {
            configured: keys.length > 0,
            keyMask: keys[0] ? maskKey(String(keys[0])) : '',
            keyMasks: keys.map(k => maskKey(String(k))),
            keyCount: keys.length,
            keysFromEnv: !!cfg.ollamaKeysFromEnv,
          }
        })(),
        wordpress: { url: cfg.wordpressUrl, configured: !!(cfg.wordpressUser && cfg.wordpressPassword) },
        wordpressSites: sites,
        wpCustomFields: cfg.wpCustomFields || [],
        autoPublishOnRewriteDone: cfg.autoPublishOnRewriteDone,
        autoPublishStatus: cfg.autoPublishStatus,
        globalPrompt: cfg.globalPrompt || '',
        dedupeHeadlinesAcrossSources: cfg.dedupeHeadlinesAcrossSources,
        headlineSimilarityThreshold: cfg.headlineSimilarityThreshold,
        wpFieldMap: cfg.wpFieldMap,
        teamName: cfg.teamName || '',
        teamDescription: cfg.teamDescription || '',
        environment: cfg.environment || 'development',
        timezone: cfg.timezone || 'UTC',
        logRetentionHours: cfg.logRetentionHours || 72,
        residentialProxyUrl: cfg.residentialProxyUrl && cfg.residentialProxyUrl !== '__none__' ? '••••' + (cfg.residentialProxyUrl.slice(-4) || '') : null,
        residentialProxyConfigured: !!cfg.residentialProxyUrl && cfg.residentialProxyUrl !== '__none__',
        residentialProxyDisabled: cfg.residentialProxyUrl === '__none__',
        googleAnalyticsMeasurementId: cfg.googleAnalyticsMeasurementId || '',
        googleSearchConsoleVerification: cfg.googleSearchConsoleVerification || '',
        googleAdsensePublisherId: cfg.googleAdsensePublisherId || '',
        taboolaPublisherId: cfg.taboolaPublisherId || '',
        googleAnalyticsFromEnv: !!(process.env.GOOGLE_ANALYTICS_MEASUREMENT_ID && String(process.env.GOOGLE_ANALYTICS_MEASUREMENT_ID).trim()),
        googleAdsenseFromEnv: !!(process.env.GOOGLE_ADSENSE_PUBLISHER_ID && String(process.env.GOOGLE_ADSENSE_PUBLISHER_ID).trim()),
      },
    })
  } catch (err) {
    console.error('[GET /api/settings]', err)
    res.status(500).json({ error: err.message || 'Failed to load settings' })
  }
})

app.put('/api/settings', (req, res) => {
  try {
    const {
      openaiApiKey,
      aiModel,
      rewriteProvider,
      ollamaBaseUrl,
      ollamaModel,
      ollamaApiKey,
      ollamaApiKeys,
      wordpressUrl,
      wordpressUser,
      wordpressPassword,
      wordpressSites,
      wpCustomFields,
      autoPublishOnRewriteDone,
      autoPublishStatus,
      globalPrompt,
      dedupeHeadlinesAcrossSources,
      headlineSimilarityThreshold,
      wpFieldMap,
      teamName,
      teamDescription,
      environment,
      timezone,
      logRetentionHours,
      residentialProxyUrl,
      googleAnalyticsMeasurementId,
      googleSearchConsoleVerification,
      googleAdsensePublisherId,
      taboolaPublisherId,
    } = req.body || {}
    const data = loadData()
    const s = data.settings || {}
    if (openaiApiKey !== undefined) s.openaiApiKey = String(openaiApiKey).trim() || null
    if (aiModel !== undefined) s.aiModel = String(aiModel).trim() || 'gpt-4o-mini'
    if (rewriteProvider !== undefined) {
      const rp = String(rewriteProvider).toLowerCase()
      s.rewriteProvider = rp === 'openai_only' ? 'openai_only' : 'ollama_first'
    }
    if (ollamaBaseUrl !== undefined) s.ollamaBaseUrl = String(ollamaBaseUrl).trim() || null
    if (ollamaModel !== undefined) s.ollamaModel = String(ollamaModel).trim() || 'llama3.2'
    if (ollamaApiKeys !== undefined && Array.isArray(ollamaApiKeys)) {
      s.ollamaApiKeys = ollamaApiKeys.map(k => String(k).trim()).filter(Boolean)
      s.ollamaApiKey = null
    } else if (ollamaApiKey !== undefined) {
      const one = String(ollamaApiKey).trim()
      s.ollamaApiKeys = one ? [one] : []
      s.ollamaApiKey = null
    }
    if (wordpressUrl !== undefined) s.wordpressUrl = String(wordpressUrl).trim() || null
    if (wordpressUser !== undefined) s.wordpressUser = String(wordpressUser).trim() || null
    if (wordpressPassword !== undefined) s.wordpressPassword = String(wordpressPassword) || null
    if (wordpressSites !== undefined && Array.isArray(wordpressSites)) {
      const existing = Array.isArray(s.wordpressSites) ? s.wordpressSites : []
      s.wordpressSites = wordpressSites
        .filter(site => site && (site.url || site.user))
        .map((site, i) => {
          const existingSite = existing.find(e => e.id === (site.id || `site-${i}`))
          const pwd = String(site.password || '').trim()
          const usr = String(site.user || '').trim()
          return {
            id: site.id || `site-${i}`,
            label: String(site.label || site.url || 'Site').trim() || `Site ${i + 1}`,
            url: String(site.url || '').trim(),
            user: usr || (existingSite?.user || ''),
            password: pwd || (existingSite?.password || ''),
          }
        })
    }
    if (wpCustomFields !== undefined && Array.isArray(wpCustomFields)) {
      s.wpCustomFields = wpCustomFields
        .filter(f => f && f.key)
        .map(f => ({ key: String(f.key).trim(), value: String(f.value ?? '').trim() }))
    }
    if (autoPublishOnRewriteDone !== undefined) s.autoPublishOnRewriteDone = !!autoPublishOnRewriteDone
    if (autoPublishStatus !== undefined) {
      const v = String(autoPublishStatus).toLowerCase()
      s.autoPublishStatus = ['draft', 'schedule', 'publish'].includes(v) ? v : 'publish'
    }
    if (globalPrompt !== undefined) s.globalPrompt = globalPrompt ? String(globalPrompt).trim() || null : null
    if (dedupeHeadlinesAcrossSources !== undefined) s.dedupeHeadlinesAcrossSources = !!dedupeHeadlinesAcrossSources
    if (headlineSimilarityThreshold !== undefined) {
      const t = parseFloat(headlineSimilarityThreshold)
      s.headlineSimilarityThreshold = isNaN(t) ? 0.85 : Math.min(1, Math.max(0.5, t))
    }
    if (wpFieldMap !== undefined && Array.isArray(wpFieldMap)) {
      s.wpFieldMap = wpFieldMap.filter(m => m && m.passId && m.label && m.wpField)
    }
    if (teamName !== undefined) s.teamName = String(teamName).trim() || ''
    if (teamDescription !== undefined) s.teamDescription = String(teamDescription).trim() || ''
    if (environment !== undefined) {
      const env = String(environment).toLowerCase()
      s.environment = ['development', 'staging', 'production'].includes(env) ? env : 'development'
    }
    if (timezone !== undefined) s.timezone = String(timezone).trim() || 'UTC'
    if (logRetentionHours !== undefined) {
      const h = parseInt(logRetentionHours, 10)
      s.logRetentionHours = isNaN(h) ? 72 : Math.min(720, Math.max(24, h))
    }
    if (residentialProxyUrl !== undefined) s.residentialProxyUrl = residentialProxyUrl ? String(residentialProxyUrl).trim() || null : null
    if (googleAnalyticsMeasurementId !== undefined) {
      s.googleAnalyticsMeasurementId = googleAnalyticsMeasurementId ? String(googleAnalyticsMeasurementId).trim() : ''
    }
    if (googleSearchConsoleVerification !== undefined) {
      s.googleSearchConsoleVerification = googleSearchConsoleVerification ? String(googleSearchConsoleVerification).trim() : ''
    }
    if (googleAdsensePublisherId !== undefined) {
      s.googleAdsensePublisherId = googleAdsensePublisherId ? String(googleAdsensePublisherId).trim() : ''
    }
    if (taboolaPublisherId !== undefined) s.taboolaPublisherId = taboolaPublisherId ? String(taboolaPublisherId).trim() : ''
    data.settings = s
    saveData(data)
    const cfg = getConfig()
    const sites = (cfg.wordpressSites || []).map(s => ({ id: s.id, label: s.label, url: s.url, configured: !!(s.user && s.password) }))
    res.json({
      data: {
        openai: { configured: !!cfg.openaiApiKey, keyMask: maskKey(cfg.openaiApiKey) },
        aiModel: cfg.aiModel,
        rewriteProvider: cfg.rewriteProvider || 'ollama_first',
        ollamaBaseUrl: cfg.ollamaBaseUrl || 'http://127.0.0.1:11434',
        ollamaModel: cfg.ollamaModel || 'llama3.2',
        ollama: (() => {
          const keys = Array.isArray(cfg.ollamaApiKeys) ? cfg.ollamaApiKeys : []
          return {
            configured: keys.length > 0,
            keyMask: keys[0] ? maskKey(String(keys[0])) : '',
            keyMasks: keys.map(k => maskKey(String(k))),
            keyCount: keys.length,
            keysFromEnv: !!cfg.ollamaKeysFromEnv,
          }
        })(),
        wordpress: { url: cfg.wordpressUrl, configured: !!(cfg.wordpressUser && cfg.wordpressPassword) },
        wordpressSites: sites,
        wpCustomFields: cfg.wpCustomFields,
        wpFieldMap: cfg.wpFieldMap,
        teamName: cfg.teamName || '',
        teamDescription: cfg.teamDescription || '',
        environment: cfg.environment || 'development',
        timezone: cfg.timezone || 'UTC',
        logRetentionHours: cfg.logRetentionHours || 72,
        residentialProxyUrl: cfg.residentialProxyUrl && cfg.residentialProxyUrl !== '__none__' ? '••••' + (cfg.residentialProxyUrl.slice(-4) || '') : null,
        residentialProxyConfigured: !!cfg.residentialProxyUrl && cfg.residentialProxyUrl !== '__none__',
        residentialProxyDisabled: cfg.residentialProxyUrl === '__none__',
        googleAnalyticsMeasurementId: cfg.googleAnalyticsMeasurementId || '',
        googleSearchConsoleVerification: cfg.googleSearchConsoleVerification || '',
        googleAdsensePublisherId: cfg.googleAdsensePublisherId || '',
        taboolaPublisherId: cfg.taboolaPublisherId || '',
        googleAnalyticsFromEnv: !!(process.env.GOOGLE_ANALYTICS_MEASUREMENT_ID && String(process.env.GOOGLE_ANALYTICS_MEASUREMENT_ID).trim()),
        googleAdsenseFromEnv: !!(process.env.GOOGLE_ADSENSE_PUBLISHER_ID && String(process.env.GOOGLE_ADSENSE_PUBLISHER_ID).trim()),
      },
    })
  } catch (err) {
    console.error('[PUT /api/settings]', err)
    res.status(500).json({ error: err.message || 'Failed to save settings' })
  }
})

app.post('/api/settings/wordpress/test', async (req, res) => {
  try {
    const body = req.body || {}
    const cfg = getConfig()
    const siteCfg = body.siteId ? getWpSiteConfig(body.siteId) : null
    let wpUrl = (body.url || siteCfg?.wordpressUrl || cfg.wordpressUrl || '').trim().replace(/\/$/, '')
    const wpUser = body.user || siteCfg?.wordpressUser || cfg.wordpressUser
    const wpPass = body.password || siteCfg?.wordpressPassword || cfg.wordpressPassword
    if (!wpUrl) {
      return res.status(400).json({ error: 'WordPress URL required' })
    }
    if (!wpUser || !wpPass) {
      return res.status(400).json({ error: 'WordPress username and password required' })
    }
    const wpHeaders = { ...wpAuthHeaders(wpUser, wpPass), 'User-Agent': 'ContentFlow/1.0' }
    const urlsToTry = [
      `${wpUrl}/wp-json/wp/v2/users/me`,
      `${wpUrl}/?rest_route=/wp/v2/users/me`,
      `${wpUrl}/index.php?rest_route=/wp/v2/users/me`,
    ]
    let testRes = null
    for (const url of urlsToTry) {
      testRes = await fetch(url, { headers: wpHeaders, redirect: 'follow' })
      const ct = testRes.headers.get('content-type') || ''
      if (testRes.ok && ct.includes('application/json')) {
        break
      }
      if (testRes.status >= 300 && testRes.status < 400) {
        return res.status(400).json({ error: `WordPress redirects (${testRes.status}). Use the exact site URL without trailing slash, e.g. https://yoursite.com` })
      }
    }
    const contentType = testRes.headers.get('content-type') || ''
    let json
    try {
      json = await testRes.json()
    } catch {
      if (contentType.includes('text/html')) {
        return res.status(400).json({
          error: 'WordPress returned HTML instead of JSON. Try: (1) Open ' + wpUrl + '/wp-json/ in a browser — it must show JSON, not a login page. (2) Settings → Permalinks → use "Post name", not "Plain". (3) Disable plugins that block REST API. (4) Try URL with/without www.',
        })
      }
      return res.status(400).json({ error: `Could not read response (${testRes.status}). Check ${wpUrl}/wp-json/ in a browser — it should show JSON.` })
    }
    if (json.code) {
      return res.status(401).json({ error: json.message || 'Invalid credentials' })
    }
    if (!testRes.ok) {
      return res.status(400).json({ error: json.message || `WordPress returned ${testRes.status}` })
    }
    res.json({ data: { ok: true, user: json.name || json.slug } })
  } catch (err) {
    console.error('[POST /api/settings/wordpress/test]', err)
    res.status(500).json({ error: err.message || 'Connection failed' })
  }
})

/** Detailed REST API check — returns status of each endpoint. */
app.post('/api/settings/wordpress/check-rest-api', async (req, res) => {
  try {
    const body = req.body || {}
    const cfg = body.siteId ? getWpSiteConfig(body.siteId) : getConfig()
    const wpUrl = (cfg.wordpressUrl || '').trim().replace(/\/$/, '')
    const wpUser = cfg.wordpressUser || ''
    const wpPass = cfg.wordpressPassword || ''
    if (!wpUrl || !wpUser || !wpPass) {
      return res.status(400).json({ error: 'WordPress URL and credentials required' })
    }
    const headers = { ...wpAuthHeaders(wpUser, wpPass), 'User-Agent': 'ContentFlow/1.0' }

    const checks = []

    const runCheck = async (name, url, expectArray = false) => {
      try {
        const fetchRes = await fetch(url, { headers, redirect: 'follow' })
        const ct = fetchRes.headers.get('content-type') || ''
        let body
        try {
          body = ct.includes('application/json') ? await fetchRes.json() : await fetchRes.text()
        } catch {
          body = await fetchRes.text()
        }
        const isJson = typeof body === 'object'
        const errMsg = isJson && body?.message ? body.message : (typeof body === 'string' && body.length < 200 ? body : null)
        if (fetchRes.ok) {
          const count = Array.isArray(body) ? body.length : (body?.id ? 1 : 0)
          return { name, url, ok: true, status: fetchRes.status, message: expectArray ? `OK (${count} items)` : 'OK', details: isJson && body?.name ? `User: ${body.name}` : undefined }
        }
        return { name, url, ok: false, status: fetchRes.status, message: errMsg || `HTTP ${fetchRes.status}` }
      } catch (e) {
        return { name, url, ok: false, message: (e && e.message) || 'Request failed' }
      }
    }

    const base = `${wpUrl}/wp-json`
    checks.push(await runCheck('REST API root', `${base}/`))
    checks.push(await runCheck('Auth (users/me)', `${base}/wp/v2/users/me`))
    checks.push(await runCheck('Categories', `${base}/wp/v2/categories?per_page=5`, true))
    checks.push(await runCheck('Tags', `${base}/wp/v2/tags?per_page=5`, true))
    checks.push(await runCheck('Users', `${base}/wp/v2/users?per_page=5`, true))

    const allOk = checks.every(c => c.ok)
    res.json({ data: { ok: allOk, checks, wpUrl } })
  } catch (err) {
    console.error('[POST /api/settings/wordpress/check-rest-api]', err)
    res.status(500).json({ error: err.message || 'Check failed' })
  }
})

// ============ SOURCES ============

function getUserSourcePref(data, userId, sourceId) {
  const prefs = data.userSourcePrefs || {}
  const userPrefs = prefs[userId]
  if (!userPrefs || !userPrefs[sourceId]) return null
  return userPrefs[sourceId]
}

function isSourceActiveForCron(source, data) {
  if (source.isBlocked) return false
  const prefs = data.userSourcePrefs || {}
  const hasAnyUserPrefs = Object.keys(prefs).some(uid => prefs[uid] && typeof prefs[uid][source.id] === 'object')
  if (!hasAnyUserPrefs) return !!source.isActive
  const anyUserActive = Object.keys(prefs).some(uid => {
    const p = prefs[uid] && prefs[uid][source.id]
    return p && p.isActive === true
  })
  return anyUserActive || !!source.isActive
}

/** Compute source health for dashboard: lastFetchedAt, successRate, avgArticlesPerFetch, alert (not fetched in 24h). */
function sourceHealth(source, scrapeLogs) {
  const logs = (scrapeLogs || []).filter(l => l && l.sourceId === source.id).slice(0, 30)
  const successCount = source.successCount ?? 0
  const failCount = source.failCount ?? 0
  const totalFetches = successCount + failCount
  const successRate = totalFetches > 0 ? successCount / totalFetches : null
  const scrapedCounts = logs.filter(l => l.success && typeof l.scraped === 'number').map(l => l.scraped)
  const avgArticlesPerFetch = scrapedCounts.length > 0 ? scrapedCounts.reduce((a, b) => a + b, 0) / scrapedCounts.length : null
  const lastFetchedAt = source.lastScrapedAt || (logs[0] && logs[0].at) || null
  const lastFetchedMs = lastFetchedAt ? new Date(lastFetchedAt).getTime() : 0
  const alert = !lastFetchedAt || (Date.now() - lastFetchedMs > 24 * 60 * 60 * 1000)
  const healthStatus = source.isBlocked ? 'red' : alert ? 'yellow' : 'green'
  return { lastFetchedAt, successRate, avgArticlesPerFetch: avgArticlesPerFetch != null ? Math.round(avgArticlesPerFetch * 10) / 10 : null, alert, healthStatus }
}

app.get('/api/sources', (req, res) => {
  try {
    const data = loadData()
    const userId = req.userId
    const scrapeLogs = data.scrapeLogs || []
    const sources = (data.sources || []).map(s => {
      const pref = userId ? getUserSourcePref(data, userId, s.id) : null
      const customPrompt = pref?.customPrompt !== undefined ? pref.customPrompt : s.customPrompt
      const isActive = pref?.isActive !== undefined ? pref.isActive : s.isActive
      return {
        ...s,
        customPrompt,
        isActive,
        counts: countArticlesBySource(data.articles || [], s.id),
        health: sourceHealth(s, scrapeLogs),
      }
    })
    res.json({ data: sources })
  } catch (err) {
    console.error('[GET /api/sources]', err)
    res.status(500).json({ error: err.message || 'Failed to load sources' })
  }
})

/** Favicon URL from site origin (guess). */
function getFaviconForUrl(url) {
  try {
    const u = new URL(url)
    return `${u.origin}/favicon.ico`
  } catch {
    return null
  }
}

/** Detect feed format: RSS/ATOM, JSON_FEED, or HTML. Return metadata (title, description, favicon) when applicable. */
app.post('/api/sources/validate-url', async (req, res) => {
  try {
    const { url } = req.body || {}
    const u = (url || '').trim()
    if (!u || !u.startsWith('http')) {
      return res.status(400).json({ error: 'Valid URL required' })
    }
    const resFetch = await fetchWithTimeout(u, { headers: FETCH_HEADERS }, 12000)
    if (!resFetch.ok) {
      return res.json({ ok: false, type: null, error: `Fetch failed: ${resFetch.status}` })
    }
    const contentType = (resFetch.headers.get('content-type') || '').toLowerCase()
    const raw = await resFetch.text()
    const favicon = getFaviconForUrl(u)

    // JSON Feed: JSON with items array
    if (contentType.includes('json') || raw.trim().startsWith('{')) {
      try {
        const json = JSON.parse(raw)
        if (Array.isArray(json.items) && json.items.length > 0) {
          const title = json.title || null
          const description = (json.description || json.description_html) ? String(json.description || json.description_html).replace(/<[^>]+>/g, '').slice(0, 300) : null
          const feedFavicon = json.favicon || json.icon || favicon
          return res.json({ ok: true, type: 'JSON_FEED', metadata: { title, description, favicon: feedFavicon || favicon } })
        }
      } catch {
        // not valid JSON feed
      }
    }

    // RSS / ATOM: XML feed
    if (contentType.includes('xml') || raw.trim().startsWith('<?xml') || raw.trim().startsWith('<rss') || raw.trim().startsWith('<feed')) {
      try {
        const feed = await parser.parseString(raw)
        if (feed?.items?.length) {
          const title = feed.title || null
          const description = (feed.description || feed.itunes?.summary) ? String(feed.description || feed.itunes?.summary).replace(/<[^>]+>/g, '').slice(0, 300) : null
          const feedFavicon = feed.image?.url || feed.itunes?.image || favicon
          return res.json({ ok: true, type: 'RSS', metadata: { title, description, favicon: feedFavicon || favicon } })
        }
      } catch {
        // not valid RSS/ATOM
      }
    }

    // HTML: listing page (requires htmlListingConfig for scraping)
    if (contentType.includes('html') || raw.trim().toLowerCase().startsWith('<!doctype') || raw.trim().startsWith('<html')) {
      return res.json({ ok: true, type: 'HTML_LISTING', note: 'Requires htmlListingConfig or URL + CSS selector for scraping', metadata: { title: null, description: null, favicon } })
    }

    return res.json({ ok: false, type: null, error: 'Feed not recognized as RSS, ATOM, JSON Feed, or HTML' })
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'Request timed out' : (err.message || 'Validation failed')
    res.status(500).json({ error: msg })
  }
})

/** Built-in fallback for known RSS URLs that often 403. Used when source has no fallbackUrl. */
const RSS_FALLBACK_MAP = {
  'https://navbharattimes.indiatimes.com/rssfeedsdefault.cms': { url: 'https://navbharattimes.indiatimes.com/', config: { baseUrl: 'https://navbharattimes.indiatimes.com', linkSelector: 'a[href*="/articleshow/"], a[href*="/liveblog/"]' } },
  'https://www.news18.com/commonfeeds/v1/eng/rss/india.xml': { url: 'https://www.news18.com/india/', config: { baseUrl: 'https://www.news18.com', linkSelector: 'a[href*="news18.com"][href$=".html"]' } },
  'https://www.news18.com/commonfeeds/v1/eng/rss/politics.xml': { url: 'https://www.news18.com/politics/', config: { baseUrl: 'https://www.news18.com', linkSelector: 'a[href*="news18.com"][href$=".html"]' } },
  'https://www.news18.com/commonfeeds/v1/eng/rss/business.xml': { url: 'https://www.news18.com/business/', config: { baseUrl: 'https://www.news18.com', linkSelector: 'a[href*="news18.com"][href$=".html"]' } },
  'https://www.news18.com/commonfeeds/v1/eng/rss/cricket.xml': { url: 'https://www.news18.com/cricket/', config: { baseUrl: 'https://www.news18.com', linkSelector: 'a[href*="news18.com"][href$=".html"]' } },
  'https://www.news18.com/commonfeeds/v1/eng/rss/tech.xml': { url: 'https://www.news18.com/tech/', config: { baseUrl: 'https://www.news18.com', linkSelector: 'a[href*="news18.com"][href$=".html"]' } },
  'https://www.news18.com/commonfeeds/v1/eng/rss/entertainment.xml': { url: 'https://www.news18.com/entertainment/', config: { baseUrl: 'https://www.news18.com', linkSelector: 'a[href*="news18.com"][href$=".html"]' } },
}

app.post('/api/sources', (req, res) => {
  try {
    const { name, url, type, maxPerRun, cronSchedule, fetchInterval, htmlListingConfig, fallbackUrl, fallbackHtmlListingConfig, customPrompt, defaultOutputLanguage, channel, category, keywordWhitelist, keywordBlacklist, minArticleLength, maxArticleLength, languageFilter, maxArticleAgeDays, feedTitle, feedDescription, feedFavicon } = req.body
    if (!name || !url || !type) {
      return res.status(400).json({ error: 'name, url, and type are required' })
    }
    const data = loadData()
    const source = {
    id: uuidv4(),
    name: String(name).trim(),
    url: String(url).trim(),
    type: type,
    htmlListingConfig: type === 'HTML_LISTING' && htmlListingConfig ? htmlListingConfig : undefined,
    fallbackUrl: fallbackUrl ? String(fallbackUrl).trim() || null : null,
    fallbackHtmlListingConfig: fallbackUrl && fallbackHtmlListingConfig ? fallbackHtmlListingConfig : null,
    customPrompt: customPrompt ? String(customPrompt).trim() || null : null,
    defaultOutputLanguage: defaultOutputLanguage || null,
    channel: channel ? String(channel).trim() || null : null,
    category: category ? String(category).trim() || null : null,
    isActive: true,
    isBlocked: false,
    blockedReason: null,
    cronSchedule: (cronSchedule === '' || cronSchedule === null) ? '' : (cronSchedule || '0 */6 * * *'),
    fetchInterval: (fetchInterval === '' || fetchInterval === null) ? '' : (fetchInterval || ''),
    lastScrapedAt: null,
    maxPerRun: Math.min(100, Math.max(1, parseInt(maxPerRun) || 20)),
    failCount: 0,
    successCount: 0,
    createdAt: new Date().toISOString(),
    keywordWhitelist: keywordWhitelist != null ? (Array.isArray(keywordWhitelist) ? keywordWhitelist.join(',') : String(keywordWhitelist)).trim() || null : null,
    keywordBlacklist: keywordBlacklist != null ? (Array.isArray(keywordBlacklist) ? keywordBlacklist.join(',') : String(keywordBlacklist)).trim() || null : null,
    minArticleLength: minArticleLength != null ? Math.max(0, parseInt(minArticleLength) || 0) : null,
    maxArticleLength: maxArticleLength != null ? Math.max(0, parseInt(maxArticleLength) || 0) : null,
    languageFilter: languageFilter ? String(languageFilter).trim() || null : null,
    maxArticleAgeDays: maxArticleAgeDays != null ? Math.max(0, parseInt(maxArticleAgeDays) || 0) : null,
    feedTitle: feedTitle ? String(feedTitle).trim() || null : null,
    feedDescription: feedDescription ? String(feedDescription).trim() || null : null,
    feedFavicon: feedFavicon ? String(feedFavicon).trim() || null : null,
  }
    if (!data.sources) data.sources = []
    data.sources.push(source)
    saveData(data)
    refreshCronJobs()
    res.status(201).json({ data: source })
  } catch (err) {
    console.error('[POST /api/sources]', err)
    res.status(500).json({ error: err.message || 'Failed to create source' })
  }
})

/** Bulk import sources. Body: { sources: [ { name, url, type? } ] }. Type auto-detected from URL if omitted. */
app.post('/api/sources/import', async (req, res) => {
  try {
    const { sources: rawList } = req.body || {}
    const list = Array.isArray(rawList) ? rawList : []
    if (list.length === 0) return res.status(400).json({ error: 'sources array required' })
    const data = loadData()
    const created = []
    const errors = []
    for (let i = 0; i < list.length; i++) {
      const row = list[i]
      const name = (row.name != null ? String(row.name).trim() : '') || (row.url ? new URL(row.url).hostname : `Source ${i + 1}`)
      const url = (row.url != null ? String(row.url).trim() : '') || ''
      let type = (row.type && ['RSS', 'ATOM', 'HTML_LISTING', 'JSON_FEED'].includes(row.type)) ? row.type : null
      if (!url || !url.startsWith('http')) {
        errors.push({ index: i, name: name || url, error: 'Invalid or missing URL' })
        continue
      }
      if (!type) {
        try {
          const resFetch = await fetchWithTimeout(url, { headers: FETCH_HEADERS }, 10000)
          if (resFetch.ok) {
            const ct = (resFetch.headers.get('content-type') || '').toLowerCase()
            const raw = await resFetch.text()
            if (ct.includes('json') || raw.trim().startsWith('{')) {
              try {
                const json = JSON.parse(raw)
                if (Array.isArray(json.items)) type = 'JSON_FEED'
              } catch {}
            }
            if (!type && (ct.includes('xml') || raw.startsWith('<?xml') || raw.startsWith('<rss') || raw.startsWith('<feed'))) {
              try {
                const feed = await parser.parseString(raw)
                if (feed?.items?.length) type = 'RSS'
              } catch {}
            }
            if (!type && (ct.includes('html') || raw.toLowerCase().startsWith('<!doctype'))) type = 'HTML_LISTING'
          }
        } catch (e) {
          errors.push({ index: i, name, error: e.message || 'Could not detect feed type' })
          continue
        }
        type = type || 'RSS'
      }
      const source = {
        id: uuidv4(),
        name,
        url,
        type,
        htmlListingConfig: type === 'HTML_LISTING' && row.htmlListingConfig ? row.htmlListingConfig : undefined,
        fallbackUrl: null,
        fallbackHtmlListingConfig: null,
        customPrompt: null,
        defaultOutputLanguage: null,
        channel: null,
        category: null,
        isActive: true,
        isBlocked: false,
        blockedReason: null,
        cronSchedule: '',
        fetchInterval: '',
        lastScrapedAt: null,
        maxPerRun: Math.min(100, Math.max(1, parseInt(row.maxPerRun) || 20)),
        failCount: 0,
        successCount: 0,
        createdAt: new Date().toISOString(),
        keywordWhitelist: null,
        keywordBlacklist: null,
        minArticleLength: null,
        maxArticleLength: null,
        languageFilter: null,
        maxArticleAgeDays: null,
        feedTitle: null,
        feedDescription: null,
        feedFavicon: null,
      }
      if (!data.sources) data.sources = []
      data.sources.push(source)
      created.push(source)
    }
    if (created.length > 0) {
      saveData(data)
      refreshCronJobs()
    }
    res.status(201).json({ data: { created: created.length, sources: created, errors } })
  } catch (err) {
    console.error('[POST /api/sources/import]', err)
    res.status(500).json({ error: err.message || 'Failed to import sources' })
  }
})

app.put('/api/sources/:id', (req, res) => {
  try {
    const data = loadData()
    const sources = data.sources || []
    const idx = sources.findIndex(s => s.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Source not found' })
  const { name, url, type, maxPerRun, cronSchedule, fetchInterval, isActive, isBlocked, blockedReason, fallbackUrl, fallbackHtmlListingConfig, customPrompt, defaultOutputLanguage, channel, category, keywordWhitelist, keywordBlacklist, minArticleLength, maxArticleLength, languageFilter, maxArticleAgeDays, feedTitle, feedDescription, feedFavicon } = req.body
    if (name !== undefined) sources[idx].name = String(name).trim()
    if (url !== undefined) sources[idx].url = String(url).trim()
    if (type !== undefined) sources[idx].type = type
    if (fallbackUrl !== undefined) {
      sources[idx].fallbackUrl = fallbackUrl ? String(fallbackUrl).trim() || null : null
      if (!sources[idx].fallbackUrl) sources[idx].fallbackHtmlListingConfig = null
    }
    if (fallbackHtmlListingConfig !== undefined) sources[idx].fallbackHtmlListingConfig = sources[idx].fallbackUrl && fallbackHtmlListingConfig ? fallbackHtmlListingConfig : null
    if (maxPerRun !== undefined) sources[idx].maxPerRun = Math.min(100, Math.max(1, parseInt(maxPerRun) || 20))
    if (cronSchedule !== undefined) sources[idx].cronSchedule = typeof cronSchedule === 'string' ? cronSchedule.trim() : ''
    if (fetchInterval !== undefined) sources[idx].fetchInterval = typeof fetchInterval === 'string' ? fetchInterval.trim() : ''
    if (isActive !== undefined) sources[idx].isActive = !!isActive
    if (customPrompt !== undefined) sources[idx].customPrompt = customPrompt ? String(customPrompt).trim() || null : null
    if (defaultOutputLanguage !== undefined) sources[idx].defaultOutputLanguage = defaultOutputLanguage || null
    if (channel !== undefined) sources[idx].channel = channel ? String(channel).trim() || null : null
    if (category !== undefined) sources[idx].category = category ? String(category).trim() || null : null
    if (keywordWhitelist !== undefined) sources[idx].keywordWhitelist = keywordWhitelist != null ? (Array.isArray(keywordWhitelist) ? keywordWhitelist.join(',') : String(keywordWhitelist)).trim() || null : null
    if (keywordBlacklist !== undefined) sources[idx].keywordBlacklist = keywordBlacklist != null ? (Array.isArray(keywordBlacklist) ? keywordBlacklist.join(',') : String(keywordBlacklist)).trim() || null : null
    if (minArticleLength !== undefined) sources[idx].minArticleLength = minArticleLength != null ? Math.max(0, parseInt(minArticleLength) || 0) : null
    if (maxArticleLength !== undefined) sources[idx].maxArticleLength = maxArticleLength != null ? Math.max(0, parseInt(maxArticleLength) || 0) : null
    if (languageFilter !== undefined) sources[idx].languageFilter = languageFilter ? String(languageFilter).trim() || null : null
    if (maxArticleAgeDays !== undefined) sources[idx].maxArticleAgeDays = maxArticleAgeDays != null ? Math.max(0, parseInt(maxArticleAgeDays) || 0) : null
    if (feedTitle !== undefined) sources[idx].feedTitle = feedTitle ? String(feedTitle).trim() || null : null
    if (feedDescription !== undefined) sources[idx].feedDescription = feedDescription ? String(feedDescription).trim() || null : null
    if (feedFavicon !== undefined) sources[idx].feedFavicon = feedFavicon ? String(feedFavicon).trim() || null : null
    if (isBlocked !== undefined) {
      sources[idx].isBlocked = !!isBlocked
      sources[idx].blockedReason = isBlocked ? (sources[idx].blockedReason || null) : null
      if (!isBlocked) sources[idx].failCount = 0
    }
    if (blockedReason !== undefined) sources[idx].blockedReason = blockedReason ? String(blockedReason).trim() || null : null
    saveData(data)
    refreshCronJobs()
    res.json({ data: sources[idx] })
  } catch (err) {
    console.error('[PUT /api/sources/:id]', err)
    res.status(500).json({ error: err.message || 'Failed to update source' })
  }
})

app.patch('/api/sources/:id/prefs', (req, res) => {
  try {
    const data = loadData()
    const sources = data.sources || []
    const source = sources.find(s => s.id === req.params.id)
    if (!source) return res.status(404).json({ error: 'Source not found' })
    const { customPrompt, isActive } = req.body || {}
    const userId = req.userId
    if (!userId) return res.status(401).json({ error: 'Authentication required' })
    data.userSourcePrefs = data.userSourcePrefs || {}
    if (!data.userSourcePrefs[userId]) data.userSourcePrefs[userId] = {}
    if (!data.userSourcePrefs[userId][req.params.id]) data.userSourcePrefs[userId][req.params.id] = {}
    const p = data.userSourcePrefs[userId][req.params.id]
    if (customPrompt !== undefined) p.customPrompt = customPrompt ? String(customPrompt).trim() || null : null
    if (isActive !== undefined) p.isActive = !!isActive
    saveData(data)
    refreshCronJobs()
    const pref = getUserSourcePref(data, userId, req.params.id)
    res.json({
      data: {
        customPrompt: pref?.customPrompt !== undefined ? pref.customPrompt : source.customPrompt,
        isActive: pref?.isActive !== undefined ? pref.isActive : source.isActive,
      },
    })
  } catch (err) {
    console.error('[PATCH /api/sources/:id/prefs]', err)
    res.status(500).json({ error: err.message || 'Failed to update prefs' })
  }
})

app.delete('/api/sources/:id', (req, res) => {
  try {
    const data = loadData()
    const sources = data.sources || []
    const articles = data.articles || []
    const idx = sources.findIndex(s => s.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Source not found' })
    sources.splice(idx, 1)
    data.articles = articles.filter(a => a && a.sourceId !== req.params.id)
    saveData(data)
    refreshCronJobs()
    res.json({ success: true })
  } catch (err) {
    console.error('[DELETE /api/sources/:id]', err)
    res.status(500).json({ error: err.message || 'Failed to delete source' })
  }
})

app.post('/api/sources/:id/trigger', async (req, res) => {
  const data = loadData()
  const source = data.sources.find(s => s.id === req.params.id)
  if (!source) return res.status(404).json({ error: 'Source not found' })
  if (source.isBlocked) return res.status(400).json({ error: 'Source is blocked' })

  const cfg = getConfig()
  const dedupeAcrossSources = cfg.dedupeHeadlinesAcrossSources
  const similarityThreshold = cfg.headlineSimilarityThreshold

  try {
    let items = []
    let duplicatesSkipped = 0
    const articles = data.articles || []
    const existingUrls = new Set(articles.map(a => normalizeArticleUrl(a?.url)).filter(Boolean))
    const existingHeadlinesBySource = new Map()
    const allHeadlinesForSimilarity = [] // [{ title }] when dedupeAcrossSources
    for (const a of articles) {
      if (!a?.sourceId || !a?.title) continue
      const norm = normalizeHeadline(a.title)
      if (!norm) continue
      if (!existingHeadlinesBySource.has(a.sourceId)) existingHeadlinesBySource.set(a.sourceId, new Set())
      existingHeadlinesBySource.get(a.sourceId).add(norm)
      if (dedupeAcrossSources) allHeadlinesForSimilarity.push({ title: a.title })
    }
    const sourceHeadlines = existingHeadlinesBySource.get(source.id) || new Set()
    const maxRun = Math.min(100, Math.max(1, source.maxPerRun || 20))

    const isDuplicate = (url, title) => {
      const normUrl = normalizeArticleUrl(url)
      if (!normUrl || existingUrls.has(normUrl)) return true
      const normTitle = normalizeHeadline(title)
      if (!normTitle) return false
      if (sourceHeadlines.has(normTitle)) return true
      if (dedupeAcrossSources && allHeadlinesForSimilarity.length > 0) {
        for (const { title: existing } of allHeadlinesForSimilarity) {
          if (headlineSimilarity(title, existing) >= similarityThreshold) return true
        }
      }
      return false
    }
    const markSeen = (url, title) => {
      const normUrl = normalizeArticleUrl(url)
      if (normUrl) existingUrls.add(normUrl)
      const normTitle = normalizeHeadline(title)
      if (normTitle) sourceHeadlines.add(normTitle)
      if (dedupeAcrossSources && title) allHeadlinesForSimilarity.push({ title })
    }

    const passesSourceFilters = (item) => {
      const title = (item.title || '').trim()
      const desc = (item.description || '').trim()
      const text = `${title} ${desc}`.toLowerCase()
      const wordCount = text.split(/\s+/).filter(Boolean).length
      if (source.keywordWhitelist) {
        const keywords = source.keywordWhitelist.split(',').map(k => k.trim().toLowerCase()).filter(Boolean)
        if (keywords.length > 0 && !keywords.some(k => text.includes(k))) return false
      }
      if (source.keywordBlacklist) {
        const keywords = source.keywordBlacklist.split(',').map(k => k.trim().toLowerCase()).filter(Boolean)
        if (keywords.some(k => text.includes(k))) return false
      }
      if (source.minArticleLength != null && source.minArticleLength > 0 && wordCount < source.minArticleLength) return false
      if (source.maxArticleLength != null && source.maxArticleLength > 0 && wordCount > source.maxArticleLength) return false
      if (source.maxArticleAgeDays != null && source.maxArticleAgeDays > 0 && item.publishedAt) {
        const pub = new Date(item.publishedAt)
        if (!isNaN(pub.getTime()) && (Date.now() - pub.getTime() > source.maxArticleAgeDays * 24 * 60 * 60 * 1000)) return false
      }
      return true
    }

    if (source.type === 'HTML_LISTING') {
      const listingUrls = source.url.split(/[,\s]+/).map(u => u.trim()).filter(Boolean)
      const config = source.htmlListingConfig || {}
      for (const listingUrl of listingUrls) {
        if (items.length >= maxRun) break
        const scraped = await scrapeHtmlListing(listingUrl, config)
        for (const item of scraped) {
          if (items.length >= maxRun) break
          if (isDuplicate(item.url, item.title)) {
            duplicatesSkipped++
          } else if (!passesSourceFilters({ title: item.title, description: item.description || null, publishedAt: null })) {
            // filtered by source rules
          } else {
            items.push(item)
            markSeen(item.url, item.title)
          }
        }
      }
    } else if (source.type === 'JSON_FEED') {
      const res = await fetchWithRetry(source.url, { headers: FETCH_HEADERS }, { maxRetries: 3, timeoutMs: 15000 })
      if (!res.ok) throw new Error(`JSON Feed fetch failed: ${res.status}`)
      const raw = await res.text()
      const json = JSON.parse(raw)
      if (!Array.isArray(json.items)) throw new Error('Feed not recognized as JSON Feed (missing items array)')
      const feedTitle = json.title || source.name || null
      const feedItems = json.items.slice(0, maxRun)
      for (const item of feedItems) {
        const link = (item.url || item.external_url || '').trim()
        const title = (item.title || 'Untitled').trim()
        if (!link || !link.startsWith('http')) continue
        if (isDuplicate(link, title)) {
          duplicatesSkipped++
          continue
        }
        const content = item.content_html || item.content_text || item.summary || ''
        const desc = (item.summary || content || '').replace(/<[^>]+>/g, '').slice(0, 500) || null
        const author = Array.isArray(item.authors) && item.authors[0] ? item.authors[0].name : null
        const obj = { title, url: link, description: desc, author, publishedAt: item.date_published || null, image: item.image || (item.attachments?.[0]?.url) || null, siteName: feedTitle }
        if (!passesSourceFilters(obj)) continue
        items.push(obj)
        markSeen(link, title)
      }
    } else {
      let rssFailed = false
      let rssErr = null
      try {
        const res = await fetchWithRetry(source.url, { headers: RSS_FETCH_HEADERS }, { maxRetries: 3, timeoutMs: 22000 })
        if (!res.ok) {
          rssErr = new Error(`RSS fetch failed: ${res.status}`)
          throw rssErr
        }
        const raw = await res.text()
        const head = raw.trim().toLowerCase().slice(0, 100)
        if (head.startsWith('<!doctype') || head.startsWith('<html')) {
          rssErr = new Error('Feed returned HTML instead of RSS. This URL may be broken or blocked.')
          throw rssErr
        }
        let feed
        try {
          feed = await parser.parseString(raw)
        } catch (parseErr) {
          rssErr = new Error(parseErr.message?.includes('parse XML') ? 'Feed returned invalid or non-XML content. This URL may be broken.' : (parseErr.message || 'Failed to parse feed'))
          throw rssErr
        }
        const feedItems = (feed.items || []).slice(0, maxRun)
        for (const item of feedItems) {
          const link = extractArticleUrl(item)
          const title = (item.title || 'Untitled').trim()
          if (!link) continue
          if (isDuplicate(link, title)) {
            duplicatesSkipped++
            continue
          }
          const content = item.content || item.contentSnippet || item.summary || ''
          const obj = {
            title,
            url: link,
            description: (item.contentSnippet || item.summary || content || '').slice(0, 500) || null,
            author: item.creator || item['dc:creator'] || item.author || null,
            publishedAt: item.pubDate || item.isoDate || null,
            image: item.enclosure?.url || item['media:content']?.['@']?.url || null,
            siteName: feed.title || source.name || null,
          }
          if (!passesSourceFilters(obj)) continue
          items.push(obj)
          markSeen(link, title)
        }
      } catch (e) {
        rssFailed = true
        rssErr = e instanceof Error ? e : new Error(String(e))
        const fallback = source.fallbackUrl && source.fallbackHtmlListingConfig
          ? { url: source.fallbackUrl, config: source.fallbackHtmlListingConfig }
          : RSS_FALLBACK_MAP[source.url]
        if (fallback) {
          const scraped = await scrapeHtmlListing(fallback.url, fallback.config)
          for (const item of scraped) {
            if (items.length >= maxRun) break
            if (isDuplicate(item.url, item.title)) {
              duplicatesSkipped++
            } else if (!passesSourceFilters({ title: item.title, description: null, publishedAt: null })) {
              // filtered
            } else {
              items.push({
                title: item.title,
                url: item.url,
                description: null,
                author: null,
                publishedAt: null,
                image: null,
                siteName: source.name,
              })
              markSeen(item.url, item.title)
            }
          }
        } else {
          throw rssErr
        }
      }
    }

    const newArticles = []
    for (const item of items) {
      const wordCount = (item.description || '').split(/\s+/).filter(Boolean).length
      const article = {
        id: uuidv4(),
        title: (item.title || 'Untitled').trim(),
        url: item.url,
        image: item.image || null,
        description: item.description || null,
        fullContent: null,
        author: item.author || null,
        siteName: item.siteName || source.name || null,
        wordCount: wordCount || 0,
        readTime: Math.max(1, Math.ceil((wordCount || 0) / 200)),
        language: null,
        publishedAt: item.publishedAt || null,
        status: 'PENDING_REVIEW',
        createdAt: new Date().toISOString(),
        sourceId: source.id,
        assignedTo: null,
        assignedToName: null,
        assignedAt: null,
        lockedBy: null,
        lockedAt: null,
        lockExpiresAt: null,
        source: { id: source.id, name: source.name },
        category: source.category || null,
        isRead: false,
        isStarred: false,
        approvalStatus: 'pending',
        approvalScore: 0,
        approvalReasons: [],
        approvedBy: null,
        approvedAt: null,
        rejectedReason: null,
      }
      data.articles.push(article)
      newArticles.push(article)
    }

    source.lastScrapedAt = new Date().toISOString()
    source.failCount = 0
    source.successCount = (source.successCount || 0) + 1
    saveData(data)

    const fullFetchLimit = 5
    let fullFetched = 0
    for (const article of newArticles) {
      if (fullFetched >= fullFetchLimit) break
      try {
        const { content: fullContent, imageUrl } = await fetchFullArticle(article.url)
        if (fullContent) {
          const words = fullContent.split(/\s+/).filter(Boolean)
          article.fullContent = fullContent
          article.wordCount = words.length
          article.readTime = Math.max(1, Math.ceil(words.length / 200))
          fullFetched++
        }
        if (!article.image && imageUrl) article.image = imageUrl
      } catch {
        // skip failed fetches, keep metadata
      }
    }
    if (fullFetched > 0) saveData(data)

    const logEntry = {
      id: uuidv4(),
      sourceId: source.id,
      sourceName: source.name,
      scraped: newArticles.length,
      duplicatesSkipped,
      fullFetched,
      success: true,
      at: new Date().toISOString(),
    }
    data.scrapeLogs = data.scrapeLogs || []
    data.scrapeLogs.unshift(logEntry)
    data.scrapeLogs = data.scrapeLogs.slice(0, 200)
    saveData(data)

    const dupMsg = duplicatesSkipped > 0 ? `, ${duplicatesSkipped} duplicates skipped` : ''
    res.json({
      data: {
        scraped: newArticles.length,
        duplicatesSkipped,
        fullFetched,
        message: `Scraped ${newArticles.length} items${dupMsg}${fullFetched > 0 ? `, fetched full content for ${fullFetched}` : ''}`,
      },
    })
  } catch (err) {
    source.failCount = (source.failCount || 0) + 1
    if (source.failCount >= 5) {
      source.isBlocked = true
      source.blockedReason = err.message || 'Repeated scrape failures'
    }
    const logEntry = {
      id: uuidv4(),
      sourceId: source.id,
      sourceName: source.name,
      scraped: 0,
      duplicatesSkipped: 0,
      fullFetched: 0,
      success: false,
      error: err.message || 'Scrape failed',
      at: new Date().toISOString(),
    }
    data.scrapeLogs = data.scrapeLogs || []
    data.scrapeLogs.unshift(logEntry)
    data.scrapeLogs = data.scrapeLogs.slice(0, 200)
    saveData(data)
    res.status(500).json({ error: err.message || 'Scrape failed' })
  }
})

// ============ SCRAPE LOGS ============

app.get('/api/logs', (req, res) => {
  try {
    const data = loadData()
    let logs = [...(data.scrapeLogs || [])]
    const { fromDate, toDate } = req.query
    if (fromDate) {
      const from = new Date(String(fromDate))
      if (!isNaN(from.getTime())) {
        logs = logs.filter(l => l && l.at && new Date(l.at) >= from)
      }
    }
    if (toDate) {
      const to = new Date(String(toDate))
      if (!isNaN(to.getTime())) {
        if (!String(toDate).includes('T')) to.setHours(23, 59, 59, 999)
        logs = logs.filter(l => l && l.at && new Date(l.at) <= to)
      }
    }
    logs = logs.slice(0, 100)
    res.json({ data: logs })
  } catch (err) {
    console.error('[GET /api/logs]', err)
    res.status(500).json({ error: err.message || 'Failed to load logs' })
  }
})

app.delete('/api/logs/cleanup', (req, res) => {
  try {
    const hours = parseInt(req.query.olderThanHours || '72', 10)
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000)
    const data = loadData()
    const before = (data.scrapeLogs || []).length
    data.scrapeLogs = (data.scrapeLogs || []).filter(l => l && l.at && new Date(l.at) >= cutoff)
    const deleted = before - data.scrapeLogs.length
    saveData(data)
    res.json({ data: { deleted } })
  } catch (err) {
    console.error('[DELETE /api/logs/cleanup]', err)
    res.status(500).json({ error: err.message || 'Cleanup failed' })
  }
})

// ============ INBOX ============

/** True when the article is live on WordPress or the public news site (not inbox-only). */
function isArticlePublishedOut(a) {
  return !!(a && (a.wpPostId || a.publishedToWebsite))
}

function countArticlesBySource(articles, sourceId) {
  const filtered = articles.filter(a => a.sourceId === sourceId)
  return {
    pending: filtered.filter(a => a.status === 'PENDING_REVIEW').length,
    approved: filtered.filter(a => a.status === 'APPROVED' && !isArticlePublishedOut(a)).length,
    rejected: filtered.filter(a => a.status === 'REJECTED').length,
    failed: filtered.filter(a => a.status === 'FETCH_FAILED' || a.status === 'EXTRACTION_FAILED').length,
    total: filtered.length,
  }
}

/** Query flags may be string, boolean, or array (duplicate keys) depending on client / Express version */
function queryTruthy(v) {
  if (v === true || v === 1) return true
  if (v === false || v === 0) return false
  if (Array.isArray(v)) return queryTruthy(v[0])
  if (v == null) return false
  const s = String(v).toLowerCase()
  return s === '1' || s === 'true' || s === 'yes'
}

app.get('/api/inbox', (req, res) => {
  try {
    const data = loadData()
    let articles = [...(data.articles || [])]
    const { status: statusRaw, page = 1, limit = 30, search, category, fromDate, toDate, published, activeSourcesOnly, sourceId, isRead, isStarred, trendingOnly } = req.query
    const status = Array.isArray(statusRaw) ? statusRaw[0] : statusRaw

    if (sourceId) articles = articles.filter(a => a && a.sourceId === (Array.isArray(sourceId) ? sourceId[0] : sourceId))
    if (queryTruthy(isRead)) articles = articles.filter(a => a && a.isRead === true)
    if (isRead === '0' || isRead === 'false' || isRead === false || isRead === 0) articles = articles.filter(a => a && !a.isRead)
    if (queryTruthy(isStarred)) articles = articles.filter(a => a && a.isStarred === true)
    if (isStarred === '0' || isStarred === 'false' || isStarred === false || isStarred === 0) articles = articles.filter(a => a && !a.isStarred)
    if (queryTruthy(trendingOnly)) {
      articles = articles.filter(a => a && a.isTrending === true)
    }

    if (queryTruthy(activeSourcesOnly)) {
      const userId = req.userId
      if (userId) {
        const prefs = data.userSourcePrefs?.[userId] || {}
        const activeSourceIds = new Set()
        for (const s of data.sources || []) {
          if (!s || typeof s !== 'object' || !s.id) continue
          const p = prefs[s.id]
          const isActive = p?.isActive !== undefined ? p.isActive : s.isActive
          if (isActive) activeSourceIds.add(s.id)
        }
        if (activeSourceIds.size > 0) {
          articles = articles.filter(a => a && activeSourceIds.has(a.sourceId))
        }
      }
    }

    if (status && !queryTruthy(published)) {
      articles = articles.filter(a => a && a.status === status)
    }
    if (queryTruthy(published)) {
      articles = articles.filter(a => a && isArticlePublishedOut(a))
    } else if (status === 'APPROVED') {
      // Exclude published articles from Approved tab — they belong in Published
      articles = articles.filter(a => a && !isArticlePublishedOut(a))
    }
    const cat = Array.isArray(category) ? category[0] : category
    if (cat) articles = articles.filter(a => a && String(a.category || '').toLowerCase() === String(cat).toLowerCase())
    if (search) {
      const q = String(search).toLowerCase()
      articles = articles.filter(a => {
        if (!a) return false
        const t = String(a.title ?? '').toLowerCase()
        const d = String(a.description ?? '').toLowerCase()
        const sn = a.source && typeof a.source === 'object' ? String(a.source.name ?? '').toLowerCase() : ''
        return t.includes(q) || d.includes(q) || sn.includes(q)
      })
    }
    if (fromDate) {
      const from = new Date(String(fromDate))
      if (!isNaN(from.getTime())) {
        articles = articles.filter(a => a && a.createdAt && new Date(a.createdAt) >= from)
      }
    }
    if (toDate) {
      const to = new Date(String(toDate))
      if (!isNaN(to.getTime())) {
        if (!String(toDate).includes('T')) to.setHours(23, 59, 59, 999)
        articles = articles.filter(a => a && a.createdAt && new Date(a.createdAt) <= to)
      }
    }

    const pageOne = Array.isArray(page) ? page[0] : page
    const limitOne = Array.isArray(limit) ? limit[0] : limit
    const p = Math.max(1, parseInt(String(pageOne), 10) || 1)
    const l = Math.min(100, Math.max(1, parseInt(String(limitOne), 10) || 30))
    const start = (p - 1) * l
    const paginated = articles.slice(start, start + l)
    const total = articles.length

    res.json({ data: paginated, meta: { total, page: p, limit: l } })
  } catch (err) {
    console.error('[GET /api/inbox]', err)
    res.status(500).json({ error: err.message || 'Failed to load inbox' })
  }
})

app.get('/api/inbox/meta/stats', (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const sources = data.sources || []
    res.json({
      inbox: {
        pending: articles.filter(a => a && a.status === 'PENDING_REVIEW').length,
        approved: articles.filter(a => a && a.status === 'APPROVED' && !isArticlePublishedOut(a)).length,
        rejected: articles.filter(a => a && a.status === 'REJECTED').length,
        failed: articles.filter(a => a && (a.status === 'FETCH_FAILED' || a.status === 'EXTRACTION_FAILED')).length,
        published: articles.filter(a => a && isArticlePublishedOut(a)).length,
      },
      sources: { active: sources.filter(s => s && s.isActive && !s.isBlocked).length },
    })
  } catch (err) {
    console.error('[GET /api/inbox/meta/stats]', err)
    res.status(500).json({ error: err.message || 'Failed to load stats' })
  }
})

app.get('/api/inbox/:id', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    res.json({ data: article })
  } catch (err) {
    console.error('[GET /api/inbox/:id]', err)
    res.status(500).json({ error: err.message || 'Failed to load article' })
  }
})

app.post('/api/inbox/:id/approve', (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    articles[idx].status = 'APPROVED'
    saveData(data)
    res.json({ data: articles[idx] })
  } catch (err) {
    console.error('[POST /api/inbox/:id/approve]', err)
    res.status(500).json({ error: err.message || 'Failed to approve' })
  }
})

app.delete('/api/inbox/:id/wp-publish', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    delete article.wpPostId
    saveData(data)
    res.json({ data: { ...article, wpPostId: null } })
  } catch (err) {
    console.error('[DELETE /api/inbox/:id/wp-publish]', err)
    res.status(500).json({ error: err.message || 'Failed to unlink' })
  }
})

app.post('/api/inbox/:id/reject', (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    articles[idx].status = 'REJECTED'
    saveData(data)
    res.json({ data: articles[idx] })
  } catch (err) {
    console.error('[POST /api/inbox/:id/reject]', err)
    res.status(500).json({ error: err.message || 'Failed to reject' })
  }
})

/** Move a rejected article back to Pending for manual review. */
app.post('/api/inbox/:id/restore', (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const a = articles[idx]
    if (a.status !== 'REJECTED') {
      return res.status(400).json({ error: 'Only rejected articles can be restored to pending' })
    }
    a.status = 'PENDING_REVIEW'
    a.rejectedReason = null
    saveData(data)
    res.json({ data: a })
  } catch (err) {
    console.error('[POST /api/inbox/:id/restore]', err)
    res.status(500).json({ error: err.message || 'Failed to restore' })
  }
})

const LOCK_DURATION_MS = 30 * 60 * 1000

function isUserAdmin(data, userId) {
  const users = data.users || []
  return users.length > 0 && users[0].id === userId
}

app.post('/api/inbox/:id/lock', (req, res) => {
  try {
    const data = loadData()
    const userId = req.userId
    if (!userId) return res.status(401).json({ error: 'Authentication required' })
    const user = (data.users || []).find(u => u.id === userId)
    if (!user) return res.status(404).json({ error: 'User not found' })
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    const now = new Date().toISOString()
    const takeOver = req.query.takeOver === 'true' || req.query.takeOver === '1'
    const lockedBy = article.lockedBy || null
    const lockExpiresAt = article.lockExpiresAt ? new Date(article.lockExpiresAt) : null
    const isExpired = !lockExpiresAt || lockExpiresAt < new Date()
    const canAcquire = !lockedBy || isExpired || (takeOver && isUserAdmin(data, userId))
    if (!canAcquire && lockedBy !== userId) {
      const lockedUser = (data.users || []).find(u => u.id === lockedBy)
      return res.status(409).json({
        locked: false,
        lockedBy,
        lockedByName: lockedUser?.name || 'Unknown',
        expiresAt: article.lockExpiresAt || null,
      })
    }
    const expiresAt = new Date(Date.now() + LOCK_DURATION_MS).toISOString()
    const userName = user.name || user.email || 'Unknown'
    article.lockedBy = userId
    article.lockedByName = userName
    article.lockedAt = now
    article.lockExpiresAt = expiresAt
    article.assignedTo = userId
    article.assignedToName = userName
    article.assignedAt = now
    saveData(data)
    res.json({
      locked: true,
      lockedBy: userId,
      lockedByName: user.name || user.email || 'Unknown',
      lockExpiresAt: expiresAt,
    })
  } catch (err) {
    console.error('[POST /api/inbox/:id/lock]', err)
    res.status(500).json({ error: err.message || 'Failed to acquire lock' })
  }
})

app.post('/api/inbox/:id/unlock', (req, res) => {
  try {
    const data = loadData()
    const userId = req.userId
    if (!userId) return res.status(401).json({ error: 'Authentication required' })
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    const isLockOwner = article.lockedBy === userId
    const isAdmin = isUserAdmin(data, userId)
    if (!isLockOwner && !isAdmin) {
      return res.status(403).json({ error: 'Only the lock owner or admin can release the lock' })
    }
    article.lockedBy = null
    article.lockedByName = null
    article.lockedAt = null
    article.lockExpiresAt = null
    saveData(data)
    res.json({ unlocked: true })
  } catch (err) {
    console.error('[POST /api/inbox/:id/unlock]', err)
    res.status(500).json({ error: err.message || 'Failed to release lock' })
  }
})

app.post('/api/inbox/:id/heartbeat', (req, res) => {
  try {
    const data = loadData()
    const userId = req.userId
    if (!userId) return res.status(401).json({ error: 'Authentication required' })
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    if (article.lockedBy !== userId) {
      return res.status(403).json({ error: 'Only the lock owner can extend the lock' })
    }
    const expiresAt = new Date(Date.now() + LOCK_DURATION_MS).toISOString()
    article.lockExpiresAt = expiresAt
    saveData(data)
    res.json({ extended: true, lockExpiresAt: expiresAt })
  } catch (err) {
    console.error('[POST /api/inbox/:id/heartbeat]', err)
    res.status(500).json({ error: err.message || 'Failed to extend lock' })
  }
})

app.post('/api/inbox/:id/fetch', async (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    if (article.fullContent) return res.json({ data: article })
    const articleUrl = article.url
    if (!articleUrl || typeof articleUrl !== 'string' || !articleUrl.startsWith('http')) {
      return res.status(400).json({ error: 'Article has no valid URL to fetch' })
    }
    try {
      const { content: fullContent, imageUrl } = await fetchFullArticle(articleUrl)
      if (fullContent) {
        const words = fullContent.split(/\s+/).filter(Boolean)
        article.fullContent = fullContent
        article.wordCount = words.length
        article.readTime = Math.max(1, Math.ceil(words.length / 200))
      }
      if (!article.image && imageUrl) article.image = imageUrl
      saveData(data)
      res.json({ data: article })
    } catch (err) {
      console.error('[POST /api/inbox/:id/fetch]', err)
      res.status(500).json({ error: err.message || 'Failed to fetch article' })
    }
  } catch (err) {
    console.error('[POST /api/inbox/:id/fetch]', err)
    res.status(500).json({ error: err.message || 'Failed to fetch article' })
  }
})

app.post('/api/inbox/:id/extract-image', async (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    const articleUrl = article.url
    if (!articleUrl || !articleUrl.startsWith('http')) {
      return res.status(400).json({ error: 'Article has no valid URL' })
    }
    // Fetch article page HTML and extract og:image or first large img
    let imageUrl = null
    try {
      const pageRes = await fetchWithRetry(articleUrl, { headers: FETCH_HEADERS }, { maxRetries: 2, timeoutMs: 15000 })
      const html = await pageRes.text()
      const dom = parseHtmlWithJSDOM(html, articleUrl)
      const doc = dom.window.document
      // Priority 1: og:image
      const ogImg = doc.querySelector('meta[property="og:image"]')?.getAttribute('content')
        || doc.querySelector('meta[name="og:image"]')?.getAttribute('content')
        || doc.querySelector('meta[property="twitter:image"]')?.getAttribute('content')
        || doc.querySelector('meta[name="twitter:image"]')?.getAttribute('content')
      if (ogImg && ogImg.startsWith('http')) {
        imageUrl = ogImg
      } else {
        // Priority 2: first large img in article body
        const imgs = Array.from(doc.querySelectorAll('article img, .article-body img, .content img, main img, img'))
        for (const img of imgs) {
          const src = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || ''
          const w = parseInt(img.getAttribute('width') || '0', 10)
          const h = parseInt(img.getAttribute('height') || '0', 10)
          if (!src || !src.startsWith('http')) continue
          if (src.includes('logo') || src.includes('icon') || src.includes('avatar') || src.includes('1x1') || src.includes('pixel')) continue
          if ((w > 0 && w < 200) || (h > 0 && h < 120)) continue
          imageUrl = src
          break
        }
      }
    } catch (fetchErr) {
      console.warn('[extract-image] fetch failed:', fetchErr.message)
    }
    if (!imageUrl) {
      return res.status(422).json({ error: 'Could not find an image in the article page. The site may block scraping or have no og:image.' })
    }
    article.image = imageUrl
    saveData(data)
    res.json({ data: { image: imageUrl } })
  } catch (err) {
    console.error('[POST /api/inbox/:id/extract-image]', err)
    res.status(500).json({ error: err.message || 'Failed to extract image' })
  }
})

app.post('/api/inbox/:id/rewrite', async (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    if (article.status !== 'APPROVED') {
      return res.status(400).json({ error: 'Only approved articles can be rewritten' })
    }
    const content = article.fullContent || article.description || article.title
    if (!content) return res.status(400).json({ error: 'No content to rewrite. Fetch full article first.' })
    const cfg = getConfig()
    const apiKey = cfg.openaiApiKey
    const canTryOllama = cfg.rewriteProvider !== 'openai_only' && normalizeOllamaBaseUrl(cfg.ollamaBaseUrl || 'http://127.0.0.1:11434')
    if (!canTryOllama && !apiKey) {
      return res.status(503).json({
        error: 'AI rewrite not configured. Add Ollama or an OpenAI API key in Settings.',
        data: { rewritten: null, needsConfig: true },
      })
    }
    const model = cfg.aiModel
    const rewritten = await rewriteChatWithFallback(
      apiKey,
      {
        model: model || 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: 'Rewrite this article in a fresh, engaging style. Keep the same facts and structure but make it unique. Output only the rewritten article, no preamble.',
          },
          { role: 'user', content },
        ],
        max_tokens: 4000,
      },
      'inbox-rewrite'
    )
    article.rewrittenContent = rewritten.text
    article.quickRewriteMeta = {
      provider: rewritten.provider,
      model: rewritten.model,
      usage: rewritten.usage,
      at: new Date().toISOString(),
    }
    saveData(data)
    res.json({ data: article })
  } catch (err) {
    console.error('[POST /api/inbox/:id/rewrite]', err)
    res.status(500).json({ error: err.message || 'AI rewrite failed' })
  }
})

app.patch('/api/inbox/:id/read', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const read = req.body?.read !== false
    article.isRead = !!read
    saveData(data)
    res.json({ data: { id: article.id, isRead: article.isRead } })
  } catch (err) {
    console.error('[PATCH /api/inbox/:id/read]', err)
    res.status(500).json({ error: err.message || 'Failed to update read status' })
  }
})

app.patch('/api/inbox/:id/star', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const starred = req.body?.starred !== false
    article.isStarred = !!starred
    saveData(data)
    res.json({ data: { id: article.id, isStarred: article.isStarred } })
  } catch (err) {
    console.error('[PATCH /api/inbox/:id/star]', err)
    res.status(500).json({ error: err.message || 'Failed to update star status' })
  }
})

app.post('/api/inbox/bulk', async (req, res) => {
  try {
    const data = loadData()
    const { action, ids } = req.body || {}
    const idList = Array.isArray(ids) ? ids.filter(Boolean) : []
    if (!action || idList.length === 0) return res.status(400).json({ error: 'action and ids (array) required' })
    const allowed = ['delete', 'rewrite', 'markRead', 'markUnread', 'star', 'unstar']
    if (!allowed.includes(action)) return res.status(400).json({ error: `action must be one of: ${allowed.join(', ')}` })
    const articles = (data.articles || []).filter(a => a && idList.includes(a.id))
    const results = { processed: 0, errors: [] }
    if (action === 'delete') {
      data.articles = (data.articles || []).filter(a => !idList.includes(a.id))
      results.processed = articles.length
      saveData(data)
    } else if (action === 'markRead' || action === 'markUnread') {
      const read = action === 'markRead'
      for (const a of articles) {
        a.isRead = read
        results.processed++
      }
      saveData(data)
    } else if (action === 'star' || action === 'unstar') {
      const starred = action === 'star'
      for (const a of articles) {
        a.isStarred = starred
        results.processed++
      }
      saveData(data)
    } else if (action === 'rewrite') {
      const base = `http://localhost:${process.env.PORT || 4500}`
      const auth = req.headers?.authorization || ''
      for (const a of articles) {
        try {
          const r = await fetch(`${base}/api/inbox/${a.id}/rewrite`, { method: 'POST', headers: auth ? { Authorization: auth } : {} })
          if (r.ok) results.processed++
          else results.errors.push({ id: a.id, error: (await r.json().catch(() => ({}))).error || r.statusText })
        } catch (e) {
          results.errors.push({ id: a.id, error: e.message || 'Rewrite failed' })
        }
      }
    }
    res.json({ data: results })
  } catch (err) {
    console.error('[POST /api/inbox/bulk]', err)
    res.status(500).json({ error: err.message || 'Bulk action failed' })
  }
})

app.delete('/api/inbox/:id', (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === req.params.id)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    articles.splice(idx, 1)
    saveData(data)
    res.json({ success: true })
  } catch (err) {
    console.error('[DELETE /api/inbox/:id]', err)
    res.status(500).json({ error: err.message || 'Failed to delete article' })
  }
})

// ============ REWRITE PIPELINE ============

const PASS_ORDER = ['full', 'shortnews', 'char120', 'char65', 'keywords', 'social_caption', 'push_notification']

function createEmptyPass(id, label, description, wpField, charLimit) {
  return {
    id,
    label,
    description,
    wpField,
    charLimit,
    status: 'IDLE',
    output: '',
    originalOutput: '',
  }
}

function initRewritePasses() {
  return [
    createEmptyPass('full', 'Full Article', 'Complete rewrite → WP post_content', 'post_content'),
    createEmptyPass('shortnews', 'Short Summary', '2–3 paragraph summary → WP post_excerpt', 'post_excerpt'),
    createEmptyPass('char120', '120 Char', 'Meta description / OG tag', 'meta_description', 120),
    createEmptyPass('char65', '65 Char', 'SEO title / Twitter headline', 'seo_title', 65),
    createEmptyPass('keywords', '5 Keywords', '5 keyword tags', 'post_tags'),
    createEmptyPass('social_caption', 'Social Caption', 'Twitter/X, LinkedIn, WhatsApp caption', 'social_caption'),
    createEmptyPass('push_notification', 'Push (60 char)', 'Push notification text, 60 chars', 'push_notification', 60),
  ]
}

/** Strip HTML and get plain text for metrics */
function stripHtml(html) {
  if (!html || typeof html !== 'string') return ''
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Approximate syllables in English text (for Flesch-Kincaid) */
function countSyllables(text) {
  const t = stripHtml(text).toLowerCase()
  let count = 0
  const words = t.split(/\s+/).filter(Boolean)
  for (const w of words) {
    if (w.length <= 2) { count += 1; continue }
    const v = w.match(/[aeiouy]+/g)
    count += (v && v.length) || 1
  }
  return count
}

/** Flesch-Kincaid Reading Ease (0-100, higher = easier) */
function fleschKincaid(text) {
  const plain = stripHtml(text)
  const words = plain.split(/\s+/).filter(Boolean)
  const sentences = Math.max(1, (plain.match(/[.!?]+/g) || []).length)
  const syllables = countSyllables(plain)
  const w = words.length
  if (w < 5) return null
  const score = 206.835 - 1.015 * (w / sentences) - 84.6 * (syllables / w)
  return Math.round(Math.max(0, Math.min(100, score)) * 10) / 10
}

/** Simple SEO score 0-100: title length 50-60, content length, keyword in title */
function seoScore(title, content) {
  const t = (title || '').trim()
  const c = stripHtml(content || '')
  const words = c.split(/\s+/).filter(Boolean)
  let score = 50
  if (t.length >= 50 && t.length <= 60) score += 25
  else if (t.length >= 30 && t.length <= 70) score += 15
  if (words.length >= 300) score += 25
  else if (words.length >= 150) score += 15
  return Math.min(100, score)
}

/** Similarity % (0-100) between two texts (word overlap); lower = more original */
function similarityPercent(orig, rewritten) {
  const a = new Set(stripHtml(orig || '').toLowerCase().split(/\s+/).filter(Boolean))
  const b = new Set(stripHtml(rewritten || '').toLowerCase().split(/\s+/).filter(Boolean))
  if (a.size === 0 && b.size === 0) return 0
  let inter = 0
  for (const w of a) { if (b.has(w)) inter++ }
  const union = a.size + b.size - inter
  return union === 0 ? 0 : Math.round((inter / union) * 1000) / 10
}

function normalizeOllamaBaseUrl(url) {
  if (!url || typeof url !== 'string') return ''
  return url.replace(/\/$/, '')
}

/** Ollama Cloud (https://ollama.com) requires Authorization: Bearer <key>. Local Ollama ignores extra headers. */
function ollamaRequestHeaders(cfg) {
  const k = nextOllamaApiKey(cfg)
  const h = {}
  if (k) h.Authorization = `Bearer ${k}`
  return h
}

/** Node/undici fetch often reports only "fetch failed"; TLS/DNS details are usually on `cause`. */
function formatNodeFetchError(e) {
  if (!e) return 'Unknown error'
  const primary = e.message || String(e)
  const c = e.cause
  if (!c) return primary
  const secondary =
    typeof c === 'object' && c !== null
      ? c.message || c.code || (typeof c.errno === 'number' ? `errno ${c.errno}` : '') || String(c)
      : String(c)
  const combined = secondary && secondary !== primary ? `${primary} — ${secondary}` : primary
  return combined.length > 220 ? combined.slice(0, 217) + '…' : combined
}

/** Normalize token usage from OpenAI or Ollama OpenAI-compatible JSON. */
function usageFromChatJson(json) {
  if (!json || typeof json !== 'object') return null
  const u = json.usage
  if (u && typeof u === 'object') {
    const pt = Number(u.prompt_tokens ?? u.prompt_eval_count ?? 0) || 0
    const ct = Number(u.completion_tokens ?? u.eval_count ?? 0) || 0
    const tt = Number(u.total_tokens ?? pt + ct) || 0
    if (pt || ct || tt) return { promptTokens: pt, completionTokens: ct, totalTokens: tt }
  }
  return null
}

function emptyProviderUsageTotals() {
  return {
    ollama: { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 },
    openai: { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 },
  }
}

function addTokensToTotals(totals, provider, usage) {
  if (!totals || !usage) return
  const k = provider === 'ollama' ? 'ollama' : 'openai'
  const t = totals[k]
  if (!t) return
  const p = usage.promptTokens ?? 0
  const c = usage.completionTokens ?? 0
  const tot = usage.totalTokens ?? p + c
  t.promptTokens += p
  t.completionTokens += c
  t.totalTokens += tot
  t.requests += 1
}

/**
 * Try Ollama (OpenAI-compatible /v1/chat/completions) first when rewriteProvider is ollama_first,
 * then fall back to OpenAI when the key is set.
 * @returns {{ text: string, provider: 'ollama'|'openai', model: string, usage: object|null }}
 */
async function rewriteChatWithFallback(apiKey, messagesBody, label = 'chat') {
  const cfg = getConfig()
  const openaiModel = messagesBody.model || cfg.aiModel || 'gpt-4o-mini'
  const ollamaModel = cfg.ollamaModel || 'llama3.2'
  const tryOllamaFirst = cfg.rewriteProvider !== 'openai_only'
  const ollamaBase = tryOllamaFirst ? normalizeOllamaBaseUrl(cfg.ollamaBaseUrl || 'http://127.0.0.1:11434') : ''
  const maxTok = messagesBody.max_tokens ?? 500
  const messages = messagesBody.messages
  const longTimeout =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(180000) }
      : {}

  if (tryOllamaFirst && ollamaBase) {
    try {
      const url = `${ollamaBase}/v1/chat/completions`
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...ollamaRequestHeaders(cfg) },
        body: JSON.stringify({
          model: ollamaModel,
          messages,
          max_tokens: maxTok,
          stream: false,
        }),
        ...longTimeout,
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(json.error?.message || json.message || `Ollama HTTP ${res.status}`)
      }
      if (json.error) throw new Error(json.error.message || String(json.error))
      const text = json.choices?.[0]?.message?.content?.trim() || ''
      if (!text) throw new Error('Empty response from Ollama')
      console.log(`[${label}] OK via Ollama (${ollamaModel})`)
      return {
        text,
        provider: 'ollama',
        model: ollamaModel,
        usage: usageFromChatJson(json),
      }
    } catch (e) {
      console.warn(`[${label}] Ollama failed:`, e.message || e)
    }
  }

  const key = apiKey && String(apiKey).trim()
  if (!key) {
    throw new Error(
      tryOllamaFirst && ollamaBase
        ? 'Ollama failed or unreachable. Add an OpenAI API key in Settings for ChatGPT fallback, or ensure Ollama is running (e.g. ollama serve).'
        : 'AI rewrite not configured. Set Ollama or add an OpenAI API key in Settings.'
    )
  }

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: openaiModel,
      messages,
      max_tokens: maxTok,
    }),
    ...longTimeout,
  })
  const json = await res.json()
  if (json.error) throw new Error(json.error.message)
  const text = json.choices?.[0]?.message?.content?.trim() || ''
  if (!text) throw new Error('No response from OpenAI')
  console.log(`[${label}] OK via OpenAI (${openaiModel})`)
  return {
    text,
    provider: 'openai',
    model: openaiModel,
    usage: usageFromChatJson(json),
  }
}

async function callOpenAI(apiKey, prompt, maxTokens = 500, model) {
  const m = model || getConfig().aiModel || 'gpt-4o-mini'
  return rewriteChatWithFallback(
    apiKey,
    {
      model: m,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxTokens,
    },
    'rewrite-pass'
  )
}

const NEWSPIN_FOOTER = `<h4><em>Long or Short, get news the way you like. No ads. No redirections. Download Newspin and Stay Alert, The CSR Journal Mobile app, for fast, crisp, clean updates!</em></h4>
<h4><em>App Store – <a href="https://apps.apple.com/in/app/newspin/id6746449540">https://apps.apple.com/in/app/newspin/id6746449540</a></em></h4>
<h4><em>Google Play Store – <a href="https://play.google.com/store/apps/details?id=com.inventifweb.newspin&pcampaignid=web_share">https://play.google.com/store/apps/details?id=com.inventifweb.newspin&pcampaignid=web_share</a></em></h4>`

const LANG_NAMES = { english: 'English', hindi: 'Hindi', hinglish: 'Hinglish', gujarati: 'Gujarati', marathi: 'Marathi', tamil: 'Tamil', telugu: 'Telugu', bengali: 'Bengali', kannada: 'Kannada', malayalam: 'Malayalam', punjabi: 'Punjabi', urdu: 'Urdu', odia: 'Odia', assamese: 'Assamese' }

const REWRITE_TONES = { breaking_news: 'Breaking News', analytical: 'Analytical', seo_blog: 'SEO Blog', social_media: 'Social Media', newsletter: 'Newsletter' }
const REWRITE_AUDIENCES = { general: 'General', business: 'Business', youth: 'Youth', regional: 'Regional' }

function buildFormatInstruction(headingTag, subheadingTag, paragraphTag) {
  const h = (headingTag || 'h1').toLowerCase()
  const sh = (subheadingTag || 'h2').toLowerCase()
  const p = (paragraphTag || 'h4').toLowerCase()
  return `OUTPUT FORMAT (strict HTML, no markdown):
- Use <${h}> for the MAIN headline only (once at the start).
- Use <${sh}> for subheadings/section titles (multiple allowed).
- Use <${p}> for ALL body paragraphs. Each paragraph must be wrapped in <${p}>...</${p}>.
- Put a blank line (double newline) between each block element for spacing.
- No other tags. No markdown.
- Example:
<${h}>Main Headline</${h}>

<${sh}>Section Subheading</${sh}>

<${p}>Paragraph.</${p}>

<${p}>Another.</${p}>`
}

const DEFAULT_PROMPTS = {
  full: (lang, title, content, headingTag, subheadingTag, paragraphTag, tone, audience, customInstr, targetWords) => {
    const formatInstr = buildFormatInstruction(headingTag, subheadingTag, paragraphTag)
    const langName = LANG_NAMES[lang] || lang
    const isHindi = lang === 'hindi'
    const isHinglish = lang === 'hinglish'
    const wordTarget = (targetWords && targetWords >= 100 && targetWords <= 2000) ? targetWords : 580
    const toneInstr = tone && REWRITE_TONES[tone] ? `Tone: ${REWRITE_TONES[tone]}. ` : ''
    const audienceInstr = audience && REWRITE_AUDIENCES[audience] ? `Target audience: ${REWRITE_AUDIENCES[audience]}. ` : ''
    const extraInstr = (customInstr && String(customInstr).trim()) ? `Additional instruction: ${String(customInstr).trim()}. ` : ''
    const baseHindi = `आप एक पेशेवर भारतीय समाचार संपादक हैं। इस लेख को पूरी तरह से मूल, तथ्यात्मक, तटस्थ हिंदी समाचार लेख (लगभग ${wordTarget} शब्द) में फिर से लिखें। ${toneInstr}${audienceInstr}${extraInstr}\n\n${formatInstr}\n\nकोई राय, स्रोत या "रिपोर्ट" नहीं। स्रोत से चिपके रहें—अतिरिक्त पृष्ठभूमि, अनुमान, "आगे देखें" या "पृष्ठभूमि" जैसे अनुभाग न जोड़ें। शीर्षक केवल मौजूदा सामग्री को व्यवस्थित करने के लिए। Output ONLY the raw HTML article.\n\nशीर्षक: ${title}\n\nसामग्री: ${content}`
    const baseEnglish = `You are a professional Indian news editor. Rewrite this into a completely original, factual, neutral ${langName} news article (approximately ${wordTarget} words). ${toneInstr}${audienceInstr}${extraInstr}\n\n${formatInstr}\n\nNo opinions, sources, or "report". If input is in another language, translate to ${langName}. Output ONLY the raw HTML article.\n\nCRITICAL: Stick strictly to the source. Do NOT add extra background, speculation, "Looking Ahead", "Background on...", or "observers say" sections. Use headings only to organize existing content, not to introduce new topics. Keep similar or slightly shorter length than the original. Output ONLY the raw HTML article.\n\nTitle: ${title}\n\nContent: ${content}`
    if (isHinglish) return baseEnglish.replace(langName, 'Hinglish (mix of Hindi and English)')
    if (isHindi) return baseHindi
    return baseEnglish
  },
  shortnews: (lang, fullText) => {
    const langName = LANG_NAMES[lang] || lang
    if (lang === 'hindi') return `इस लेख का स्पष्ट, तटस्थ 2-3 पैराग्राफ सारांश लिखें। पेशेवर हिंदी। मुख्य तथ्यों को बनाए रखें। केवल पैराग्राफ लौटाएं।\n\n${fullText}`
    return `Write a clear, neutral 2-3 paragraph summary of this article. Output in ${langName}. Preserve key facts. Return only the paragraphs.\n\n${fullText}`
  },
  char120: (lang, fullText) => {
    const langName = LANG_NAMES[lang] || lang
    if (lang === 'hindi') return `एक संक्षिप्त मोबाइल-फ्रेंडली समाचार विवरण (अधिकतम 120 वर्ण) बनाएं। तटस्थ, तथ्यात्मक। केवल वाक्य लौटाएं।\n\n${fullText}`
    return `Create one concise mobile-friendly news description (max 120 chars). Output in ${langName}. Neutral, factual. Return only the sentence.\n\n${fullText}`
  },
  char65: (lang, fullText) => {
    const langName = LANG_NAMES[lang] || lang
    if (lang === 'hindi') return `एक स्पष्ट, तथ्यात्मक समाचार शीर्षक (अधिकतम 65 वर्ण) लिखें। तटस्थ, SEO-फ्रेंडली। केवल शीर्षक लौटाएं।\n\n${fullText}`
    return `Write one clear, factual news headline (max 65 chars). Output in ${langName}. Neutral, SEO-friendly. Return only the headline.\n\n${fullText}`
  },
  keywords: (lang, fullText) => {
    if (lang === 'hindi') return `इस लेख से 5 सबसे महत्वपूर्ण SEO कीवर्ड/टैग निकालें। कॉमा से अलग। केवल कीवर्ड लौटाएं।\n\n${fullText}`
    return `Extract 5 most important SEO keywords/tags from this article. Comma-separated. Return ONLY the keywords, nothing else.\n\n${fullText}`
  },
  social_caption: (lang, fullText) => {
    const langName = LANG_NAMES[lang] || lang
    if (lang === 'hindi') return `इस लेख के लिए Twitter/X, LinkedIn और WhatsApp पर शेयर करने के लिए एक संक्षिप्त, आकर्षक कैप्शन (2-3 वाक्य) लिखें। हैशटैग शामिल करें। ${langName}।\n\n${fullText}`
    return `Write a short, engaging social media caption (2-3 sentences) for Twitter/X, LinkedIn and WhatsApp for this article. Include hashtags. Output in ${langName}.\n\n${fullText}`
  },
  push_notification: (lang, fullText) => {
    const langName = LANG_NAMES[lang] || lang
    if (lang === 'hindi') return `इस लेख के लिए मोबाइल पुश नोटिफिकेशन पाठ (अधिकतम 60 वर्ण) लिखें। क्रिया से शुरू करें। ${langName}।\n\n${fullText}`
    return `Write a mobile push notification text (max 60 chars) for this article. Start with a verb. Output in ${langName}.\n\n${fullText}`
  },
}

function buildPrompt(passId, lang, customPrompt, article, content, fullArticleText, opts = {}) {
  const langKey = lang || 'english'
  const fullText = fullArticleText || content
  const title = article.title || ''
  const headingTag = opts.headingFormat || 'h1'
  const subheadingTag = opts.subheadingFormat || 'h2'
  const paragraphTag = opts.paragraphTag || 'h4'
  const tone = opts.tone || null
  const audience = opts.targetAudience || null
  const customInstr = opts.customInstruction || null
  const targetWords = opts.targetWordCount != null ? parseInt(opts.targetWordCount, 10) : null

  if (customPrompt && passId === 'full') {
    let prompt = customPrompt
      .replace(/\{\{LANGUAGE\}\}/gi, LANG_NAMES[langKey] || langKey)
      .replace(/\{\{TITLE\}\}/gi, title)
      .replace(/\{\{CONTENT\}\}/gi, content)
    if (tone || audience || customInstr || targetWords) {
      const extra = [tone && `Tone: ${REWRITE_TONES[tone]}`, audience && `Audience: ${REWRITE_AUDIENCES[audience]}`, customInstr, targetWords && `Length: ~${targetWords} words`].filter(Boolean).join('. ')
      if (extra) prompt = prompt + '\n\n' + extra
    }
    return prompt
  }

  const builder = DEFAULT_PROMPTS[passId]
  if (!builder) return ''
  if (passId === 'full') return builder(langKey, title, content, headingTag, subheadingTag, paragraphTag, tone, audience, customInstr, targetWords)
  return builder(langKey, fullText)
}

async function runPass(apiKey, article, pass, fullArticleText, opts = {}) {
  const content = article.fullContent || article.description || article.title || ''
  if (!content) return { output: '', provider: 'openai', model: '', usage: null }

  const lang = opts.outputLanguage || 'english'
  const customPrompt = opts.customPrompt || null

  const prompt = buildPrompt(pass.id, lang, customPrompt, article, content, fullArticleText, opts)
  if (!prompt) return { output: '', provider: 'openai', model: '', usage: null }

  const charLimits = { char120: 50, char65: 20, push_notification: 30 }
  const maxTokens = charLimits[pass.id] || (pass.id === 'full' ? 2500 : pass.id === 'shortnews' ? 300 : pass.id === 'social_caption' ? 150 : 100)
  const result = await callOpenAI(apiKey, prompt, maxTokens)
  let out = result.text

  if (pass.charLimit && out.length > pass.charLimit) {
    out = out.slice(0, pass.charLimit)
  }
  return { output: out, provider: result.provider, model: result.model, usage: result.usage }
}

app.get('/api/rewrite/:articleId', (req, res) => {
  try {
    const articleId = (req.params.articleId || '').trim()
    const data = loadData()
    const articles = data.articles || []
    const article = articles.find(a => a && a.id === articleId)
    if (!article) {
      console.warn('[GET /api/rewrite/:articleId] Article not found:', articleId, '| Total articles:', articles.length, '| Sample IDs:', articles.slice(0, 3).map(a => a?.id))
      return res.status(404).json({ error: 'Article not found' })
    }
    const rewrite = article.rewrite || { articleId: article.id, passes: initRewritePasses() }
    res.json({ data: { ...rewrite, articleId: article.id } })
  } catch (err) {
    console.error('[GET /api/rewrite/:articleId]', err)
    res.status(500).json({ error: err.message || 'Failed to fetch rewrite' })
  }
})

app.patch('/api/rewrite/:articleId', (req, res) => {
  try {
    const articleId = (req.params.articleId || '').trim()
    const { customFooter } = req.body || {}
    const data = loadData()
    const articles = data.articles || []
    const idx = articles.findIndex(a => a && a.id === articleId)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    const rewrite = article.rewrite || { articleId: article.id, passes: initRewritePasses() }
    if (customFooter !== undefined) rewrite.customFooter = (customFooter === '' || customFooter === null) ? null : String(customFooter)
    article.rewrite = rewrite
    saveData(data)
    res.json({ data: { ...rewrite, articleId: article.id } })
  } catch (err) {
    console.error('[PATCH /api/rewrite/:articleId]', err)
    res.status(500).json({ error: err.message || 'Failed to update rewrite' })
  }
})

app.post('/api/rewrite/:articleId/start', async (req, res) => {
  try {
    const cfg = getConfig()
    const apiKey = cfg.openaiApiKey
    const canTryOllama = cfg.rewriteProvider !== 'openai_only' && normalizeOllamaBaseUrl(cfg.ollamaBaseUrl || 'http://127.0.0.1:11434')
    if (!canTryOllama && !apiKey) {
      return res.status(503).json({ error: 'Enable Ollama (default) or add an OpenAI API key in Settings for AI rewrite' })
    }
    const { outputLanguage, customPrompt, headingFormat, subheadingFormat, paragraphTag, tone, targetAudience, customInstruction, targetWordCount } = req.body || {}
    const data = loadData()
    const articles = data.articles || []
    const sources = data.sources || []
    const idx = articles.findIndex(a => a && a.id === req.params.articleId)
    if (idx === -1) return res.status(404).json({ error: 'Article not found' })
    const article = articles[idx]
    if (article.status !== 'APPROVED') {
      return res.status(400).json({ error: 'Only approved articles can be rewritten' })
    }
    const content = article.fullContent || article.description || article.title
    if (!content) return res.status(400).json({ error: 'No content to rewrite. Fetch full article first.' })

    const source = sources.find(s => s && s.id === article.sourceId)
    const userPref = req.userId && source ? getUserSourcePref(data, req.userId, source.id) : null
    const lang = outputLanguage || source?.defaultOutputLanguage || 'english'
    const promptOverride = customPrompt ?? userPref?.customPrompt ?? source?.customPrompt ?? getConfig().globalPrompt ?? null

    const rewrite = article.rewrite || { articleId: article.id, passes: initRewritePasses(), startedAt: null, completedAt: null }
    const existingIds = new Set((rewrite.passes || []).map(p => p.id))
    const passDefs = [
      ['full', 'Full Article', 'Complete rewrite → WP post_content', 'post_content', undefined],
      ['shortnews', 'Short Summary', '2–3 paragraph summary → WP post_excerpt', 'post_excerpt', undefined],
      ['char120', '120 Char', 'Meta description / OG tag', 'meta_description', 120],
      ['char65', '65 Char', 'SEO title / Twitter headline', 'seo_title', 65],
      ['keywords', '5 Keywords', '5 keyword tags', 'post_tags', undefined],
      ['social_caption', 'Social Caption', 'Twitter/X, LinkedIn, WhatsApp caption', 'social_caption', undefined],
      ['push_notification', 'Push (60 char)', 'Push notification text, 60 chars', 'push_notification', 60],
    ]
    for (const [id, label, desc, wpField, charLimit] of passDefs) {
      if (!existingIds.has(id)) rewrite.passes.push(createEmptyPass(id, label, desc, wpField, charLimit))
    }
    rewrite.outputLanguage = lang
    rewrite.customPrompt = promptOverride
    rewrite.tone = tone || null
    rewrite.targetAudience = targetAudience || null
    rewrite.customInstruction = (customInstruction && String(customInstruction).trim()) ? String(customInstruction).trim() : null
    rewrite.targetWordCount = (targetWordCount != null && targetWordCount >= 100 && targetWordCount <= 2000) ? parseInt(targetWordCount, 10) : null
    rewrite.usageTotals = emptyProviderUsageTotals()
    rewrite.rewriteProviderSetting = cfg.rewriteProvider || 'ollama_first'
    rewrite.ollamaModelLabel = cfg.ollamaModel || 'llama3.2'
    rewrite.openaiModelLabel = cfg.aiModel || 'gpt-4o-mini'
    article.rewrite = rewrite
    article.rewriteStatus = 'RUNNING'
    rewrite.startedAt = new Date().toISOString()
    rewrite.completedAt = null
    saveData(data)

    const opts = {
      outputLanguage: lang,
      customPrompt: promptOverride,
      headingFormat: headingFormat || 'h1',
      subheadingFormat: subheadingFormat || 'h2',
      paragraphTag: paragraphTag || 'h4',
      tone: rewrite.tone,
      targetAudience: rewrite.targetAudience,
      customInstruction: rewrite.customInstruction,
      targetWordCount: rewrite.targetWordCount,
    }
    const waitForDone = req.query.wait === '1' || req.query.wait === 'true'
    if (!waitForDone) res.json({ data: { ...rewrite, articleId: article.id } })

    let fullArticleText = ''
    for (const passId of PASS_ORDER) {
      const pass = rewrite.passes.find(p => p.id === passId)
      if (!pass) continue
      pass.status = 'RUNNING'
      pass.output = ''
      saveData(data)
      try {
        const runResult = await runPass(apiKey, article, pass, fullArticleText, opts)
        const output = runResult.output
        pass.output = output
        pass.originalOutput = output
        pass.aiProvider = runResult.provider
        pass.aiModel = runResult.model
        pass.tokenUsage = runResult.usage
        addTokensToTotals(rewrite.usageTotals, runResult.provider, runResult.usage)
        pass.status = 'DONE'
        if (passId === 'full') fullArticleText = output
      } catch (err) {
        pass.status = 'FAILED'
        pass.output = err.message || 'Failed'
      }
      saveData(data)
    }
    article.rewriteStatus = rewrite.passes.every(p => p.status === 'DONE') ? 'DONE' : 'FAILED'
    rewrite.completedAt = new Date().toISOString()
    if (article.rewriteStatus === 'DONE') {
      const fullPass = rewrite.passes.find(p => p.id === 'full')
      const origContent = article.fullContent || article.description || article.title || ''
      const rewrittenContent = fullPass?.output || ''
      const wordCount = rewrittenContent ? stripHtml(rewrittenContent).split(/\s+/).filter(Boolean).length : 0
      rewrite.quality = {
        wordCount,
        readTime: Math.max(1, Math.ceil(wordCount / 200)),
        fleschKincaid: fleschKincaid(rewrittenContent),
        seoScore: fullPass ? seoScore(article.title, rewrittenContent) : null,
        similarityPercent: similarityPercent(origContent, rewrittenContent),
      }
      ensureArticleApprovalFields(article)
      const { score, reasons, autoApprove } = calculateAutoApproveScore(article, data)
      article.approvalScore = score
      article.approvalReasons = reasons
      if (autoApprove) {
        article.approvalStatus = 'auto_approved'
        article.approvedBy = 'auto'
        article.approvedAt = new Date().toISOString()
      } else {
        article.approvalStatus = 'pending'
      }
    }
    saveData(data)

    if (article.rewriteStatus === 'DONE' && getConfig().autoPublishOnRewriteDone) {
      try {
        const status = getConfig().autoPublishStatus || 'publish'
        await publishArticleToWordPress(article.id, { status })
        console.log('[auto-publish]', article.title?.slice(0, 50), '→ WordPress (' + status + ')')
      } catch (err) {
        console.error('[auto-publish] Failed:', err.message)
      }
    }
    if (waitForDone) res.json({ data: { ...rewrite, articleId: article.id } })
  } catch (err) {
    console.error('[POST /api/rewrite/:articleId/start]', err)
    res.status(500).json({ error: err.message || 'Failed to start rewrite' })
  }
})

app.post('/api/rewrite/:articleId/rerun', async (req, res) => {
  try {
    const { passIds, outputLanguage, customPrompt, headingFormat, subheadingFormat, paragraphTag, tone, targetAudience, customInstruction, targetWordCount } = req.body || {}
    const ids = Array.isArray(passIds) ? passIds : []
    if (ids.length === 0) return res.status(400).json({ error: 'passIds array required' })

    const cfg = getConfig()
    const apiKey = cfg.openaiApiKey
    const canTryOllama = cfg.rewriteProvider !== 'openai_only' && normalizeOllamaBaseUrl(cfg.ollamaBaseUrl || 'http://127.0.0.1:11434')
    if (!canTryOllama && !apiKey) return res.status(503).json({ error: 'Enable Ollama or add an OpenAI API key in Settings' })

    const data = loadData()
    const sources = data.sources || []
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const source = sources.find(s => s && s.id === article.sourceId)
    const userPref = req.userId && source ? getUserSourcePref(data, req.userId, source.id) : null
    const rewrite = article.rewrite || { articleId: article.id, passes: initRewritePasses() }
    if (outputLanguage !== undefined) rewrite.outputLanguage = outputLanguage
    if (customPrompt !== undefined) rewrite.customPrompt = customPrompt ? String(customPrompt).trim() || null : null
    if (tone !== undefined) rewrite.tone = tone || null
    if (targetAudience !== undefined) rewrite.targetAudience = targetAudience || null
    if (customInstruction !== undefined) rewrite.customInstruction = (customInstruction && String(customInstruction).trim()) ? String(customInstruction).trim() : null
    if (targetWordCount !== undefined) rewrite.targetWordCount = (targetWordCount >= 100 && targetWordCount <= 2000) ? parseInt(targetWordCount, 10) : null
    if (!rewrite.usageTotals) rewrite.usageTotals = emptyProviderUsageTotals()
    rewrite.rewriteProviderSetting = cfg.rewriteProvider || 'ollama_first'
    rewrite.ollamaModelLabel = cfg.ollamaModel || 'llama3.2'
    rewrite.openaiModelLabel = cfg.aiModel || 'gpt-4o-mini'
    article.rewrite = rewrite
    article.rewriteStatus = 'RUNNING'
    saveData(data)

    const fullPass = rewrite.passes.find(p => p.id === 'full')
    const fullArticleText = fullPass?.status === 'DONE' ? fullPass.output : ''
    const opts = {
      outputLanguage: rewrite.outputLanguage || source?.defaultOutputLanguage || 'english',
      customPrompt: rewrite.customPrompt ?? userPref?.customPrompt ?? source?.customPrompt ?? getConfig().globalPrompt ?? null,
      headingFormat: headingFormat ?? 'h1',
      subheadingFormat: subheadingFormat ?? 'h2',
      paragraphTag: paragraphTag ?? 'h4',
      tone: rewrite.tone,
      targetAudience: rewrite.targetAudience,
      customInstruction: rewrite.customInstruction,
      targetWordCount: rewrite.targetWordCount,
    }

    for (const passId of ids) {
      const pass = rewrite.passes.find(p => p.id === passId)
      if (!pass) continue
      pass.status = 'RUNNING'
      saveData(data)
      try {
        const runResult = await runPass(apiKey, article, pass, fullArticleText, opts)
        const output = runResult.output
        pass.output = output
        pass.originalOutput = output
        pass.aiProvider = runResult.provider
        pass.aiModel = runResult.model
        pass.tokenUsage = runResult.usage
        addTokensToTotals(rewrite.usageTotals, runResult.provider, runResult.usage)
        pass.status = 'DONE'
      } catch (err) {
        pass.status = 'FAILED'
        pass.output = err.message || 'Failed'
      }
      saveData(data)
    }
    article.rewriteStatus = rewrite.passes.every(p => p.status === 'DONE') ? 'DONE' : 'FAILED'
    rewrite.completedAt = new Date().toISOString()
    if (article.rewriteStatus === 'DONE') {
      ensureArticleApprovalFields(article)
      const { score, reasons, autoApprove } = calculateAutoApproveScore(article, data)
      article.approvalScore = score
      article.approvalReasons = reasons
      if (autoApprove) {
        article.approvalStatus = 'auto_approved'
        article.approvedBy = 'auto'
        article.approvedAt = new Date().toISOString()
      } else {
        article.approvalStatus = 'pending'
      }
    }
    saveData(data)

    if (article.rewriteStatus === 'DONE' && getConfig().autoPublishOnRewriteDone) {
      try {
        const status = getConfig().autoPublishStatus || 'publish'
        await publishArticleToWordPress(article.id, { status })
        console.log('[auto-publish]', article.title?.slice(0, 50), '→ WordPress (' + status + ')')
      } catch (err) {
        console.error('[auto-publish] Failed:', err.message)
      }
    }

    res.json({ data: { ...rewrite, articleId: article.id } })
  } catch (err) {
    console.error('[POST /api/rewrite/:articleId/rerun]', err)
    res.status(500).json({ error: err.message || 'Rerun failed' })
  }
})

app.put('/api/rewrite/:articleId/pass/:passId', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const rewrite = article.rewrite || { articleId: article.id, passes: initRewritePasses() }
    const pass = rewrite.passes.find(p => p.id === req.params.passId)
    if (!pass) return res.status(404).json({ error: 'Pass not found' })
    const { output } = req.body || {}
    if (typeof output === 'string') {
      pass.output = output
      saveData(data)
    }
    res.json({ data: { ...rewrite, articleId: article.id } })
  } catch (err) {
    console.error('[PUT /api/rewrite/:articleId/pass/:passId]', err)
    res.status(500).json({ error: err.message || 'Failed to update pass' })
  }
})

app.get('/api/rewrite/:articleId/versions', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const versions = article.rewriteVersions || []
    res.json({ data: versions })
  } catch (err) {
    console.error('[GET /api/rewrite/:articleId/versions]', err)
    res.status(500).json({ error: err.message || 'Failed to load versions' })
  }
})

app.post('/api/rewrite/:articleId/versions', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const rewrite = article.rewrite
    if (!rewrite || !rewrite.passes || rewrite.passes.length === 0) return res.status(400).json({ error: 'No rewrite to save' })
    const label = (req.body?.label && String(req.body.label).trim()) || `Draft ${(article.rewriteVersions || []).length + 1}`
    if (!article.rewriteVersions) article.rewriteVersions = []
    const version = {
      id: uuidv4(),
      label,
      createdAt: new Date().toISOString(),
      passes: JSON.parse(JSON.stringify(rewrite.passes)),
    }
    article.rewriteVersions.unshift(version)
    article.rewriteVersions = article.rewriteVersions.slice(0, 50)
    saveData(data)
    res.status(201).json({ data: version })
  } catch (err) {
    console.error('[POST /api/rewrite/:articleId/versions]', err)
    res.status(500).json({ error: err.message || 'Failed to save version' })
  }
})

app.post('/api/rewrite/:articleId/versions/:versionId/restore', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const versions = article.rewriteVersions || []
    const version = versions.find(v => v && v.id === req.params.versionId)
    if (!version) return res.status(404).json({ error: 'Version not found' })
    const rewrite = article.rewrite || { articleId: article.id, passes: initRewritePasses() }
    rewrite.passes = JSON.parse(JSON.stringify(version.passes))
    article.rewrite = rewrite
    saveData(data)
    res.json({ data: { ...rewrite, articleId: article.id } })
  } catch (err) {
    console.error('[POST /api/rewrite/:articleId/versions/:versionId/restore]', err)
    res.status(500).json({ error: err.message || 'Failed to restore version' })
  }
})

app.get('/api/rewrite/:articleId/quality', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const rewrite = article.rewrite
    const quality = rewrite?.quality || null
    res.json({ data: quality })
  } catch (err) {
    console.error('[GET /api/rewrite/:articleId/quality]', err)
    res.status(500).json({ error: err.message || 'Failed to get quality' })
  }
})

app.post('/api/rewrite/:articleId/suggest-headlines', async (req, res) => {
  try {
    const cfg = getConfig()
    const apiKey = cfg.openaiApiKey
    const canTryOllama = cfg.rewriteProvider !== 'openai_only' && normalizeOllamaBaseUrl(cfg.ollamaBaseUrl || 'http://127.0.0.1:11434')
    if (!canTryOllama && !apiKey) return res.status(503).json({ error: 'Enable Ollama or add an OpenAI API key in Settings' })
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const content = (article.fullContent || article.description || article.title || '').slice(0, 2000)
    if (!content) return res.status(400).json({ error: 'No content' })
    const prompt = `Generate exactly 3 alternative news headlines for this article. Each headline must be under 65 characters. Output one headline per line, no numbering.\n\n${content}`
    const headlineResult = await callOpenAI(apiKey, prompt, 80)
    const text = headlineResult.text
    const headlines = text.split(/\n/).map(s => s.replace(/^\d+[.)]\s*/, '').trim()).filter(Boolean).slice(0, 3)
    res.json({ data: { headlines } })
  } catch (err) {
    console.error('[POST /api/rewrite/:articleId/suggest-headlines]', err)
    res.status(500).json({ error: err.message || 'Failed to suggest headlines' })
  }
})

app.post('/api/rewrite/:articleId/suggest-keywords', async (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const text = (article.fullContent || article.description || article.title || '').trim()
    if (!text) return res.status(400).json({ error: 'No content' })
    const nlp = (await import('compromise').catch(() => null))?.default
    if (!nlp) return res.status(503).json({ error: 'NLP not available' })
    const doc = nlp(text.slice(0, 15000))
    const nouns = doc.nouns().out('array')
    const terms = doc.terms().out('array')
    const stop = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'be', 'been', 'have', 'has', 'had', 'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'as', 'it', 'this', 'that'])
    const count = {}
    for (const w of [...nouns, ...terms]) {
      const t = w.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim()
      if (t.length < 2 || stop.has(t)) continue
      count[t] = (count[t] || 0) + 1
    }
    const keywords = Object.entries(count)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([k]) => k)
    res.json({ data: { keywords } })
  } catch (err) {
    console.error('[POST /api/rewrite/:articleId/suggest-keywords]', err)
    res.status(500).json({ error: err.message || 'Failed to suggest keywords' })
  }
})

const batchQueue = []
let batchProcessing = false
const BASE_URL = () => `http://localhost:${process.env.PORT || 4500}`

function processBatchQueue() {
  if (batchProcessing || batchQueue.length === 0) return
  const next = batchQueue.find(q => q.status === 'pending')
  if (!next) return
  batchProcessing = true
  next.status = 'running'
  const auth = next.authHeader || ''
  fetch(`${BASE_URL()}/api/rewrite/${next.articleId}/start?wait=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: JSON.stringify(next.opts || {}),
  })
    .then(r => r.json())
    .then(() => {
      next.status = 'done'
      next.completedAt = new Date().toISOString()
    })
    .catch(err => {
      next.status = 'failed'
      next.error = err.message || 'Failed'
      next.completedAt = new Date().toISOString()
    })
    .finally(() => {
      batchProcessing = false
      setImmediate(processBatchQueue)
    })
}

app.post('/api/rewrite/batch/queue', (req, res) => {
  try {
    const { ids, opts } = req.body || {}
    const idList = Array.isArray(ids) ? ids.filter(Boolean) : []
    if (idList.length === 0) return res.status(400).json({ error: 'ids array required' })
    const auth = req.headers?.authorization || ''
    for (const articleId of idList) {
      batchQueue.push({
        id: uuidv4(),
        articleId,
        status: 'pending',
        opts: opts || {},
        authHeader: auth,
        createdAt: new Date().toISOString(),
      })
    }
    setImmediate(processBatchQueue)
    res.json({ data: { queued: idList.length, total: batchQueue.length } })
  } catch (err) {
    console.error('[POST /api/rewrite/batch/queue]', err)
    res.status(500).json({ error: err.message || 'Batch queue failed' })
  }
})

app.get('/api/rewrite/batch/status', (req, res) => {
  try {
    const pending = batchQueue.filter(q => q.status === 'pending').length
    const running = batchQueue.filter(q => q.status === 'running').length
    const done = batchQueue.filter(q => q.status === 'done').length
    const failed = batchQueue.filter(q => q.status === 'failed').length
    res.json({
      data: {
        queue: batchQueue.slice(-100),
        total: batchQueue.length,
        pending,
        running,
        done,
        failed,
      },
    })
  } catch (err) {
    console.error('[GET /api/rewrite/batch/status]', err)
    res.status(500).json({ error: err.message || 'Failed to get batch status' })
  }
})

/** Fetch image from URL and upload to WordPress Media Library. Returns { id, url } or null. */
async function uploadImageFromUrlToWordPress(imageUrl, wpCfg) {
  if (!imageUrl || typeof imageUrl !== 'string' || !imageUrl.startsWith('http')) return null
  const wpUrl = (wpCfg.wordpressUrl || '').trim().replace(/\/$/, '')
  if (!wpUrl) return null
  try {
    const res = await fetchWithRetry(imageUrl, { headers: FETCH_HEADERS }, { maxRetries: 2, timeoutMs: 15000 })
    if (!res.ok) return null
    const contentType = res.headers.get('content-type') || 'image/jpeg'
    const buf = Buffer.from(await res.arrayBuffer())
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg'
    const filename = `article-${Date.now()}.${ext}`
    const headers = {
      ...wpAuthHeaders(wpCfg.wordpressUser, wpCfg.wordpressPassword),
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
    }
    const wpRes = await fetch(`${wpUrl}/wp-json/wp/v2/media`, { method: 'POST', headers, body: buf })
    const json = await wpRes.json()
    if (!wpRes.ok || json.code) return null
    return { id: json.id, url: json.source_url || json.guid?.rendered || '' }
  } catch {
    return null
  }
}

async function publishArticleToWordPress(articleId, opts = {}) {
  let { status = 'draft', categoryId, authorId, tagIds, featuredMediaId, wordpressSiteId, customTitle, seoTitle, seoMetaDesc, scheduleDate } = opts
  const data = loadData()
  const article = (data.articles || []).find(a => a && a.id === articleId)
  if (!article) throw new Error('Article not found')
  const rewrite = article.rewrite
  if (!rewrite || !rewrite.passes.every(p => p.status === 'DONE')) {
    throw new Error('All rewrite passes must be complete before publishing')
  }
  const fullPass = rewrite.passes.find(p => p.id === 'full')
  const fullContent = fullPass?.output || ''
  if (!fullContent) throw new Error('No content to publish')

  const cfg = getConfig()
  const wpCfg = getWpSiteConfig(wordpressSiteId)
  const wpUrl = wpCfg.wordpressUrl
  const wpUser = wpCfg.wordpressUser
  const wpPass = wpCfg.wordpressPassword
  if (!wpUser || !wpPass) {
    throw new Error('WordPress credentials not configured. Add a site in WordPress settings.')
  }

  // Auto-upload featured image from article source if none provided
  if (!featuredMediaId && article.image) {
    const uploaded = await uploadImageFromUrlToWordPress(article.image, wpCfg)
    if (uploaded?.id) featuredMediaId = uploaded.id
  }

  let wpStatus = status === 'publish' ? 'publish' : status === 'schedule' ? 'future' : 'draft'
  const footer = (rewrite.customFooter !== undefined && rewrite.customFooter !== null)
    ? rewrite.customFooter
    : NEWSPIN_FOOTER
  const contentWithFooter = fullContent.trim() + (footer ? '\n\n' + footer : '')
  const mobileTitle = customTitle || rewrite.passes.find(p => p.id === 'char65')?.output || article.title
  const metaDesc = seoMetaDesc || rewrite.passes.find(p => p.id === 'char120')?.output || ''
  const seoTitleFinal = seoTitle || mobileTitle
  const focusKw = rewrite.passes.find(p => p.id === 'keywords')?.output || ''
  const shortNews = rewrite.passes.find(p => p.id === 'shortnews')?.output || ''
  const categories = categoryId ? [parseInt(categoryId, 10)] : []
  const tags = Array.isArray(tagIds) ? tagIds.map(t => parseInt(t, 10)).filter(n => !isNaN(n)) : []
  const meta = {
    metal_post_title_mobile: mobileTitle,
    metal_post_short_description_mobile: metaDesc,
    metal_post_app_description: shortNews,
    metal_yoast_wpseo_focuskw: focusKw,
    metal_yoast_wpseo_metadesc: metaDesc,
    metal_yoast_wpseo_title: seoTitleFinal,
    tags_Input: focusKw,
    // Alternate meta keys for themes/ACF that use different names
    post_title_mobile: mobileTitle,
    post_short_description_mobile: metaDesc,
    post_app_description: shortNews,
    newspin_app_description: shortNews,
    _post_title_mobile: mobileTitle,
    _post_short_description_mobile: metaDesc,
    _post_app_description: shortNews,
    _yoast_wpseo_title: seoTitleFinal,
    _yoast_wpseo_metadesc: metaDesc,
  }
  for (const f of cfg.wpCustomFields || []) {
    if (f.key) meta[f.key] = f.value
  }
  const body = {
    title: mobileTitle,
    content: contentWithFooter,
    excerpt: shortNews,
    status: wpStatus,
    categories,
    tags,
    author: authorId ? parseInt(authorId, 10) : undefined,
    ...(featuredMediaId ? { featured_media: parseInt(String(featuredMediaId), 10) } : {}),
    meta,
  }
  if (wpStatus === 'future') {
    const d = scheduleDate ? new Date(scheduleDate) : new Date()
    if (!scheduleDate) d.setHours(d.getHours() + 1)
    body.date = d.toISOString()
  }

  const headers = wpAuthHeaders(wpUser, wpPass)
  const siteId = wordpressSiteId || (cfg.wordpressSites?.[0]?.id) || 'default'
  const wpPostId = (article.wpPublishes && article.wpPublishes[siteId]) || article.wpPostId
  let postJson
  if (wpPostId) {
    const putRes = await fetch(`${wpUrl}/wp-json/wp/v2/posts/${wpPostId}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    })
    postJson = await putRes.json()
  } else {
    const postRes = await fetch(`${wpUrl}/wp-json/wp/v2/posts`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    postJson = await postRes.json()
  }
  const resolvedSiteId = wordpressSiteId || (cfg.wordpressSites?.[0]?.id) || 'default'
  const wpSiteLabel = (cfg.wordpressSites || []).find(s => s.id === resolvedSiteId)?.label || resolvedSiteId

  // Record publish attempt in history
  if (!article.wpPublishHistory) article.wpPublishHistory = []
  const historyEntry = {
    id: uuidv4(),
    siteId: resolvedSiteId,
    siteLabel: wpSiteLabel,
    siteUrl: wpUrl,
    attemptedAt: new Date().toISOString(),
    status: 'pending',
    postId: null,
    postUrl: null,
    title: mobileTitle,
    error: null,
  }

  if (postJson.code) {
    historyEntry.status = 'failed'
    historyEntry.error = postJson.message || 'WordPress publish failed'
    article.wpPublishHistory.unshift(historyEntry)
    article.wpPublishHistory = article.wpPublishHistory.slice(0, 50)
    saveData(data)
    throw new Error(postJson.message || 'WordPress publish failed')
  }

  if (postJson.id) {
    article.wpPublishes = article.wpPublishes || {}
    article.wpPublishes[resolvedSiteId] = postJson.id
    article.wpPostId = postJson.id
    article.wpPostUrl = postJson.link || null
    article.status = 'EXPORTED'
    historyEntry.status = wpStatus === 'future' ? 'scheduled' : wpStatus === 'publish' ? 'published' : 'draft'
    historyEntry.postId = postJson.id
    historyEntry.postUrl = postJson.link || null
    historyEntry.publishedAt = new Date().toISOString()
    article.wpPublishHistory.unshift(historyEntry)
    article.wpPublishHistory = article.wpPublishHistory.slice(0, 50)
    saveData(data)
  }
  return { ...postJson, _siteId: resolvedSiteId, _siteLabel: wpSiteLabel }
}

async function wpFetch(path, cfg) {
  const wpUrl = (cfg.wordpressUrl || '').trim().replace(/\/$/, '')
  const headers = wpAuthHeaders(cfg.wordpressUser, cfg.wordpressPassword)
  const [pathPart, qs = ''] = path.split('?')
  const urls = [
    `${wpUrl}/wp-json${path}`,
    `${wpUrl}/?rest_route=${pathPart}${qs ? '&' + qs : ''}`,
  ]
  let lastErr = null
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers })
      const ct = res.headers.get('content-type') || ''
      const isJson = ct.includes('application/json')
      const body = isJson ? await res.json() : await res.text()
      if (res.ok) {
        if (Array.isArray(body)) return body
        if (body && body.code) throw new Error(body.message || body.code)
        return body
      }
      if (typeof body === 'object' && body?.message) lastErr = new Error(body.message)
      else lastErr = new Error(`WordPress returned ${res.status}`)
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e))
    }
  }
  throw lastErr || new Error('Could not reach WordPress REST API')
}

app.get('/api/settings/wordpress/categories', async (req, res) => {
  try {
    const cfg = getWpSiteConfig(req.query.siteId)
    if (!cfg.wordpressUser || !cfg.wordpressPassword) {
      return res.status(400).json({ error: 'WordPress not configured' })
    }
    const data = await wpFetch('/wp/v2/categories?per_page=100&orderby=name&order=asc', cfg)
    if (!Array.isArray(data)) {
      return res.status(400).json({ error: 'Could not fetch categories. Check REST API is enabled.' })
    }
    res.json({ data: data.map(c => ({ id: c.id, name: c.name, parent: c.parent })) })
  } catch (err) {
    console.error('[GET /api/settings/wordpress/categories]', err)
    res.status(500).json({ error: err.message || 'Failed to fetch categories' })
  }
})

app.get('/api/settings/wordpress/tags', async (req, res) => {
  try {
    const cfg = getWpSiteConfig(req.query.siteId)
    if (!cfg.wordpressUser || !cfg.wordpressPassword) {
      return res.status(400).json({ error: 'WordPress not configured' })
    }
    const data = await wpFetch('/wp/v2/tags?per_page=100', cfg)
    if (!Array.isArray(data)) {
      return res.status(400).json({ error: 'Could not fetch tags' })
    }
    res.json({ data: data.map(t => ({ id: t.id, name: t.name })) })
  } catch (err) {
    console.error('[GET /api/settings/wordpress/tags]', err)
    res.status(500).json({ error: err.message || 'Failed to fetch tags' })
  }
})

app.get('/api/settings/wordpress/users', async (req, res) => {
  try {
    const cfg = getWpSiteConfig(req.query.siteId)
    if (!cfg.wordpressUser || !cfg.wordpressPassword) {
      return res.status(400).json({ error: 'WordPress not configured' })
    }
    // Try /users first (full list for admins). Fall back to /me if non-admin.
    let data = null
    try {
      const list = await wpFetch('/wp/v2/users?per_page=100', cfg)
      if (Array.isArray(list)) data = list
    } catch {}
    if (!data) {
      try {
        const me = await wpFetch('/wp/v2/users/me', cfg)
        if (me && me.id) data = [me]
      } catch {}
    }
    if (!data || data.length === 0) {
      return res.status(400).json({ error: 'Could not fetch users. Use an Application Password (not your login password): WordPress → Users → Profile → Application Passwords → create one.' })
    }
    res.json({ data: data.map(u => ({ id: u.id, name: u.name, slug: u.slug })) })
  } catch (err) {
    console.error('[GET /api/settings/wordpress/users]', err)
    res.status(500).json({ error: err.message || 'Failed to fetch users' })
  }
})

/** Upload image to WordPress Media Library. Accepts raw binary body; filename + siteId as query params. */
app.post('/api/settings/wordpress/media', express.raw({ type: '*/*', limit: '12mb' }), async (req, res) => {
  try {
    const cfg = getWpSiteConfig(req.query.siteId)
    if (!cfg.wordpressUser || !cfg.wordpressPassword) {
      return res.status(400).json({ error: 'WordPress credentials not configured' })
    }
    const wpUrl = (cfg.wordpressUrl || '').trim().replace(/\/$/, '')
    if (!wpUrl) return res.status(400).json({ error: 'WordPress URL not configured' })

    const filename = String(req.query.filename || 'image.webp').replace(/[^a-zA-Z0-9._-]/g, '_')
    const contentType = req.headers['content-type'] || 'image/webp'
    const headers = {
      ...wpAuthHeaders(cfg.wordpressUser, cfg.wordpressPassword),
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
    }

    const wpRes = await fetch(`${wpUrl}/wp-json/wp/v2/media`, {
      method: 'POST',
      headers,
      body: req.body,
    })
    const json = await wpRes.json()
    if (!wpRes.ok || json.code) {
      throw new Error(json.message || `WordPress media upload failed (${wpRes.status})`)
    }
    res.json({ data: { id: json.id, url: json.source_url || json.guid?.rendered || '', filename } })
  } catch (err) {
    console.error('[POST /api/settings/wordpress/media]', err)
    res.status(500).json({ error: err.message || 'Media upload failed' })
  }
})

/** Upload article's source image to WordPress Media. Returns { id, url } for use as featured image. */
app.post('/api/publish/:articleId/upload-source-image', async (req, res) => {
  try {
    const { wordpressSiteId } = req.body || {}
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article || !article.image) {
      return res.status(400).json({ error: 'Article has no source image' })
    }
    const wpCfg = getWpSiteConfig(wordpressSiteId)
    const uploaded = await uploadImageFromUrlToWordPress(article.image, wpCfg)
    if (!uploaded) {
      return res.status(500).json({ error: 'Could not fetch or upload source image' })
    }
    res.json({ data: { id: uploaded.id, url: uploaded.url } })
  } catch (err) {
    console.error('[POST /api/publish/:articleId/upload-source-image]', err)
    res.status(500).json({ error: err.message || 'Upload failed' })
  }
})

app.post('/api/publish/:articleId/wordpress', async (req, res) => {
  try {
    const { status = 'draft', categoryId, authorId, tagIds, featuredMediaId, wordpressSiteId, customTitle, seoTitle, seoMetaDesc, scheduleDate } = req.body || {}
    const result = await publishArticleToWordPress(req.params.articleId, { status, categoryId, authorId, tagIds, featuredMediaId, wordpressSiteId, customTitle, seoTitle, seoMetaDesc, scheduleDate })
    res.json({ data: { ...result, success: true } })
  } catch (err) {
    console.error('[POST /api/publish/:articleId/wordpress]', err)
    res.status(500).json({ error: err.message || 'Publish failed' })
  }
})

app.get('/api/publish/:articleId/history', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    res.json({ data: article.wpPublishHistory || [] })
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to fetch history' })
  }
})

app.post('/api/publish/:articleId/unpublish', async (req, res) => {
  try {
    const { wordpressSiteId } = req.body || {}
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const cfg = getConfig()
    const resolvedSiteId = wordpressSiteId || (cfg.wordpressSites?.[0]?.id) || 'default'
    const wpPostId = (article.wpPublishes?.[resolvedSiteId]) || article.wpPostId
    if (!wpPostId) return res.status(400).json({ error: 'No WordPress post found to unpublish' })
    const wpCfg = getWpSiteConfig(resolvedSiteId)
    const wpUrl = (wpCfg.wordpressUrl || '').trim().replace(/\/$/, '')
    const headers = wpAuthHeaders(wpCfg.wordpressUser, wpCfg.wordpressPassword)
    headers['Content-Type'] = 'application/json'
    const delRes = await fetch(`${wpUrl}/wp-json/wp/v2/posts/${wpPostId}`, {
      method: 'DELETE',
      headers,
    })
    if (!delRes.ok) {
      const j = await delRes.json().catch(() => ({}))
      if (j.code !== 'rest_already_trashed') {
        throw new Error(j.message || `WordPress returned ${delRes.status}`)
      }
    }
    if (article.wpPublishes) delete article.wpPublishes[resolvedSiteId]
    if (article.wpPostId === wpPostId) {
      article.wpPostId = null
      article.wpPostUrl = null
    }
    article.status = 'APPROVED'
    if (!article.wpPublishHistory) article.wpPublishHistory = []
    article.wpPublishHistory.unshift({
      id: uuidv4(), siteId: resolvedSiteId,
      siteLabel: (cfg.wordpressSites || []).find(s => s.id === resolvedSiteId)?.label || resolvedSiteId,
      attemptedAt: new Date().toISOString(), status: 'unpublished', postId: wpPostId,
      postUrl: null, title: article.title, error: null,
    })
    saveData(data)
    res.json({ data: { success: true } })
  } catch (err) {
    console.error('[POST /api/publish/:articleId/unpublish]', err)
    res.status(500).json({ error: err.message || 'Unpublish failed' })
  }
})

app.get('/api/publish/:articleId/wp-status', async (req, res) => {
  try {
    const { siteId } = req.query
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.articleId)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    const cfg = getConfig()
    const resolvedSiteId = siteId || (cfg.wordpressSites?.[0]?.id) || 'default'
    const wpPostId = (article.wpPublishes?.[resolvedSiteId]) || article.wpPostId
    if (!wpPostId) return res.json({ data: { published: false } })
    const wpCfg = getWpSiteConfig(resolvedSiteId)
    const wpUrl = (wpCfg.wordpressUrl || '').trim().replace(/\/$/, '')
    const headers = wpAuthHeaders(wpCfg.wordpressUser, wpCfg.wordpressPassword)
    const postRes = await fetch(`${wpUrl}/wp-json/wp/v2/posts/${wpPostId}?context=edit`, { headers })
    const post = await postRes.json()
    res.json({ data: { published: true, postId: wpPostId, status: post.status, link: post.link, title: post.title?.rendered } })
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to check status' })
  }
})

// ============ APPROVAL / AUTO-APPROVE ============

app.post('/api/articles/:id/auto-review', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    ensureArticleApprovalFields(article)
    const { score, reasons, autoApprove } = calculateAutoApproveScore(article, data)
    article.approvalScore = score
    article.approvalReasons = reasons
    if (autoApprove) {
      article.approvalStatus = 'auto_approved'
      article.approvedBy = 'auto'
      article.approvedAt = new Date().toISOString()
    } else {
      article.approvalStatus = 'pending'
    }
    saveData(data)
    res.json({ data: { score, reasons, autoApprove, approvalStatus: article.approvalStatus } })
  } catch (err) {
    console.error('[POST /api/articles/:id/auto-review]', err)
    res.status(500).json({ error: err.message || 'Auto-review failed' })
  }
})

app.post('/api/articles/:id/approve', (req, res) => {
  try {
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    article.approvalStatus = 'human_approved'
    article.approvedBy = req.userId || 'user'
    article.approvedAt = new Date().toISOString()
    article.rejectedReason = null
    saveData(data)
    res.json({ data: { id: article.id, approvalStatus: 'human_approved' } })
  } catch (err) {
    console.error('[POST /api/articles/:id/approve]', err)
    res.status(500).json({ error: err.message || 'Approve failed' })
  }
})

app.post('/api/articles/:id/reject', (req, res) => {
  try {
    const { reason } = req.body || {}
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    article.approvalStatus = 'rejected'
    article.approvedBy = null
    article.approvedAt = null
    article.rejectedReason = typeof reason === 'string' ? reason : (reason?.value || reason?.notes || 'Rejected')
    saveData(data)
    res.json({ data: { id: article.id, approvalStatus: 'rejected' } })
  } catch (err) {
    console.error('[POST /api/articles/:id/reject]', err)
    res.status(500).json({ error: err.message || 'Reject failed' })
  }
})

app.post('/api/articles/:id/edit', (req, res) => {
  try {
    const { rewritten } = req.body || {}
    const data = loadData()
    const article = (data.articles || []).find(a => a && a.id === req.params.id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    if (!article.rewrite || !article.rewrite.passes) return res.status(400).json({ error: 'No rewrite to edit' })
    if (rewritten && typeof rewritten === 'object') {
      for (const pass of article.rewrite.passes) {
        if (rewritten[pass.id] !== undefined) {
          pass.output = String(rewritten[pass.id])
        }
      }
    }
    article.approvalStatus = 'human_approved'
    article.approvedBy = req.userId || 'user'
    article.approvedAt = new Date().toISOString()
    article.rejectedReason = null
    saveData(data)
    res.json({ data: { id: article.id, approvalStatus: 'human_approved' } })
  } catch (err) {
    console.error('[POST /api/articles/:id/edit]', err)
    res.status(500).json({ error: err.message || 'Edit failed' })
  }
})

app.get('/api/articles/pending', (req, res) => {
  try {
    const data = loadData()
    const sources = data.sources || []
    let articles = (data.articles || []).filter(a => {
      if (!a || a.approvalStatus !== 'pending') return false
      if (!a.rewrite || !a.rewrite.passes?.every(p => p.status === 'DONE')) return false
      return true
    })
    articles = articles.map(a => {
      const src = sources.find(s => s && s.id === a.sourceId)
      return { ...a, sourceName: src?.name || a.source?.name || 'Unknown' }
    })
    articles.sort((x, y) => new Date(y.rewrite?.completedAt || y.createdAt) - new Date(x.rewrite?.completedAt || x.createdAt))
    res.json({ data: { items: articles } })
  } catch (err) {
    console.error('[GET /api/articles/pending]', err)
    res.status(500).json({ error: err.message || 'Failed to load pending' })
  }
})

app.get('/api/articles/approval-stats', (req, res) => {
  try {
    const data = loadData()
    const articles = data.articles || []
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    const isToday = (d) => d && new Date(d) >= todayStart
    const pending = articles.filter(a => a.approvalStatus === 'pending').length
    const autoApprovedToday = articles.filter(a => a.approvalStatus === 'auto_approved' && isToday(a.approvedAt)).length
    const humanReviewed = articles.filter(a => a.approvalStatus === 'human_approved').length
    const rejected = articles.filter(a => a.approvalStatus === 'rejected').length
    const published = articles.filter(a => a.status === 'EXPORTED').length
    const autoTotal = articles.filter(a => a.approvalStatus === 'auto_approved').length
    const manualTotal = articles.filter(a => a.approvalStatus === 'human_approved').length
    const autoRate = (autoTotal + manualTotal) > 0 ? Math.round((autoTotal / (autoTotal + manualTotal)) * 100) : 0
    res.json({
      data: { pending, autoApprovedToday, humanReviewed, rejected, published, autoRate },
    })
  } catch (err) {
    console.error('[GET /api/articles/approval-stats]', err)
    res.status(500).json({ error: err.message || 'Failed to load stats' })
  }
})

app.get('/api/settings/auto-approve', (req, res) => {
  try {
    res.json({ data: getAutoApproveConfig() })
  } catch (err) {
    console.error('[GET /api/settings/auto-approve]', err)
    res.status(500).json({ error: err.message || 'Failed to load settings' })
  }
})

app.post('/api/settings/auto-approve', (req, res) => {
  try {
    const { enabled, threshold, trustedSources, blockedKeywords, publishDelay, notifyOnReject } = req.body || {}
    const data = loadData()
    data.settings = data.settings || {}
    data.settings.autoApprove = data.settings.autoApprove || {}
    const s = data.settings.autoApprove
    if (enabled !== undefined) s.enabled = !!enabled
    if (threshold !== undefined) s.threshold = Math.min(100, Math.max(0, parseInt(threshold, 10) || 80))
    if (trustedSources !== undefined) s.trustedSources = Array.isArray(trustedSources) ? trustedSources : []
    if (blockedKeywords !== undefined) s.blockedKeywords = Array.isArray(blockedKeywords) ? blockedKeywords : []
    if (publishDelay !== undefined) s.publishDelay = parseInt(publishDelay, 10) || 0
    if (notifyOnReject !== undefined) s.notifyOnReject = !!notifyOnReject
    saveData(data)
    res.json({ data: getAutoApproveConfig() })
  } catch (err) {
    console.error('[POST /api/settings/auto-approve]', err)
    res.status(500).json({ error: err.message || 'Failed to save settings' })
  }
})

// ============ GLOBAL ERROR HANDLER ============

app.use((err, req, res, next) => {
  console.error('[500]', req.method, req.path, err.message)
  console.error(err.stack)
  res.status(500).json({ error: err.message || 'Internal server error' })
})

// ============ CRON SCHEDULER ============

const cronJobs = new Map()

/** Map preset fetch interval to cron expression. */
function cronFromFetchInterval(interval) {
  const s = (interval || '').trim().toLowerCase()
  if (s === '15m') return '*/15 * * * *'
  if (s === '1h') return '0 * * * *'
  if (s === '6h') return '0 */6 * * *'
  if (s === '12h') return '0 */12 * * *'
  if (s === '24h') return '0 0 * * *'
  return ''
}

function refreshCronJobs() {
  for (const task of cronJobs.values()) task.stop()
  cronJobs.clear()
  const data = loadData()
  const base = `http://localhost:${process.env.PORT || 4500}`
  const internalKey = process.env.INTERNAL_TRIGGER_KEY || 'contentflow-internal-cron-dev'
  const triggerHeaders = { 'X-Internal-Trigger-Key': internalKey }
  for (const source of data.sources || []) {
    if (!isSourceActiveForCron(source, data)) continue
    const schedule = (source.cronSchedule || '').trim() || cronFromFetchInterval(source.fetchInterval || '')
    if (!schedule) continue
    if (!cron.validate(schedule)) {
      console.warn(`[cron] Invalid schedule for source ${source.name} (${source.id}): ${schedule}`)
      continue
    }
    const task = cron.schedule(schedule, async () => {
      try {
        const res = await fetch(`${base}/api/sources/${source.id}/trigger`, { method: 'POST', headers: triggerHeaders })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) {
          console.error(`[cron] ${source.name}: HTTP ${res.status}`, json.error || json)
          return
        }
        if (json.data?.scraped > 0) {
          console.log(`[cron] ${source.name}: scraped ${json.data.scraped} articles`)
        }
      } catch (err) {
        console.error(`[cron] ${source.name} trigger failed:`, err.message)
      }
    })
    cronJobs.set(source.id, task)
  }
  console.log(`[cron] Scheduled ${cronJobs.size} source(s)`)
}

// ============ AUTO-REJECT: PENDING_REVIEW articles older than 24 h ============

function runPendingAutoReject() {
  try {
    const data = loadData()
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000)
    let rejected = 0
    for (const a of data.articles || []) {
      if (!a || a.status !== 'PENDING_REVIEW') continue
      const created = a.createdAt ? new Date(a.createdAt) : null
      if (!created || created >= cutoff) continue
      a.status = 'REJECTED'
      if (!a.rejectedReason) a.rejectedReason = 'Auto-rejected: pending more than 24 hours since fetch'
      rejected++
    }
    if (rejected > 0) {
      saveData(data)
      console.log(`[cleanup] Auto-rejected ${rejected} PENDING_REVIEW article(s) older than 24 h`)
    }
  } catch (err) {
    console.error('[cleanup] Pending auto-reject failed:', err.message)
  }
}

// Run every hour
cron.schedule('0 * * * *', runPendingAutoReject)

// ============ AUTO-CLEANUP: delete scrape logs older than configured retention ============

function runLogCleanup() {
  try {
    const hours = getConfig().logRetentionHours || 72
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000)
    const data = loadData()
    const before = (data.scrapeLogs || []).length
    data.scrapeLogs = (data.scrapeLogs || []).filter(log => {
      if (!log || !log.at) return false
      const at = new Date(log.at)
      return at >= cutoff
    })
    const deleted = before - data.scrapeLogs.length
    if (deleted > 0) {
      saveData(data)
      console.log(`[cleanup] Removed ${deleted} scrape log(s) older than ${hours} h`)
    }
  } catch (err) {
    console.error('[cleanup] Log cleanup failed:', err.message)
  }
}

// Run log cleanup every 6 hours
cron.schedule('0 */6 * * *', runLogCleanup)

// ============ WEBSITE ARTICLES ============

function generateSlug(title) {
  if (!title || typeof title !== 'string') return uuidv4().slice(0, 8)
  return title
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || uuidv4().slice(0, 8)
}

function getRewriteOutput(article, passId) {
  const pass = article?.rewrite?.passes?.find(p => p && p.id === passId)
  return pass?.output || ''
}

function ensureUniqueSlug(slug, articles, excludeId) {
  let s = slug
  let n = 1
  while (articles.some(a => a.slug === s && a.id !== excludeId)) {
    s = `${slug}-${n++}`
  }
  return s
}

/** Match nav category slug to stored website article categories (aliases + compound slugs like world-news). */
function websiteArticleMatchesCategory(storedCategory, requestedSlug) {
  const reqRaw = String(requestedSlug ?? '').trim()
  if (!reqRaw || reqRaw === 'undefined') return true
  const req = reqRaw.toLowerCase()
  const cat = String(storedCategory || '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/_+/g, '-')
  const groups = {
    politics: ['politics', 'political', 'government', 'govt'],
    business: ['business', 'economy', 'finance', 'markets', 'market'],
    sports: ['sports', 'sport'],
    technology: ['technology', 'tech', 'science', 'gadgets', 'it'],
    entertainment: ['entertainment', 'movie', 'movies', 'bollywood', 'hollywood', 'music'],
    world: ['world', 'international', 'global', 'foreign'],
  }
  const keys = groups[req] || [req]
  return keys.some((g) => cat === g || cat.startsWith(`${g}-`))
}

// Get all published website articles
app.get('/api/website/articles', (req, res) => {
  try {
    const data = loadData()
    const articles = (data.websiteArticles || []).filter(a => a && a.status === 'published')
    const { category, language, limit = '20', page = '1', sort = 'latest' } = req.query
    let list = [...articles]
    if (category) list = list.filter(a => websiteArticleMatchesCategory(a.category, category))
    if (language) list = list.filter(a => (a.language || 'english') === language)
    if (sort === 'trending') list.sort((a, b) => (b.views || 0) - (a.views || 0))
    else list.sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0))
    const total = list.length
    const lim = Math.min(100, parseInt(limit, 10) || 20)
    const pg = Math.max(1, parseInt(page, 10) || 1)
    const start = (pg - 1) * lim
    list = list.slice(start, start + lim)
    res.json({ articles: list, total })
  } catch (err) {
    console.error('[GET /api/website/articles]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// Get single article by slug
app.get('/api/website/articles/:slug', (req, res) => {
  try {
    const data = loadData()
    const articles = (data.websiteArticles || []).filter(a => a && a.status === 'published')
    const article = articles.find(a => a.slug === req.params.slug)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    res.json(article)
  } catch (err) {
    console.error('[GET /api/website/articles/:slug]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// Track article view (for trending)
app.post('/api/website/articles/:slug/view', (req, res) => {
  try {
    const data = loadData()
    const articles = data.websiteArticles || []
    const article = articles.find(a => a && a.slug === req.params.slug)
    if (article) {
      article.views = (article.views || 0) + 1
      article.updatedAt = new Date().toISOString()
      saveData(data)
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[POST /api/website/articles/:slug/view]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// Search articles
app.get('/api/website/articles/search', (req, res) => {
  try {
    const data = loadData()
    const articles = (data.websiteArticles || []).filter(a => a && a.status === 'published')
    const q = (req.query.q || '').toLowerCase().trim()
    if (!q) return res.json({ articles: [] })
    const list = articles.filter(a => {
      const title = (a.seoTitle || a.title || '').toLowerCase()
      const content = (a.content || a.excerpt || '').toLowerCase()
      const tags = (a.tags || []).join(' ').toLowerCase()
      return title.includes(q) || content.includes(q) || tags.includes(q)
    })
    list.sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0))
    res.json({ articles: list, total: list.length })
  } catch (err) {
    console.error('[GET /api/website/articles/search]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// Get trending
app.get('/api/website/articles/trending', (req, res) => {
  try {
    const data = loadData()
    const articles = (data.websiteArticles || []).filter(a => a && a.status === 'published')
    const list = [...articles].sort((a, b) => (b.views || 0) - (a.views || 0)).slice(0, 10)
    res.json({ articles: list })
  } catch (err) {
    console.error('[GET /api/website/articles/trending]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// Get breaking (latest 10)
app.get('/api/website/articles/breaking', (req, res) => {
  try {
    const data = loadData()
    const articles = (data.websiteArticles || []).filter(a => a && a.status === 'published')
    const list = [...articles].sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0)).slice(0, 10)
    res.json({ articles: list })
  } catch (err) {
    console.error('[GET /api/website/articles/breaking]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

function firstFeaturedImageUrlFromArticleHtml(source, fullHtml) {
  const tryHtml = [fullHtml, source.rewrittenContent, source.fullContent].filter(Boolean)
  for (const html of tryHtml) {
    const m = String(html).match(/<img[^>]+(?:src|data-src)=["']([^"']+)["'][^>]*>/i)
    if (!m?.[1]) continue
    let u = m[1].trim()
    if (u.startsWith('//')) u = 'https:' + u
    if (u.startsWith('http://') || u.startsWith('https://')) return u
  }
  return null
}

// Publish from CSR Studio
app.post('/api/website/publish', async (req, res) => {
  try {
    const { articleId, overrides = {} } = req.body || {}
    const data = loadData()
    const source = (data.articles || []).find(a => a && a.id === articleId)
    if (!source) return res.status(404).json({ error: 'Article not found' })

    const full = getRewriteOutput(source, 'full')
    const short = getRewriteOutput(source, 'shortnews')
    const char120 = getRewriteOutput(source, 'char120')
    const char65 = getRewriteOutput(source, 'char65')
    const keywords = getRewriteOutput(source, 'keywords')
    const tags = keywords ? keywords.split(/[,;]/).map(s => s.trim()).filter(Boolean) : []

    const src = (data.sources || []).find(s => s && s.id === source.sourceId)
    const cat = overrides.category || src?.category || source.source?.category || source.category || 'general'

    const baseTitle = overrides.title || char65 || source.title || 'Untitled'
    const slug = ensureUniqueSlug(
      generateSlug(baseTitle),
      data.websiteArticles || [],
      null
    )

    // Auto-fetch and save featured image for adtech website (avoids hotlinking, ensures persistence)
    let featuredImage = overrides.featuredImage || source.image || firstFeaturedImageUrlFromArticleHtml(source, full) || null
    if (featuredImage && featuredImage.startsWith('http')) {
      const savedUrl = await fetchAndSaveImageForWebsite(featuredImage)
      if (savedUrl) featuredImage = savedUrl
    }

    const websiteArticle = {
      id: uuidv4(),
      slug,
      title: source.title || 'Untitled',
      seoTitle: overrides.title || char65 || source.title,
      seoDescription: char120,
      content: full,
      excerpt: short,
      featuredImage,
      category: String(cat).toLowerCase().replace(/\s+/g, '-'),
      tags,
      language: source.rewrite?.outputLanguage || source.language || 'english',
      source: source.source?.name || source.siteName || 'Unknown',
      sourceUrl: source.url || '',
      originalArticleId: source.id,
      status: 'published',
      publishedAt: new Date().toISOString(),
      scheduledAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      views: 0,
    }

    data.websiteArticles = data.websiteArticles || []
    data.websiteArticles.push(websiteArticle)

    source.publishedToWebsite = true
    source.websiteArticleId = websiteArticle.id
    source.websiteSlug = websiteArticle.slug

    saveData(data)
    res.json({ success: true, article: websiteArticle })
  } catch (err) {
    console.error('[POST /api/website/publish]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// ============ WEBSITE CMS ============

function getAllWebsiteArticles(data) {
  return [...(data.websiteArticles || []), ...(data.websiteDrafts || [])]
}

app.get('/api/website/cms/articles', (req, res) => {
  try {
    const data = loadData()
    const all = getAllWebsiteArticles(data)
    const { status, category, language } = req.query
    let list = all
    if (status) list = list.filter(a => a.status === status)
    if (category) list = list.filter(a => websiteArticleMatchesCategory(a.category, category))
    if (language) list = list.filter(a => (a.language || 'english') === language)
    const sortTs = x => {
      const t = Date.parse(String(x?.updatedAt || x?.createdAt || 0))
      return Number.isFinite(t) ? t : 0
    }
    list.sort((a, b) => sortTs(b) - sortTs(a))
    res.json({ articles: list, total: list.length })
  } catch (err) {
    console.error('[GET /api/website/cms/articles]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.post('/api/website/cms/articles', (req, res) => {
  try {
    const body = req.body || {}
    const data = loadData()
    const slug = ensureUniqueSlug(
      generateSlug(body.seoTitle || body.title || 'untitled'),
      getAllWebsiteArticles(data),
      null
    )
    const article = {
      id: uuidv4(),
      slug,
      title: body.title || 'Untitled',
      seoTitle: body.seoTitle || body.title,
      seoDescription: body.seoDescription || '',
      content: body.content || '',
      excerpt: body.excerpt || '',
      featuredImage: body.featuredImage || null,
      category: (body.category || 'general').toLowerCase().replace(/\s+/g, '-'),
      tags: Array.isArray(body.tags) ? body.tags : [],
      language: body.language || 'english',
      source: body.source || '',
      sourceUrl: body.sourceUrl || '',
      originalArticleId: null,
      status: body.status || 'draft',
      publishedAt: body.status === 'published' ? new Date().toISOString() : null,
      scheduledAt: body.scheduledAt || null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      views: 0,
    }
    if (article.status === 'draft') {
      data.websiteDrafts = data.websiteDrafts || []
      data.websiteDrafts.push(article)
    } else {
      data.websiteArticles = data.websiteArticles || []
      data.websiteArticles.push(article)
    }
    saveData(data)
    res.json({ success: true, article })
  } catch (err) {
    console.error('[POST /api/website/cms/articles]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.get('/api/website/cms/articles/:id', (req, res) => {
  try {
    const data = loadData()
    const id = req.params.id
    const all = getAllWebsiteArticles(data)
    const article = all.find(a => a.id === id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    res.json({ success: true, article })
  } catch (err) {
    console.error('[GET /api/website/cms/articles/:id]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.put('/api/website/cms/articles/:id', (req, res) => {
  try {
    const data = loadData()
    const id = req.params.id
    const body = req.body || {}
    const inArticles = (data.websiteArticles || []).findIndex(a => a.id === id)
    const inDrafts = (data.websiteDrafts || []).findIndex(a => a.id === id)
    const arr = inArticles >= 0 ? data.websiteArticles : data.websiteDrafts
    const idx = inArticles >= 0 ? inArticles : inDrafts
    if (idx < 0) return res.status(404).json({ error: 'Article not found' })
    const article = arr[idx]
    if (body.seoTitle !== undefined) article.seoTitle = body.seoTitle
    if (body.seoDescription !== undefined) article.seoDescription = body.seoDescription
    if (body.content !== undefined) article.content = body.content
    if (body.excerpt !== undefined) article.excerpt = body.excerpt
    if (body.featuredImage !== undefined) article.featuredImage = body.featuredImage
    if (body.category !== undefined) article.category = String(body.category).toLowerCase().replace(/\s+/g, '-')
    if (body.tags !== undefined) article.tags = Array.isArray(body.tags) ? body.tags : []
    if (body.language !== undefined) article.language = body.language
    if (body.status !== undefined) article.status = body.status
    article.updatedAt = new Date().toISOString()
    if (body.slug !== undefined) article.slug = ensureUniqueSlug(body.slug, getAllWebsiteArticles(data), id)
    saveData(data)
    res.json({ success: true, article })
  } catch (err) {
    console.error('[PUT /api/website/cms/articles/:id]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.delete('/api/website/cms/articles/:id', (req, res) => {
  try {
    const data = loadData()
    const id = req.params.id
    data.websiteArticles = (data.websiteArticles || []).filter(a => a.id !== id)
    data.websiteDrafts = (data.websiteDrafts || []).filter(a => a.id !== id)
    saveData(data)
    res.json({ success: true })
  } catch (err) {
    console.error('[DELETE /api/website/cms/articles/:id]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.post('/api/website/cms/articles/:id/publish', (req, res) => {
  try {
    const data = loadData()
    const id = req.params.id
    const draftIdx = (data.websiteDrafts || []).findIndex(a => a.id === id)
    if (draftIdx < 0) return res.status(404).json({ error: 'Draft not found' })
    const article = data.websiteDrafts.splice(draftIdx, 1)[0]
    article.status = 'published'
    article.publishedAt = new Date().toISOString()
    article.updatedAt = article.publishedAt
    data.websiteArticles = data.websiteArticles || []
    data.websiteArticles.push(article)
    saveData(data)
    res.json({ success: true, article })
  } catch (err) {
    console.error('[POST /api/website/cms/articles/:id/publish]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.post('/api/website/cms/articles/:id/unpublish', (req, res) => {
  try {
    const data = loadData()
    const id = req.params.id
    const artIdx = (data.websiteArticles || []).findIndex(a => a.id === id)
    if (artIdx < 0) return res.status(404).json({ error: 'Article not found' })
    const article = data.websiteArticles.splice(artIdx, 1)[0]
    article.status = 'unpublished'
    article.updatedAt = new Date().toISOString()
    data.websiteDrafts = data.websiteDrafts || []
    data.websiteDrafts.push(article)
    saveData(data)
    res.json({ success: true, article })
  } catch (err) {
    console.error('[POST /api/website/cms/articles/:id/unpublish]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.post('/api/website/cms/articles/:id/schedule', (req, res) => {
  try {
    const data = loadData()
    const id = req.params.id
    const { publishAt } = req.body || {}
    const all = getAllWebsiteArticles(data)
    const article = all.find(a => a.id === id)
    if (!article) return res.status(404).json({ error: 'Article not found' })
    article.scheduledAt = publishAt || null
    article.status = 'scheduled'
    article.updatedAt = new Date().toISOString()
    saveData(data)
    res.json({ success: true, article })
  } catch (err) {
    console.error('[POST /api/website/cms/articles/:id/schedule]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// ============ TRENDS ============

const DEFAULT_TREND_SETTINGS = {
  enabled: true,
  fetchInterval: 15,
  autoAddToInbox: false,
  autoRewrite: false,
  autoPublish: false,
  minTrafficScore: 10000,
  categories: ['all'],
  languages: ['english', 'hindi'],
  geo: 'IN',
}

app.get('/api/trends', (req, res) => {
  try {
    const data = loadData()
    res.json({
      success: true,
      data: {
        trends: data.trends || { lastFetched: null, all: [], english: [], hindi: [], realtime: [] },
      },
    })
  } catch (err) {
    console.error('[GET /api/trends]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.post('/api/trends/fetch', async (req, res) => {
  try {
    const data = loadData()
    const result = await processTrends(data, saveData)
    res.json(result)
  } catch (err) {
    console.error('[POST /api/trends/fetch]', err)
    res.status(500).json({ success: false, error: err.message || 'Failed' })
  }
})

app.get('/api/articles/trending-inbox', (req, res) => {
  try {
    const data = loadData()
    const trending = (data.articles || []).filter((a) => a && a.isTrending)
    res.json({ success: true, data: { articles: trending } })
  } catch (err) {
    console.error('[GET /api/articles/trending-inbox]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.get('/api/trends/settings', (req, res) => {
  try {
    const data = loadData()
    const settings = data.settings?.trends || DEFAULT_TREND_SETTINGS
    res.json({ data: settings })
  } catch (err) {
    console.error('[GET /api/trends/settings]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

app.post('/api/trends/settings', (req, res) => {
  try {
    const data = loadData()
    data.settings = data.settings || {}
    data.settings.trends = { ...DEFAULT_TREND_SETTINGS, ...data.settings.trends, ...req.body }
    saveData(data)
    res.json({ success: true, data: data.settings.trends })
  } catch (err) {
    console.error('[POST /api/trends/settings]', err)
    res.status(500).json({ error: err.message || 'Failed' })
  }
})

// ============ SERVER ============

const PORT = process.env.PORT || 4500
app.listen(PORT, () => {
  const data = loadData()
  if (runMigrations(data)) {
    saveData(data)
    console.log('[migration] Updated BGR India feed URL (bgr.in → bgr.com)')
  }
  console.log(`ContentFlow API running at http://localhost:${PORT}/api`)
  refreshCronJobs()
  runPendingAutoReject()
  runLogCleanup()
  // Trends cron: every 15 minutes
  cron.schedule('*/15 * * * *', async () => {
    const d = loadData()
    if (d.settings?.trends?.enabled !== false) {
      console.log('[Cron] Fetching Google Trends...')
      try {
        await processTrends(d, saveData)
      } catch (e) {
        console.error('[Cron] Trends fetch failed:', e?.message)
      }
    }
  })
  // Initial trends fetch after 5s
  setTimeout(async () => {
    const d = loadData()
    if (d.settings?.trends?.enabled !== false) {
      console.log('[Trends] Initial fetch...')
      try {
        await processTrends(d, saveData)
      } catch (e) {
        console.error('[Trends] Initial fetch failed:', e?.message)
      }
    }
  }, 5000)
})
