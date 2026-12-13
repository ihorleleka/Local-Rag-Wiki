#!/usr/bin/env node

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.resolve(__dirname, '..')
const SCRATCH = path.join(ROOT, '.artifacts', 'verify-dsh-mcp')
const LOADER = path.join(ROOT, 'packages', 'dsh-local-rag-wiki', 'workspace-mcp.mjs')
const DSH_COMPATIBILITY_RANGE = '>=0.3.0-rc.1 <0.4.0-0'
const DSH_RUNTIME_PEERS = [
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-attachment',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-subprocess',
  '@deepseek-ai/dsh-mcp-client',
  '@deepseek-ai/dsh-timeout',
  '@deepseek-ai/dsh-tools',
]

function reset() {
  fs.rmSync(SCRATCH, { recursive: true, force: true })
  fs.mkdirSync(SCRATCH, { recursive: true })
}

function writeConfig(workspace, relative, content) {
  const file = path.join(workspace, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
  return file
}

const WIKI_ARGS = ['-y', '@ihorleleka/wiki-kit@0.5.1', 'mcp']

function mcpJson(entry, extraServers = {}) {
  return JSON.stringify({ mcpServers: { ...extraServers, ...(entry === undefined ? {} : { 'wiki-manager': entry }) } })
}

function npxEntry(extra = {}) {
  return { command: 'npx', args: WIKI_ARGS, ...extra }
}

// Stand-in for npx: launch the fake runner whatever package spec is requested,
// so the lifecycle test mounts the same command a real .mcp.json carries.
function installNpxShim(dir, runner) {
  fs.mkdirSync(dir, { recursive: true })
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'npx.cmd'), `@echo off\r\n"${process.execPath}" "${runner}"\r\n`)
  } else {
    const file = path.join(dir, 'npx')
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${runner}"\n`)
    fs.chmodSync(file, 0o755)
  }
}

function expectError(operation, pattern) {
  assert.throws(operation, pattern)
}

function assertDshRuntimeCompatibility() {
  const manifest = require(path.join(ROOT, 'package.json'))
  for (const dependency of DSH_RUNTIME_PEERS) {
    assert.equal(
      manifest.peerDependencies?.[dependency],
      DSH_COMPATIBILITY_RANGE,
      `${dependency} must declare compatibility with DSH ${DSH_COMPATIBILITY_RANGE}`,
    )
  }
}

async function assertScopedBridge() {
  const [{ Context }, { default: toolsPlugin }, { default: systemPromptPlugin }, { createScope }, mcpClient] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-tools'),
    import('@deepseek-ai/dsh-system-prompt'),
    import('@deepseek-ai/dsh-scope'),
    import('@deepseek-ai/dsh-mcp-client'),
  ])
  const ctx = new Context()
  // DSH 0.3 system prompt registers projections; a no-op stub avoids mounting session persistence.
  ctx.provide('sessionProjections')
  ctx.set('sessionProjections', { register: () => () => {} })
  await ctx.plugin(systemPromptPlugin).await()
  await ctx.plugin(toolsPlugin).await()
  await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native')).await()
  const tools = ctx.get('tools')
  assert(tools, 'DSH tools service did not activate')

  const agentA = { id: 'agent-a' }
  const agentB = { id: 'agent-b' }
  const scopeA = createScope(ctx, agentA)
  const scopeB = createScope(ctx, agentB)
  const config = {
    serverName: 'wiki-manager',
    transport: 'stdio',
    command: process.execPath,
    args: [path.join(ROOT, 'scripts', 'fixtures', 'fake-mcp-server.mjs')],
    cwd: ROOT,
    failOnStartupError: true,
  }

  try {
    const handleA = scopeA.ctx.plugin(mcpClient, config)
    const handleB = scopeB.ctx.plugin(mcpClient, config)
    await Promise.all([handleA.await(), handleB.await()])
    const publicName = 'mcp__wiki-manager__wiki_ping'
    assert.deepEqual(tools.getAll(agentA).map(tool => tool.name), [publicName])
    assert.deepEqual(tools.getAll(agentB).map(tool => tool.name), [publicName])
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: 'verify-dsh-mcp-1', name: publicName, arguments: JSON.stringify({ message: 'ok' }) }],
      signal: new AbortController().signal,
      agent: agentA,
    })
    const result = batch.results[0].result
    assert.equal(result.isError, false)
    assert.deepEqual(result.content, [{ type: 'text', text: 'pong:ok' }])

    await scopeA.dispose()
    assert.deepEqual(tools.getAll(agentA).map(tool => tool.name), [])
    assert.deepEqual(tools.getAll(agentB).map(tool => tool.name), [publicName])
  } finally {
    await scopeA.dispose()
    await scopeB.dispose()
  }
  assert.deepEqual(tools.getAll(agentB).map(tool => tool.name), [])
}

