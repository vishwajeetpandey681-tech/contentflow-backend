import googleTrends from 'google-trends-api'
import axios from 'axios'
import * as cheerio from 'cheerio'

/** Google Trends article payloads vary; image may be string or { newsUrl, imageUrl, url }. */
export function extractTrendArticleImage(a) {
  if (!a) return null
  if (typeof a.image === 'string' && a.image.startsWith('http')) return a.image
  const img = a.image
  if (img && typeof img === 'object') {
    const u = img.newsUrl || img.imageUrl || img.url || img.src
    if (typeof u === 'string' && u.startsWith('http')) return u
  }
  return null
}

// ============ FETCH TRENDING TOPICS ============

export async function fetchIndiaTrends() {
  try {
    const result = await googleTrends.dailyTrends({
      trendDate: new Date(),
      geo: 'IN',
      hl: 'en-US',
    })

    const data = typeof result === 'string' ? JSON.parse(result) : result
    const days = data?.default?.trendingSearchesDays
    if (!days || !days[0]?.trendingSearches) return fetchRssTrends()

    const trends = days[0].trendingSearches
    return trends.map((trend) => {
      const title = trend.title
      const query = typeof title === 'string' ? title : title?.query || ''
      return {
        keyword: query,
        traffic: trend.formattedTraffic || 'Trending',
        relatedQueries: (trend.relatedQueries || []).map((q) => (typeof q === 'string' ? q : q?.query || '')),
        articles: (trend.articles || []).map((a) => ({
          title: a.title,
          url: a.url,
          source: a.source,
          snippet: a.snippet,
          image: extractTrendArticleImage(a),
        })),
        timestamp: new Date().toISOString(),
      }
    })
  } catch (err) {
    console.error('[Trends] Google fetch error:', err.message)
    return fetchRssTrends()
  }
}

// ============ FALLBACK: RSS TRENDING ============

export async function fetchRssTrends() {
  const feeds = [
    'https://news.google.com/rss/topics/CAAqJggKIiBDQkFTRWdvSUwyMHZNRFZxYUdjU0FtVnVHZ0pKVGlnQVAB?hl=en-IN&gl=IN&ceid=IN:en',
    'https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en',
  ]

  const trends = []
  const seen = new Set()
  for (const feed of feeds) {
    try {
      const res = await axios.get(feed, { timeout: 5000 })
      const $ = cheerio.load(res.data, { xmlMode: true })
      $('item')
        .slice(0, 10)
        .each((i, el) => {
          const title = $(el).find('title').text().replace(/<[^>]+>/g, '').trim()
          if (!title || seen.has(title)) return
          seen.add(title)
          trends.push({
            keyword: title,
            traffic: 'Trending',
            relatedQueries: [],
            articles: [
              {
                title,
                url: $(el).find('link').text(),
                source: $(el).find('source').text() || 'Google News',
                snippet: $(el).find('description').text().replace(/<[^>]+>/g, '').slice(0, 200),
              },
            ],
            timestamp: new Date().toISOString(),
          })
        })
    } catch (e) {
      // ignore
    }
  }
  return trends
}

// ============ FETCH HINDI TRENDS ============

export async function fetchHindiTrends() {
  try {
    const result = await googleTrends.dailyTrends({
      trendDate: new Date(),
      geo: 'IN',
      hl: 'hi',
    })

    const data = typeof result === 'string' ? JSON.parse(result) : result
    const days = data?.default?.trendingSearchesDays
    if (!days || !days[0]?.trendingSearches) return []

    const trends = days[0].trendingSearches
    return trends.map((trend) => {
      const title = trend.title
      const query = typeof title === 'string' ? title : title?.query || ''
      return {
        keyword: query,
        traffic: trend.formattedTraffic || 'Trending',
        language: 'hindi',
        relatedQueries: (trend.relatedQueries || []).map((q) => (typeof q === 'string' ? q : q?.query || '')),
        articles: (trend.articles || []).map((a) => ({
          title: a.title,
          url: a.url,
          source: a.source,
          snippet: a.snippet,
          image: extractTrendArticleImage(a),
        })),
        timestamp: new Date().toISOString(),
      }
    })
  } catch (err) {
    return []
  }
}

// ============ REALTIME TRENDS ============

export async function fetchRealtimeTrends() {
  try {
    const result = await googleTrends.realTimeTrends({
      geo: 'IN',
      hl: 'en-US',
      category: 'all',
    })

    const data = typeof result === 'string' ? JSON.parse(result) : result
    const stories = data?.storySummaries?.trendingStories || []
    return stories.map((story) => ({
      keyword: story.title,
      traffic: 'Realtime',
      entityNames: story.entityNames || [],
      articles: (story.articles || []).map((a) => ({
        title: a.articleTitle,
        url: a.url,
        source: a.source,
        snippet: a.snippet,
        image: a.image?.newsUrl,
      })),
      timestamp: new Date().toISOString(),
    }))
  } catch (err) {
    return []
  }
}

// ============ MATCH TRENDS WITH RSS SOURCES ============

