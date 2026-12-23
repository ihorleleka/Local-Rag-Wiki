import path from 'node:path'
import { limits } from './limits.mjs'

const CACHE_TTL_MS = 60000
const MAX_CACHE_ENTRIES = 32
// Automatic recall is deliberately smaller than a typical tool result. At the
// conservative four-characters-per-token estimate this is a 225-token ceiling.
const ABSTRACT_LIMIT = 900
const MAX_RESULTS = 3
// Several chunks of one note often outrank its packet, so ask for more than is
// injected.
const SEARCH_TOP_K = 8
// Search rank selects candidates; it is not a calibrated probability of topical
// relevance. Automatic injection also requires direct lexical grounding below.
const AUTO_RECALL_MINIMUM_SCORE = 0.5

const cache = new Map()
const inFlight = new Map()
const metrics = new Map()
const outages = new Map()

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'check', 'do', 'does',
  'for', 'from', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'of', 'on',
  'or', 'our', 'please', 'should', 'so', 'that', 'the', 'their', 'then', 'there', 'these',
  'this', 'to', 'use', 'used', 'using', 'was', 'we', 'what', 'when', 'where', 'which', 'who',
  'why', 'will', 'with', 'you', 'your', 'any', 'have', 'has', 'had', 'been', 'sent', 'files',
  'file', 'message', 'messages', 'returned', 'return', 'score', 'scores', 'entry', 'entries',
  // Ukrainian function words, which the length filter does not catch.
  'або', 'але', 'без', 'був', 'буде', 'була', 'були', 'було', 'бути', 'вже', 'від', 'він', 'вона', 'вони', 'воно',
  'все', 'всі', 'для', 'його', 'коли', 'має', 'мене', 'мені', 'між', 'може', 'над', 'нам', 'нас', 'наш', 'них', 'під',
  'після', 'при', 'про', 'так', 'також', 'там', 'та', 'тим', 'тих', 'тільки', 'того', 'той', 'тому', 'тут',
  'хто', 'цей', 'цих', 'цього', 'через', 'чому', 'щоб', 'яка', 'який', 'яких', 'якщо', 'які', 'яке',
])

function workspaceMetrics(workspace) {
  if (!metrics.has(workspace)) {
    metrics.set(workspace, {
      requests: 0,
      cacheHits: 0,
      inFlightHits: 0,
      abstractQueries: 0,
      explicitRequests: 0,
      automaticRequests: 0,
      automaticSkipped: 0,
      confidenceSkipped: 0,
      groundingSkipped: 0,
      trustSkipped: 0,
      contentSkipped: 0,
      injectedChars: 0,
      estimatedInjectedTokens: 0,
      budgetTruncations: 0,
      aborts: 0,
      failures: 0,
    })
  }
  return metrics.get(workspace)
}

/** Read-only operational diagnostics for host logs and future profile UI. */
export function recallMetrics(workspace) {
  return { ...(metrics.get(path.resolve(workspace)) || {}) }
}

/** Record that the wiki did not answer: pause automatic recall and warn once per outage and cause. */
export function noteRecallFailure(workspaceInput, reason, cause = 'failure') {
  const workspace = path.resolve(workspaceInput)
  workspaceMetrics(workspace).failures += 1
  const outage = outages.get(workspace) || { warned: new Set() }
  outage.pausedUntil = Date.now() + limits.pauseMs
  outages.set(workspace, outage)
  if (outage.warned.has(cause)) return
  outage.warned.add(cause)
  console.warn(`[local-rag-wiki] bounded wiki recall skipped for ${path.basename(workspace)}: ${reason}`)
}

/** The wiki answered or its tools arrived; the next prompt may recall again. */
export function resumeAutomaticRecall(workspace) {
  outages.delete(path.resolve(workspace))
}

export function isAutomaticRecallPaused(workspace) {
  return outages.get(path.resolve(workspace))?.pausedUntil > Date.now()
}

// Recalled text sits inside a tagged frame, so a note must not be able to spell
// a tag. In JSON the escape still reads as the same character.
function escapeTags(text) {
  return text.replaceAll('<', '\\u003c')
}

function truncate(text, limit) {
  const normalized = escapeTags(String(text || '').trim())
  const suffix = '\n[truncated]'
  return normalized.length > limit ? `${normalized.slice(0, Math.max(0, limit - suffix.length))}${suffix}` : normalized
}

function isMiss(text) {
  return !text || /"miss"\s*:\s*true/.test(text)
}