async function assertBoundedExplicitRecall() {
  const recall = await import(pathToFileURL(path.join(ROOT, 'packages', 'dsh-local-rag-wiki', 'recall.mjs')).href)
  const workspace = path.join(SCRATCH, 'bounded-explicit-recall')
  const calls = []
  const search = async args => {
    calls.push(args)
    return JSON.stringify({ result_count: 1, abstract: 'x'.repeat(2000) })
  }
  const first = await recall.retrieveWikiTiers(workspace, 'architecture', new AbortController().signal, search)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { query: 'architecture', depth: 'abstract', top_k: 3 })
  assert(first.abstract.length <= 900, 'L0 retrieval including truncation marker must fit the character budget')
  const second = await recall.retrieveWikiTiers(workspace, 'architecture', new AbortController().signal, search)
  assert.equal(second.abstract, first.abstract)
  const metrics = recall.recallMetrics(workspace)
  assert.equal(metrics.cacheHits, 1)
  assert.equal(metrics.budgetTruncations, 1)

  const automaticWorkspace = path.join(SCRATCH, 'confidence-gated-recall')
  const lowConfidence = await recall.retrieveWikiTiers(
    automaticWorkspace,
    'project architecture boundaries',
    new AbortController().signal,
    async () => JSON.stringify({ results: [{ relevance_score: 0.49, abstract: 'project architecture boundaries' }] }),
    { explicit: false },
  )
  assert.equal(lowConfidence, undefined)
  const ungrounded = await recall.retrieveWikiTiers(
    automaticWorkspace,
    'check automatic recall scores for messages',
    new AbortController().signal,
    async () => JSON.stringify({ results: [{ relevance_score: 1, abstract: 'Deployment handbook and release headings' }] }),
    { explicit: false },
  )
  assert.equal(ungrounded, undefined, 'a high relative rank alone must not inject unrelated wiki context')
  const trusted = {
    status: 'active',
    last_verified: '2026-11-12',
    schema_health: 'complete',
    freshness_state: 'current',
    evidence_state: 'present',
    verification_required: false,
  }
  const grounded = await recall.retrieveWikiTiers(
    automaticWorkspace,
    'project architecture boundaries',
    new AbortController().signal,
    async () => JSON.stringify({ results: [
      { relevance_score: 0.5, abstract: 'project architecture boundaries and module ownership', trust: trusted },
      { relevance_score: 0.99, abstract: 'unrelated deployment handbook', trust: trusted },
      { relevance_score: 0.99, abstract: 'project architecture obsolete boundaries', trust: { ...trusted, status: 'superseded' } },
      { relevance_score: 0.99, abstract: 'project architecture pending boundaries', trust: { ...trusted, status: 'pending' } },
    ] }),
    { explicit: false },
  )
  assert(grounded?.abstract, 'a grounded 0.5 result must inject automatic L0 context')
  const injected = JSON.parse(grounded.abstract)
  assert.equal(injected.results.length, 1, 'a qualified result must not license unrelated companions')
  const explicitWeak = await recall.retrieveWikiTiers(
    automaticWorkspace,
    'same weak query',
    new AbortController().signal,
    async () => JSON.stringify({ results: [{ relevance_score: 0.1, abstract: 'unrelated note' }] }),
    { explicit: true },
  )
  assert(explicitWeak?.abstract, 'explicit wiki requests retain the user override')
  const automaticAfterExplicit = await recall.retrieveWikiTiers(
    automaticWorkspace,
    'same weak query',
    new AbortController().signal,
    async () => JSON.stringify({ results: [{ relevance_score: 0.1, abstract: 'unrelated note' }] }),
    { explicit: false },
  )
  assert.equal(automaticAfterExplicit, undefined, 'explicit-cache entries must not bypass automatic policy')
  const automaticMetrics = recall.recallMetrics(automaticWorkspace)
  assert.equal(automaticMetrics.automaticRequests, 4)
  assert.equal(automaticMetrics.confidenceSkipped, 2)
  assert.equal(automaticMetrics.groundingSkipped, 1)

  // Hold relevance/grounding constant: lifecycle and evidence must gate each
  // candidate independently, even when a companion has trustworthy metadata.
  const trustWorkspace = path.join(SCRATCH, 'trust-gated-recall')
  const untrustedStates = [
    undefined,
    {},
    { ...trusted, status: 'pending' },
    { ...trusted, status: 'superseded' },
    { ...trusted, status: 'deprecated' },
    { ...trusted, status: undefined },
    { ...trusted, schema_health: 'incomplete' },
    { ...trusted, freshness_state: 'stale' },
    { ...trusted, freshness_state: 'unknown' },
    { ...trusted, evidence_state: 'missing' },
    { ...trusted, evidence_state: 'changed_since_verification' },
    { ...trusted, verification_required: true },
    { ...trusted, verification_required: 'false' },
    { ...trusted, verification_required: undefined },
    { ...trusted, needs_verification: true },
  ]
  for (const [index, trust] of untrustedStates.entries()) {
    const query = `project architecture trust-case-${index}`
    const search = async () => JSON.stringify({ results: [
      { relevance_score: 0.99, abstract: 'project architecture boundaries', trust },
    ] })
    const automatic = await recall.retrieveWikiTiers(trustWorkspace, query, undefined, search, { explicit: false })
    assert.equal(automatic, undefined, `untrusted case ${index} must abstain automatically`)
    const explicit = await recall.retrieveWikiTiers(trustWorkspace, query, undefined, search, { explicit: true })
    assert(explicit?.abstract, `untrusted case ${index} must remain inspectable by explicit request`)
    const repeated = await recall.retrieveWikiTiers(trustWorkspace, query, undefined, search, { explicit: false })
    assert.equal(repeated, undefined, 'explicit untrusted context must not populate automatic cache')
  }
  assert.equal(recall.recallMetrics(trustWorkspace).trustSkipped, untrustedStates.length * 2)

  const oversized = { relevance_score: 0.99, abstract: `project architecture ${'x'.repeat(2000)}`, trust: trusted }
  const small = { relevance_score: 0.9, abstract: 'project architecture contract', trust: trusted }
  const budgetWorkspace = path.join(SCRATCH, 'budget-gated-recall')
  for (const explicit of [true, false]) {
    const empty = await recall.retrieveWikiTiers(
      budgetWorkspace, 'project architecture oversized', undefined,
      async () => JSON.stringify({ results: [oversized], diagnostics: { miss: false } }), { explicit },
    )
    assert.equal(empty, undefined, 'a budget miss must abstain, not inject an empty result envelope')
    const compact = await recall.retrieveWikiTiers(
      budgetWorkspace, 'project architecture smaller companion', undefined,
      async () => JSON.stringify({ results: [oversized, small], diagnostics: { miss: false } }), { explicit },
    )
    assert(compact?.abstract.length <= 900)
    const envelope = JSON.parse(compact.abstract)
    assert.deepEqual(envelope.results, [small], 'an oversized candidate must not hide a smaller useful result')
    assert.equal(envelope.diagnostics.result_count, 1)
    assert.equal(envelope.diagnostics.budget_truncated, true)
    const overhead = await recall.retrieveWikiTiers(
      budgetWorkspace, 'project architecture diagnostics overhead', undefined,
      async () => JSON.stringify({ results: [small], diagnostics: { detail: 'x'.repeat(1000) } }), { explicit },
    )
    assert.equal(overhead, undefined, 'diagnostic overhead must also respect the recall budget')
  }
}