export async function matchTrendsWithSources(trends, existingArticles) {
  const matches = []

  for (const trend of trends) {
    const keyword = (trend.keyword || '').toLowerCase()
    const relatedKeywords = (trend.relatedQueries || []).map((q) => String(q).toLowerCase())
    const allKeywords = [keyword, ...relatedKeywords].filter(Boolean)

    const matchingArticles = (existingArticles || []).filter((article) => {
      if (!article?.sourceId) return false
      const titleLower = (article.title || '').toLowerCase()
      const contentLower = (article.fullContent || article.description || article.content || '').toLowerCase()
      return allKeywords.some((kw) => titleLower.includes(kw) || contentLower.includes(kw))
    })

    if (matchingArticles.length > 0) {
      matches.push({
        trend,
        articles: matchingArticles.slice(0, 3),
        matchType: 'rss_match',
      })
    } else if (trend.articles?.length > 0) {
      matches.push({
        trend,
        articles: trend.articles.map((a) => ({
          id: `trend_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
          title: a.title,
          fullContent: a.snippet,
          description: a.snippet,
          source: a.source || 'Google Trends',
          url: a.url || '',
          image: extractTrendArticleImage(a),
          fromTrend: true,
          trendKeyword: trend.keyword,
        })),
        matchType: 'trend_article',
      })
    }
  }

  return matches
}

// ============ CATEGORY DETECTION ============

function detectCategory(keyword) {
  const kw = String(keyword || '').toLowerCase()
  if (/cricket|ipl|football|sports|match|score|tournament|player/.test(kw)) return 'sports'
  if (/sensex|nifty|stock|market|economy|gdp|budget|rbi|rupee|finance/.test(kw)) return 'business'
  if (/modi|bjp|congress|election|minister|parliament|government|politics/.test(kw)) return 'politics'
  if (/bollywood|movie|film|actor|actress|song|music|entertainment/.test(kw)) return 'entertainment'
  if (/iphone|android|ai|tech|app|software|startup|google|microsoft/.test(kw)) return 'technology'
  if (/global|world|war|usa|china|pakistan|international/.test(kw)) return 'world'
  return 'general'
}

// ============ AUTO PROCESS TRENDS ============

export async function processTrends(data, saveData) {
  console.log('[Trends] Starting trend processing...')

  /** When false (default), only tag existing RSS articles — do not create inbox rows from Google Trends URLs. */
  const allowGoogleTrendArticles =
    data.settings?.trends?.autoAddToInbox === true

  try {
    const [englishTrends, hindiTrends, realtimeTrends] = await Promise.all([
      fetchIndiaTrends(),
      fetchHindiTrends(),
      fetchRealtimeTrends(),
    ])

    const allTrends = [
      ...englishTrends.map((t) => ({ ...t, language: 'english' })),
      ...hindiTrends.map((t) => ({ ...t, language: 'hindi' })),
      ...realtimeTrends.map((t) => ({ ...t, language: 'english', isRealtime: true })),
    ]

    data.trends = {
      lastFetched: new Date().toISOString(),
      english: englishTrends,
      hindi: hindiTrends,
      realtime: realtimeTrends,
      all: allTrends,
    }

    const matches = await matchTrendsWithSources(allTrends, data.articles || [])

    for (const match of matches) {
      for (const article of match.articles) {
        const exists = data.articles?.find((a) => a.title === article.title || a.url === article.url)
        if (exists) {
          exists.isTrending = true
          exists.trendKeyword = match.trend.keyword
          exists.trendTraffic = match.trend.traffic
          if (!exists.image && match.trend?.articles?.length) {
            const raw = match.trend.articles.find(
              (ta) => ta.url && exists.url && String(ta.url).split('?')[0] === String(exists.url).split('?')[0]
            )
            const img = raw ? extractTrendArticleImage(raw) : null
            if (img) exists.image = img
          }
          continue
        }

        if (match.matchType === 'trend_article' && !allowGoogleTrendArticles) {
          continue
        }

        const newArticle = {
          id: `trend_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
          title: article.title,
          description: article.fullContent || article.snippet || '',
          fullContent: article.fullContent || article.snippet || '',
          url: article.url || '',
          image: article.image || null,
          sourceId: null,
          source: { id: 'trends', name: 'Google Trends' },
          siteName: article.source || 'Google Trends',
          wordCount: 0,
          readTime: 0,
          language: match.trend.language || null,
          publishedAt: null,
          status: 'PENDING_REVIEW',
          createdAt: new Date().toISOString(),
          isTrending: true,
          trendKeyword: match.trend.keyword,
          trendTraffic: match.trend.traffic,
          trendRelated: match.trend.relatedQueries || [],
          approvalStatus: 'pending',
          approvalScore: 0,
          approvalReasons: [],
        }
        newArticle.category = detectCategory(match.trend.keyword)

        if (!data.articles) data.articles = []
        data.articles.unshift(newArticle)
      }
    }

    saveData(data)
    console.log(`[Trends] Processed ${allTrends.length} trends, found ${matches.length} matches`)
    if (!allowGoogleTrendArticles) {
      console.log('[Trends] autoAddToInbox is off: inbox only receives articles from your sources; Google Trends links are not added as new rows.')
    }

    return {
      success: true,
      trendsCount: allTrends.length,
      matchesCount: matches.length,
      trends: allTrends.slice(0, 20),
    }
  } catch (err) {
    console.error('[Trends] Error:', err.message)
    return { success: false, error: err.message }
  }
}
