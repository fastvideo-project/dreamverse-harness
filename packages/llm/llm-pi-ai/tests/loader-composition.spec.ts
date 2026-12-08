/** Profile patch edits and credential updates reach the next real adapter request. */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime, { CONTEXT_WINDOW_EXCEEDED_CODE, createMessage, createUserMessage, ReasoningEffortId, userAgent } from '@deepseek-ai/dsh-llm'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { profileComposition } from '../../../settings/settings/tests/profile-composition.ts'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

/** One text block, then a tool call truncated by the output-token ceiling. */
const truncatedToolCallEvents = [
  '{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{"content":"partial"},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"echo","arguments":"{\\"text\\":"}}]},"index":0,"finish_reason":null}]}',
  '{"choices":[{"delta":{},"index":0,"finish_reason":"length"}],"usage":{"prompt_tokens":3,"completion_tokens":4}}',
  '[DONE]',
]

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  await closeMockServers()
  vi.unstubAllEnvs()
})

/** Boot the dormant composition: a bare `llm-pi-ai` row with no config at all. */
async function loadComposition(): Promise<{ ctx: Context; settingsPath: string }> {
  root = await mkdtemp(join(tmpdir(), 'dsh-pi-composition-'))
  await writeFile(join(root, '.credentials.yaml'), 'version: 1\nrefs:\n  PI_COMPOSITION_KEY: key-from-store\n', { mode: 0o600 })

  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    '- id: llm',
    "  name: 'test-llm-service'",
    '- id: credentials',
    "  name: '@deepseek-ai/dsh-credentials-local'",
    '  config:',
    `    path: ${JSON.stringify(join(root, '.credentials.yaml'))}`,
    '    debounceMs: 10',
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['test-llm-service', LlmRuntime],
    ['@deepseek-ai/dsh-credentials-local', LocalCredentialProvider],
    ['@deepseek-ai/dsh-llm-pi-ai', LlmPiAi],
  ])
  const internal: ModuleLoaderV2 = {
    version: 'v2',
    loadCache: new Map(),
    import: (specifier: string) => {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return Promise.resolve(modules.get(specifier))
    },
    register(): never { throw new Error('unexpected module hook registration') },
    getOrCreateModuleJob(): never { throw new Error('unexpected module job creation') },
    resolveSync(): never { throw new Error('unexpected synchronous module resolution') },
    load(): never { throw new Error('unexpected module load') },
  }
  ctx.loader.internal = internal
  const patchPath = await profileComposition(ctx, root, configPath)
  return { ctx, settingsPath: patchPath }
}