function parseSearchResponse(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

const TERM = /[\p{L}\p{M}\p{N}]+(?:[._-][\p{L}\p{M}\p{N}]+)*/gu
const ABBREVIATION = /^\p{L}(?:[._-]\p{L})+$/u

/** Lower-cased terms of a text, each mapped to whether it was written like an identifier. */
function meaningfulTerms(text) {
  const terms = new Map()
  // The Ukrainian apostrophe U+02BC counts as a letter, unlike its two common substitutes.
  for (const written of String(text || '').normalize('NFC').replaceAll('\u02BC', "'").match(TERM) || []) {
    const term = written.toLowerCase()
    if (term.length <= 2 || STOPWORDS.has(term) || ABBREVIATION.test(term)) continue
    terms.set(term, terms.get(term) || isIdentifierLike(written))
  }
  return terms
}

function candidateText(result) {
  return [result?.source, result?.abstract, result?.context]
    .filter(value => typeof value === 'string')
    .join(' ')
}

function isIdentifierLike(written) {
  return /\p{L}/u.test(written) && /[._-]|\p{N}|\p{Ll}\p{Lu}/u.test(written)
}

// A single generic word is insufficient evidence that the returned repository
// note is about the submitted task. Requiring two independently shared terms
// (or a shared identifier) deliberately biases automatic recall towards abstention.
export function hasLexicalGrounding(query, result) {
  const queryTerms = meaningfulTerms(query)
  const resultTerms = meaningfulTerms(candidateText(result))
  const shared = [...queryTerms.keys()].filter(term => resultTerms.has(term))
  return shared.some(term => queryTerms.get(term)) || shared.length >= 2
}

const HEADING = /^#{1,6}\s+(.*?)\s*$/
// These sections help the search find a note; they tell a reader nothing.
const INDEX_SECTIONS = new Set(['evidence', 'retrieval hints'])

/** Whether an abstract has text outside headings and index-only sections. */
function hasContent(abstract) {
  let useful = true
  return String(abstract || '').split('\n').some(line => {
    const heading = line.match(HEADING)
    if (heading) {
      useful = !INDEX_SECTIONS.has(heading[1].toLowerCase())
      return false
    }
    return useful && line.trim() !== '' && line.trim() !== '... [truncated]'
  })
}

/**
 * One record per selected note, in the order of `selected`. The packet is the
 * note's own summary, so it stands for the note even when only a chunk matched
 * the query. Without a packet the best chunk with content does.
 */
function onePerSource(selected, usable) {
  const noteOf = result => result?.source ?? result
  const bySource = new Map(selected.map(result => [noteOf(result), undefined]))
  for (const result of usable) {
    const note = noteOf(result)
    if (!bySource.has(note) || !hasContent(result?.abstract)) continue
    const kept = bySource.get(note)
    if (!kept || (kept.record_type !== 'packet' && result.record_type === 'packet')) bySource.set(note, result)
  }
  return [...bySource.values()].filter(Boolean)
}

function compactSearchResponse(response, limit) {
  const results = Array.isArray(response?.results) ? response.results : []
  const diagnostics = response?.diagnostics && typeof response.diagnostics === 'object' ? response.diagnostics : {}
  const serialize = selected => escapeTags(JSON.stringify({
    results: selected,
    diagnostics: selected.length < results.length ? { ...diagnostics, budget_truncated: true } : diagnostics,
  }))
  let selected = []
  for (const result of results) {
    if (selected.length === MAX_RESULTS) break
    if (serialize([...selected, result]).length <= limit) selected = [...selected, result]
  }
  return selected.length > 0 ? serialize(selected) : undefined
}

function automaticCandidates(query, response) {
  const results = Array.isArray(response?.results) ? response.results : []
  return results.filter(result => (
    Number(result?.relevance_score) >= AUTO_RECALL_MINIMUM_SCORE
    && hasLexicalGrounding(query, result)
  ))
}

// Relevance is not authority. Missing trust metadata (including older service
// responses) must not silently become verified project memory.
// Explicit `$wiki` and model-directed tools remain available for inspection.
function isTrustedAutomaticCandidate(result) {
  const trust = result?.trust
  return trust?.status === 'active'
    && trust.schema_health === 'complete'
    && trust.freshness_state === 'current'
    && trust.evidence_state === 'present'
    && trust.verification_required === false
    && trust.needs_verification !== true
}

function cacheKey(workspace, query, explicit) {
  // Explicit `$wiki` is allowed to retrieve weak/synonym matches. It must never
  // populate an automatic caller's confidence-gated cache (or vice versa).
  return `${workspace}\u0000${explicit ? 'explicit' : 'automatic'}\u0000${query.trim().toLowerCase()}`
}

function readCache(key) {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key)
    return undefined
  }
  return entry.value
}

function writeCache(key, value) {
  if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value)
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS })
}

// A user can bypass automatic confidence gating with this leading directive.
export function explicitWikiQuery(prompt) {
  const match = String(prompt || '').match(/^\s*\$wiki(?:\s+|\s*$)([\s\S]*)$/i)
  if (!match) return undefined
  const query = match[1].trim()
  return query || undefined
}