// DSH 0.3 constructs real sessions through the persistence stack. This stand-in
// implements only the Session surface the plugin touches: append with surface
// append/replace, snapshotEvents, surface.nodes, and deriveMessages.
function createMemorySession(id, cwd) {
  const events = []
  let nodes = []
  const project = event => {
    if (event.type === 'user/message') return event.data
    if (event.type === 'developer/message') return event.data.message.content.length ? event.data.message : null
    return null
  }
  return {
    id,
    header: { version: 4, id, createdAt: Date.now(), isSeeded: false, cwd },
    get surface() { return { nodes } },
    snapshotEvents: () => [...events],
    append(type, data, intent) {
      const event = { seq: events.length, type, data }
      events.push(event)
      const op = intent?.surfaceOp
      if (op === 'append') nodes = [...nodes, event.seq]
      else if (op?.op === 'replace') nodes = [...nodes.filter(seq => seq < op.startSeq || seq > op.endSeq), event.seq]
      return event
    },
    deriveMessages: () => nodes.map(seq => project(events[seq])).filter(Boolean),
  }
}

async function assertLifecycleIntegration() {
  const [{ Context }, { default: toolsPlugin }, { default: systemPromptPlugin }, { createScope }, { createUserMessage }, lifecycle, recall] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-tools'),
    import('@deepseek-ai/dsh-system-prompt'),
    import('@deepseek-ai/dsh-scope'),
    import('@deepseek-ai/dsh-llm'),
    import(pathToFileURL(path.join(ROOT, 'packages', 'dsh-local-rag-wiki', 'index.mjs')).href),
    import(pathToFileURL(path.join(ROOT, 'packages', 'dsh-local-rag-wiki', 'recall.mjs')).href),
  ])
  const workspace = path.join(SCRATCH, 'lifecycle-integration')
  fs.mkdirSync(workspace, { recursive: true })
  installNpxShim(path.join(SCRATCH, 'shim'), path.join(ROOT, 'scripts', 'fixtures', 'fake-managed-wiki-runner.cjs'))
  process.env.PATH = `${path.join(SCRATCH, 'shim')}${path.delimiter}${process.env.PATH}`
  writeConfig(workspace, '.mcp.json', mcpJson(npxEntry()))

  const ctx = new Context()
  // DSH 0.3 system prompt registers projections; a no-op stub avoids mounting session persistence.
  ctx.provide('sessionProjections')
  ctx.set('sessionProjections', { register: () => () => {} })
  await ctx.plugin(systemPromptPlugin).await()
  await ctx.plugin(toolsPlugin).await()
  await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native')).await()
  await ctx.plugin(lifecycle).await()
  const tools = ctx.get('tools')
  const session = createMemorySession('lifecycle-agent', workspace)
  const agent = { id: 'lifecycle-agent', session }
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx

  try {
    await ctx.parallel('agent/created', { agent })
    assert.deepEqual(
      tools.getAll(agent).map(tool => tool.name),
      [],
      'opening an agent must not start or register the workspace MCP server',
    )
    const nonPromptMessages = [createUserMessage({
      content: [{ type: 'text', text: 'tool continuation without a submitted user prompt' }],
      source: { kind: 'tool', callId: 'pre-prompt-tool' },
    })]
    await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: nonPromptMessages, turn: 0, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: nonPromptMessages }),
    )
    assert.deepEqual(
      tools.getAll(agent).map(tool => tool.name),
      [],
      'non-user work must not start the workspace MCP server',
    )
    const prompt = 'Explain the project architecture and component rendering behavior in detail'
    const genericMessages = [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })]
    const genericDecision = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: genericMessages, turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: genericMessages }),
    )
    assert.equal(genericDecision.messages.length, 1, 'low-confidence prompts must not inject wiki context')
    assert.deepEqual(tools.getAll(agent).map(tool => tool.name), ['mcp__wiki-manager__wiki_search'])
    assert.equal(recall.recallMetrics(workspace).automaticRequests, 1)
    assert.equal(recall.recallMetrics(workspace).confidenceSkipped, 1)
    assert.equal(recall.explicitWikiQuery('$wiki architecture'), 'architecture')
    assert.equal(recall.explicitWikiQuery('please use $wiki architecture'), undefined)
    assert.equal(recall.explicitWikiQuery('$wiki'), undefined)

    const messages = [
      createUserMessage({ content: [{ type: 'text', text: `$wiki ${prompt}` }], source: { kind: 'user' } }),
      createUserMessage({ content: [{ type: 'text', text: 'tool output must not become the recall query' }], source: { kind: 'tool', callId: 'prior-tool' } }),
    ]
    const decision = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages, turn: 2, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages }),
    )
    assert.deepEqual(tools.getAll(agent).map(tool => tool.name), ['mcp__wiki-manager__wiki_search'])
    assert.equal(decision.messages.length, 3)
    assert.match(decision.messages[2].content[0].text, /Lifecycle MCP verification result/)
    assert.match(decision.messages[2].content[0].text, new RegExp(prompt))
    assert.doesNotMatch(decision.messages[2].content[0].text, /\$wiki/)
    assert.doesNotMatch(decision.messages[2].content[0].text, /"depth":"packet"/)
    assert(decision.messages[2].content[0].text.length <= 1300, 'automatic context must fit the bounded L0 budget')
    assert.doesNotMatch(decision.messages[2].content[0].text, /tool output must not become the recall query/)
    const recallAfterExplicit = recall.recallMetrics(workspace)
    assert.equal(recallAfterExplicit.explicitRequests, 1)
    assert.equal(recallAfterExplicit.abstractQueries, 2)
    assert.equal(recallAfterExplicit.injectedChars, decision.messages[2].content[0].text.length)
    assert(recallAfterExplicit.estimatedInjectedTokens <= 325)

    const repeated = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [messages[0]], turn: 2, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [messages[0]] }),
    )
    assert.equal(repeated.messages.length, 1, 'one turn must not run or inject recall twice')

    const toolStep = [createUserMessage({
      content: [{ type: 'text', text: 'A long compiler or file-read tool result with many searchable keywords' }],
      source: { kind: 'tool', callId: 'tool-step' },
    })]
    const continuation = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: toolStep, turn: 2, step: 2, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: toolStep }),
    )
    assert.equal(continuation.messages.length, 1, 'tool-loop steps must not trigger recall')

    for (const message of decision.messages) session.append('user/message', message, { surfaceOp: 'append' })
    assert.match(session.deriveMessages().at(-1).content[0].text, /Lifecycle MCP verification result/)
    await ctx.serial('agent/turn-stopping', { agent, turn: 2, signal: new AbortController().signal })
    const visibleRecall = session.deriveMessages().filter(message => message.source?.kind === 'local-rag-wiki')
    assert.equal(visibleRecall.length, 0, 'expired recall must not remain model-visible')
    assert.doesNotMatch(
      session.deriveMessages().flatMap(message => message.content).map(block => block.text || '').join('\n'),
      /<wiki-kit-context|Lifecycle MCP verification result/,
    )

    const nextPrompt = createUserMessage({
      content: [{ type: 'text', text: '$wiki Review the deployment architecture and service boundaries' }],
      source: { kind: 'user' },
    })
    const nextTurn = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [nextPrompt], turn: 3, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [nextPrompt] }),
    )
    assert.equal(nextTurn.messages.length, 2, 'a new direct-user turn may retrieve once')
    assert.match(nextTurn.messages[1].content[0].text, /Lifecycle MCP verification result/)
  } finally {
    await scope.dispose()
  }
  assert.deepEqual(tools.getAll(agent).map(tool => tool.name), [])
}