describe('llm-pi-ai real dormant composition', () => {
  it('surfaces an exhausted estimated context budget without sending a request', async () => {
    const server = await mockServer([])
    const { ctx, settingsPath } = await loadComposition()
    await writeFile(settingsPath, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      deepseek:',
      '        apiKeyEnv: PI_COMPOSITION_KEY',
      '        api: openai-completions',
      `        baseURL: ${server.url}`,
      '        models:',
      '          - id: budget-test',
      '            contextWindow: 8192',
      '            maxTokens: 128',
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toContain('deepseek')
    }, { timeout: 5000 })
    const result = await assemble(ctx, {
      model: 'budget-test',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'word '.repeat(10000) }],
        source: { kind: 'model', provider: 'deepseek', model: 'budget-test' },
      })],
    })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(server.requests).toHaveLength(0)
  }, 10_000)

  it('sends the Spark recipe’s reasoning budget and rejects a ceiling that would omit it', async () => {
    const server = await mockServer(Array.from({ length: 6 }, () => ({ events: textEvents })))
    const { ctx, settingsPath } = await loadComposition()
    const recipe = await readFile(new URL('../../../../scripts/video-harness/dgx-spark.md', import.meta.url), 'utf8')
    const serverWindow = recipe.match(/--max-model-len (\d+)/)?.[1]
    const configuration = recipe.match(/^- id: llm-pi-ai\n[\s\S]*?(?=^- id: dv-fastvideo$)/m)?.[0]
    if (serverWindow === undefined || configuration === undefined) throw new Error('Spark recipe LLM example missing')
    expect(configuration).toContain(`contextWindow: ${serverWindow}`)
    expect(recipe).toContain('DV_AGENT_REASONING=medium')
    await writeFile(settingsPath, configuration
      .replace('DV_DEEPSEEK_API_KEY', 'PI_COMPOSITION_KEY')
      .replace('http://127.0.0.1:8000/v1', server.url))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toContain('deepseek-local')
    }, { timeout: 5000 })

    const request = { provider: 'deepseek-local', model: 'qwen3.8-27b', messages: [] }
    const modelInfo = await ctx.llm.resolveModelInfo(request.provider, request.model)
    expect(modelInfo.reasoning?.defaultEffort).toBeUndefined()

    const auxiliary = await assemble(ctx, { ...request, maxTokens: 64 })
    expect(auxiliary.finish).toEqual({ kind: 'stop' })
    expect(server.requests[0]).toMatchObject({
      max_completion_tokens: 64,
      chat_template_kwargs: { enable_thinking: false },
    })
    expect(server.requests[0]).not.toHaveProperty('thinking_token_budget')

    await assemble(ctx, { ...request, reasoningEffort: ReasoningEffortId('medium') })
    expect(server.requests[1]).toMatchObject({
      max_completion_tokens: 8192,
      thinking_token_budget: 1024,
      chat_template_kwargs: { enable_thinking: true },
    })

    await assemble(ctx, { ...request, reasoningEffort: ReasoningEffortId('low') })
    expect(server.requests[2]).toMatchObject({ max_completion_tokens: 8192, thinking_token_budget: 512 })

    const reasoningEffort = ReasoningEffortId('high')
    await assemble(ctx, { ...request, reasoningEffort })
    expect(server.requests[3]).toMatchObject({ max_completion_tokens: 8192, thinking_token_budget: 2048 })

    await assemble(ctx, { ...request, reasoningEffort, maxTokens: 2048 })
    expect(server.requests[4]).toMatchObject({
      max_completion_tokens: 2048,
      thinking_token_budget: 1024,
    })

    const impossible = await assemble(ctx, { ...request, reasoningEffort, maxTokens: 1024 })
    expect(impossible.finish.kind).toBe('error')
    if (impossible.finish.kind !== 'error') throw new Error('expected an error finish')
    expect(impossible.finish.failure.code).toBe('INVALID_REQUEST')
    expect(impossible.finish.failure.message).toContain('Increase maxTokens')
    expect(server.requests).toHaveLength(5)

    await assemble(ctx, { ...request, reasoningEffort: ReasoningEffortId('off'), maxTokens: 128 })
    expect(server.requests[5]).toMatchObject({
      max_completion_tokens: 128,
      chat_template_kwargs: { enable_thinking: false },
    })
    expect(server.requests[5]).not.toHaveProperty('thinking_token_budget')
  })

  it('caps High mapped to xhigh for a 4,096-token reply with 35,500 input tokens', async () => {
    const server = await mockServer([
      {
        events: [
          '{"choices":[{"delta":{"reasoning_content":"unfinished thought"},"index":0,"finish_reason":null}]}',
          '{"choices":[{"delta":{},"index":0,"finish_reason":"length"}],"usage":{"prompt_tokens":35500,"completion_tokens":4096}}',
          '[DONE]',
        ],
      },
      { events: textEvents },
    ])
    const { ctx, settingsPath } = await loadComposition()
    const common = {
      apiKeyEnv: 'PI_COMPOSITION_KEY',
      api: 'openai-completions',
      baseURL: server.url,
      models: [{
        id: 'qwen3.8-27b',
        contextWindow: 65536,
        maxTokens: 4096,
        reasoningEfforts: { off: null, high: 'xhigh' },
      }],
    }
    await writeFile(settingsPath, JSON.stringify([{
      id: 'llm-pi-ai',
      config: {
        providers: {
          original: common,
          budgeted: {
            ...common,
            compat: { thinkingTokenBudgetField: 'thinking_token_budget' },
            thinkingBudgets: { high: 2048 },
          },
        },
      },
    }]))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['original', 'budgeted'])
    }, { timeout: 5000 })
    const model = 'qwen3.8-27b'
    const request = {
      model,
      reasoningEffort: ReasoningEffortId('high'),
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'word '.repeat(28400) }],
        source: { kind: 'user' },
      })],
    }

    const uncapped = await assemble(ctx, { ...request, provider: 'original' })
    expect(server.requests[0]).toMatchObject({ max_completion_tokens: 4096, reasoning_effort: 'xhigh' })
    expect(server.requests[0]).not.toHaveProperty('thinking_token_budget')
    expect(uncapped.finish).toEqual({ kind: 'max-tokens' })
    expect(uncapped.usage).toMatchObject({ inputTokens: 35500, outputTokens: 4096 })
    expect(uncapped.message.content).toEqual([{ type: 'reasoning', text: 'unfinished thought' }])

    const capped = await assemble(ctx, { ...request, provider: 'budgeted' })
    expect(server.requests[1]).toMatchObject({
      max_completion_tokens: 4096,
      reasoning_effort: 'xhigh',
      thinking_token_budget: 2048,
    })
    expect(capped.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(capped.finish).toEqual({ kind: 'stop' })
  })

  it('boots with zero routes and registers one the moment settings supply a profile', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ events: textEvents }])
    const { ctx, settingsPath } = await loadComposition()

    // The shipped posture: the adapter exists, no route does.
    expect(ctx.llm.listProviders()).toEqual([])

    // Exactly what the web Models page leaves on disk.
    await writeFile(settingsPath, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      deepseek:',
      '        apiKeyEnv: PI_COMPOSITION_KEY',
      `        baseURL: ${server.url}`,
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    }, { timeout: 5000 })

    const result = await assemble(ctx, { provider: 'deepseek', model: 'deepseek-v4-flash', messages: [] })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[0]?.authorization).toBe('Bearer key-from-store')
  })

  it('uses settings-only route headers for model discovery', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ body: JSON.stringify({ data: [{ id: 'acme-private' }] }) }])
    const { ctx, settingsPath } = await loadComposition()

    await writeFile(settingsPath, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      acme-gateway:',
      '        apiKeyEnv: PI_COMPOSITION_KEY',
      '        api: openai-completions',
      `        baseURL: ${server.url}`,
      '        headers:',
      '          X-Company-Code: private-tenant',
      '          Accept: text/plain',
      '          User-Agent: deployment-owned',
      '        models:',
      '          - id: acme-bootstrap',
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['acme-gateway'])
    }, { timeout: 5000 })

    await expect(ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'acme-gateway',
      baseURL: server.url,
      api: 'openai-completions',
    })).resolves.toEqual([{ id: 'acme-private', name: 'acme-private' }])
    expect(server.paths).toEqual(['/models'])
    expect(server.headers[0]?.['x-company-code']).toBe('private-tenant')
    expect(server.headers[0]?.authorization).toBe('Bearer key-from-store')
    expect(server.headers[0]?.accept).toBe('application/json')
    expect(server.headers[0]?.['user-agent']).toBe(userAgent())
  })

  it('continues natively after max-token assembly drops a tool call, with pruned replay metadata', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([
      { events: truncatedToolCallEvents },
      { events: textEvents },
    ])
    const { ctx, settingsPath } = await loadComposition()
    await writeFile(settingsPath, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      deepseek:',
      '        apiKeyEnv: PI_COMPOSITION_KEY',
      `        baseURL: ${server.url}`,
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    }, { timeout: 5000 })

    const truncated = await assemble(ctx, {
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      messages: [],
    })
    expect(truncated.finish).toEqual({ kind: 'max-tokens' })
    expect(truncated.message.content).toEqual([{ type: 'text', text: 'partial' }])
    expect(truncated.message.source).toEqual({
      kind: 'model',
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      replayState: {
        response: {
          kind: 'pi-ai',
          version: 2,
          api: 'openai-completions',
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          stopReason: 'length',
        },
        blocks: [{ type: 'text' }],
      },
    })

    const continued = await assemble(ctx, {
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      messages: [
        truncated.message,
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      ],
    })
    expect(continued.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1]).toMatchObject({
      messages: [
        { role: 'assistant', content: 'partial' },
        { role: 'user', content: 'continue' },
      ],
    })
    const followup = server.requests[1] as { messages?: unknown[] }
    expect(followup.messages?.[0]).not.toHaveProperty('tool_calls')
  })

  it('continues a legacy session whose stored replay state no longer matches its content', async () => {
    vi.stubEnv('PI_COMPOSITION_KEY', '')
    const server = await mockServer([{ events: textEvents }])
    const { ctx, settingsPath } = await loadComposition()
    await writeFile(settingsPath, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      deepseek:',
      '        apiKeyEnv: PI_COMPOSITION_KEY',
      `        baseURL: ${server.url}`,
      '',
    ].join('\n'))
    await vi.waitFor(() => {
      expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['deepseek'])
    }, { timeout: 5000 })

    // A pre-envelope session log entry: max-token assembly dropped the tool
    // call from content while the flat v1 state still describes both blocks.
    const poisoned = createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'partial' }],
      source: {
        kind: 'model',
        ...{
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
          replayState: {
            kind: 'pi-ai',
            version: 1,
            api: 'openai-completions',
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            stopReason: 'length',
            blocks: [{ type: 'text' }, { type: 'tool-call' }],
          },
        },
      },
    })
    const continued = await assemble(ctx, {
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      messages: [
        poisoned,
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      ],
    })
    expect(continued.finish).toEqual({ kind: 'stop' })
    expect(continued.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.requests[0]).toMatchObject({
      messages: [
        { role: 'assistant', content: 'partial' },
        { role: 'user', content: 'continue' },
      ],
    })
  })
})