export function noteAutomaticSkip(workspace) {
  workspaceMetrics(path.resolve(workspace)).automaticSkipped += 1
}

export function recordInjectedContext(workspace, text) {
  const metric = workspaceMetrics(path.resolve(workspace))
  metric.injectedChars += text.length
  metric.estimatedInjectedTokens += Math.ceil(text.length / 4)
}

/** Wait for shared work until the caller's signal aborts; the work itself goes on. */
export function awaitWithSignal(promise, signal, workspaceInput) {
  const workspace = path.resolve(workspaceInput)
  if (!signal) return promise
  if (signal.aborted) {
    workspaceMetrics(workspace).aborts += 1
    return Promise.resolve(undefined)
  }
  return new Promise(resolve => {
    const abort = () => {
      workspaceMetrics(workspace).aborts += 1
      resolve(undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(value => resolve(value)).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function runNativeRecall(workspace, query, search, { explicit = false } = {}) {
  try {
    workspaceMetrics(workspace).abstractQueries += 1
    // Automatic recall is L0-only. Additional detail remains an explicit model
    // tool decision, rather than being preloaded into every opted-in turn.
    const raw = await search({ query, depth: 'abstract', top_k: SEARCH_TOP_K })
    resumeAutomaticRecall(workspace)
    if (isMiss(raw)) return undefined
    const response = parseSearchResponse(raw)
    if (!response) {
      // MCP returns JSON today. Do not inject an opaque response automatically.
      if (!explicit) {
        workspaceMetrics(workspace).confidenceSkipped += 1
        return undefined
      }
      const abstract = truncate(raw, ABSTRACT_LIMIT)
      return { abstract }
    }
    if (explicit && !Array.isArray(response.results)) {
      const abstract = truncate(raw, ABSTRACT_LIMIT)
      if (abstract.length < String(raw).trim().length) workspaceMetrics(workspace).budgetTruncations += 1
      return { abstract }
    }
    if (!explicit) {
      const scoreCandidates = (response.results || []).filter(result => Number(result?.relevance_score) >= AUTO_RECALL_MINIMUM_SCORE)
      if (scoreCandidates.length === 0) {
        workspaceMetrics(workspace).confidenceSkipped += 1
        return undefined
      }
      const grounded = automaticCandidates(query, response)
      if (grounded.length === 0) {
        workspaceMetrics(workspace).groundingSkipped += 1
        return undefined
      }
      const trusted = grounded.filter(isTrustedAutomaticCandidate)
      if (trusted.length === 0) {
        workspaceMetrics(workspace).trustSkipped += 1
        return undefined
      }
      // The gate fixes every other trust field, so status alone says it all.
      response.results = onePerSource(trusted, response.results.filter(isTrustedAutomaticCandidate))
        .map(({ source, trust, abstract }) => ({ source, status: trust.status, abstract }))
    } else {
      response.results = onePerSource(response.results, response.results)
    }
    if (response.results.length === 0) {
      workspaceMetrics(workspace).contentSkipped += 1
      return undefined
    }
    const abstract = compactSearchResponse(response, ABSTRACT_LIMIT)
    if (!abstract) {
      workspaceMetrics(workspace).budgetTruncations += 1
      return undefined
    }
    if (abstract.includes('"budget_truncated":true')) workspaceMetrics(workspace).budgetTruncations += 1
    return { abstract }
  } catch (error) {
    noteRecallFailure(workspace, error?.message || String(error))
    return undefined
  }
}

/**
 * Per-workspace deduplicated, bounded L0 retrieval through the already mounted
 * DSH MCP tool. A cancelling caller stops waiting without killing a
 * shared in-flight query owned by another active agent step.
 */
export function retrieveWikiTiers(workspace, query, signal, search, { explicit = true } = {}) {
  const workspaceRoot = path.resolve(workspace)
  if (typeof search !== 'function') return Promise.resolve(undefined)
  const metric = workspaceMetrics(workspaceRoot)
  metric.requests += 1
  if (explicit) metric.explicitRequests += 1
  else metric.automaticRequests += 1
  const key = cacheKey(workspaceRoot, query, explicit)
  const cached = readCache(key)
  if (cached) {
    metric.cacheHits += 1
    return awaitWithSignal(Promise.resolve(cached), signal, workspaceRoot)
  }
  let task = inFlight.get(key)
  if (task) metric.inFlightHits += 1
  if (!task) {
    task = runNativeRecall(workspaceRoot, query, search, { explicit })
      .then(value => {
        if (value?.abstract) writeCache(key, value)
        return value
      })
      .finally(() => inFlight.delete(key))
    inFlight.set(key, task)
  }
  return awaitWithSignal(task, signal, workspaceRoot)
}