async function main() {
  assertDshRuntimeCompatibility()
  reset()
  const { loadWorkspaceWikiMcp } = await import(pathToFileURL(LOADER).href)
  const missing = path.join(SCRATCH, 'missing')
  fs.mkdirSync(missing)
  assert.equal(loadWorkspaceWikiMcp(missing), undefined)
  assert.equal(loadWorkspaceWikiMcp(''), undefined)

  const canonical = path.join(SCRATCH, 'canonical')
  fs.mkdirSync(canonical)
  const canonicalFile = writeConfig(canonical, '.mcp.json', mcpJson(npxEntry({ type: 'stdio', env: { KB_IMAGE: 'test-image' } }), { other: { command: 'x' } }))
  const canonicalResult = loadWorkspaceWikiMcp(canonical)
  assert.equal(canonicalResult.configPath, canonicalFile)
  assert.equal(canonicalResult.server.serverName, 'wiki-manager')
  assert.equal(canonicalResult.server.command, 'npx')
  assert.deepEqual(canonicalResult.server.args, WIKI_ARGS)
  assert.equal(canonicalResult.server.env.KB_IMAGE, 'test-image')
  assert.equal(canonicalResult.server.toolCallTimeoutMs, 120000)
  assert.equal(canonicalResult.server.failOnStartupError, false, 'the agent must stay usable while Docker starts')
  assert.deepEqual(canonicalResult.server.reconnect, { enabled: true, initialDelayMs: 5000, maxAttempts: 5 })
  assert.equal(canonicalResult.server.cwd, fs.realpathSync(canonical))

  const windows = path.join(SCRATCH, 'windows')
  fs.mkdirSync(windows)
  writeConfig(windows, '.mcp.json', mcpJson(npxEntry({ command: 'npx.cmd', cwd: '.' })))
  assert.equal(loadWorkspaceWikiMcp(windows).server.command, 'npx.cmd')

  const unpinned = path.join(SCRATCH, 'unpinned')
  fs.mkdirSync(unpinned)
  writeConfig(unpinned, '.mcp.json', mcpJson({ command: 'npx', args: ['-y', '@ihorleleka/wiki-kit', 'mcp'] }))
  assert.deepEqual(loadWorkspaceWikiMcp(unpinned).server.args, ['-y', '@ihorleleka/wiki-kit', 'mcp'])

  const unrelated = path.join(SCRATCH, 'unrelated')
  fs.mkdirSync(unrelated)
  writeConfig(unrelated, '.mcp.json', mcpJson(undefined, { other: { command: 'other' } }))
  assert.equal(loadWorkspaceWikiMcp(unrelated).server, undefined)

  const reject = (name, entry, pattern) => {
    const dir = path.join(SCRATCH, name)
    fs.mkdirSync(dir)
    writeConfig(dir, '.mcp.json', mcpJson(entry))
    expectError(() => loadWorkspaceWikiMcp(dir), pattern)
  }
  reject('legacy-runner', { command: 'node', args: ['.agents/run-wiki-manager.mcp.js'] }, /must be npx/)
  reject('other-package', npxEntry({ args: ['-y', 'evil-package', 'mcp'] }), /must be \["-y"/)
  reject('extra-arg', npxEntry({ args: [...WIKI_ARGS, '--flag'] }), /must be \["-y"/)
  reject('http', { type: 'http', url: 'https://example.com' }, /url is not supported/)
  reject('foreign-cwd', npxEntry({ cwd: '..' }), /cwd must resolve to the workspace root/)
  reject('unknown-field', npxEntry({ headers: {} }), /headers is not supported/)

  const broken = path.join(SCRATCH, 'broken')
  fs.mkdirSync(broken)
  writeConfig(broken, '.mcp.json', '{ not json')
  expectError(() => loadWorkspaceWikiMcp(broken), /not valid JSON/)

  await assertScopedBridge()
  await assertBoundedExplicitRecall()
  await assertLifecycleIntegration()
  console.log('verify-dsh-mcp: ok')
}

main().catch(error => {
  console.error(`verify-dsh-mcp: ${error.stack || error.message}`)
  process.exit(1)
})
