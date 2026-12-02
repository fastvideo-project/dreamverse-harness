import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader, { type ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Compaction from '@deepseek-ai/dsh-compaction-basic'
import LlmRuntime, { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { closeMockServers, mockServer, textEvents } from '../../../../../../packages/llm/llm-pi-ai/tests/mock-server.ts'

let root: string | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  await closeMockServers()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  vi.unstubAllEnvs()
})

async function loadLoop(baseURL: string): Promise<Context> {
  vi.stubEnv('PI_OUTPUT_TEST_KEY', 'test-key')
  root = await mkdtemp(join(tmpdir(), 'dsh-pi-output-budget-'))
  const configPath = join(root, 'cordis.yml')
  const plugins = [
    ['llm', LlmRuntime], ['sessions', SessionStore], ['session-projection', SessionProjectionRegistry],
    ['tools', ToolRuntime], ['system-prompt', SystemPrompt], ['agents', AgentRegistry],
    ['agent-loop', AgentLoop], ['pi-ai', PiAi], ['token-meter', TokenMeter], ['compaction', Compaction],
  ] as const
  const config = {
    'agent-loop': { agents: [] },
    'pi-ai': {
      providers: {
        gateway: {
          api: 'openai-completions',
          apiKeyEnv: 'PI_OUTPUT_TEST_KEY',
          baseURL,
          compat: { supportsThinkingTokenBudget: true },
          models: [
            { id: 'operator', contextWindow: 8192, maxTokens: 2048, reasoningEfforts: { high: 'high', off: null } },
            { id: 'summary', contextWindow: 32768, maxTokens: 2048 },
          ],
        },
      },
    },
    compaction: {
      auto: true, headroomTokens: 0, thresholdRatio: 1, retainTokens: 0,
      summarizationProvider: 'gateway', summarizationModel: 'summary', maxTokens: 2048,
      maxOverflowRetries: 1, compactionRetries: 0,
    },
  }
  await writeFile(configPath, JSON.stringify(plugins.map(([name]) => ({
    name, ...name in config ? { config: config[name as keyof typeof config] } : {},
  }))))

  const context = new Context()
  ctx = context
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>(plugins)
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
  context.loader.internal = internal
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  return context
}

function sse(delta: object, finishReason: string | null = null): string {
  return JSON.stringify({ choices: [{ delta, index: 0, finish_reason: finishReason }] })
}

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

const toolCall = {
  index: 0, id: 'call-1', type: 'function', function: { name: 'work', arguments: '{}' },
}

describe('pi-ai output budget through the real loop', () => {
  it.each(['answer', 'overflow', 'cancel'] as const)(
    'compacts a preflight overflow within the same step and observes %s',
    async (outcome) => {
      const overflowResponse = {
        status: 400,
        body: JSON.stringify({ error: { message: 'This model maximum context length is 8192 tokens', code: 'context_length_exceeded' } }),
      }
      const server = await mockServer([
        { events: [sse({ content: 'old detail '.repeat(300) }), sse({}, 'stop'), '[DONE]'] },
        outcome === 'cancel' ? { stall: true } : { events: textEvents },
        outcome === 'overflow' ? overflowResponse : { events: textEvents },
      ])
      const context = await loadLoop(server.url)
      const agent = await context.agentLoop.create(SessionId('budget-recovery'), {
        provider: 'gateway', model: 'operator', reasoningEffort: ReasoningEffortId('high'),
      })
      agent.followup(user('old question '.repeat(270)))
      await agent.whenIdle()
      expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
        type: 'turn/end', data: { reason: { kind: 'completed' } },
      })

      agent.followup(user('current question '.repeat(420)))
      if (outcome === 'cancel') {
        await vi.waitFor(() => { expect(server.requests).toHaveLength(2) })
        agent.cancel({ kind: 'user' })
      }
      await agent.whenIdle()

      const log = agent.session.snapshotEvents()
      expect(log.filter(event => event.type === 'compaction/start')).toHaveLength(1)
      const attempts = log.filter(event => event.type === 'assistant/attempt')
      expect(attempts).toHaveLength(outcome === 'overflow' ? 2 : 1)
      expect(JSON.stringify(attempts[0]?.data.stream)).toMatch(/only \d+ output tokens/)
      expect(server.requests).toMatchObject(outcome === 'cancel'
        ? [{ model: 'operator' }, { model: 'summary' }]
        : [{ model: 'operator' }, { model: 'summary' }, { model: 'operator' }])
      if (outcome === 'cancel') {
        expect(log.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
      } else if (outcome === 'overflow') {
        expect(log.at(-1)).toMatchObject({
          type: 'turn/end', data: { reason: { kind: 'error', error: { code: CONTEXT_WINDOW_EXCEEDED_CODE } } },
        })
      } else {
        expect(JSON.stringify(server.requests[2])).toContain('<compacted-summary>')
        expect(JSON.stringify(server.requests[2])).not.toContain('old question')
        expect(log.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
    },
  )

  it('stops on each actual length finish and executes only a complete later tool call', async () => {
    const thought = sse({ reasoning_content: 'unfinished thought' })
    const server = await mockServer([
      { events: [thought, sse({}, 'length'), '[DONE]'] },
      { events: [thought, sse({}, 'length'), '[DONE]'] },
      { events: [sse({ content: 'answer prefix' }), sse({ tool_calls: [toolCall] }), sse({}, 'length'), '[DONE]'] },
      { events: [sse({ tool_calls: [toolCall] }), sse({}, 'tool_calls'), '[DONE]'] },
      { events: textEvents },
    ])
    const context = await loadLoop(server.url)
    const execute = vi.fn(async () => [{ type: 'text', text: 'work result' } as const])
    context.tools.register(defineContentToolFixture({
      name: 'work', description: 'Do the requested work', parameters: {}, execute,
    }))
    const agent = await context.agentLoop.create(SessionId('actual-truncation'), {
      provider: 'gateway', model: 'operator', reasoningEffort: ReasoningEffortId('high'),
    })
    for (const prompt of ['start', 'continue', 'continue']) {
      agent.followup(user(prompt))
      await agent.whenIdle()
      expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
        type: 'turn/end', data: { reason: { kind: 'max-tokens' } },
      })
    }
    expect(server.requests).toHaveLength(3)
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.stringify(server.requests)).not.toContain('unfinished thought')
    expect(JSON.stringify(agent.session.snapshotEvents())).toContain('unfinished thought')

    agent.followup(user('continue'))
    await agent.whenIdle()
    expect(execute).toHaveBeenCalledOnce()
    const fourthMessages = (server.requests[3] as { messages?: { role?: string; content?: string }[] } | undefined)?.messages ?? []
    expect(fourthMessages).toContainEqual({ role: 'assistant', content: 'answer prefix' })
    const fifthMessages = (server.requests[4] as {
      messages?: { role?: string; tool_calls?: { id?: string }[]; tool_call_id?: string }[]
    } | undefined)?.messages ?? []
    expect(fifthMessages.some(message =>
      message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'call-1'))).toBe(true)
    expect(fifthMessages.some(message => message.role === 'tool' && message.tool_call_id === 'call-1')).toBe(true)
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
      type: 'turn/end', data: { reason: { kind: 'completed' } },
    })
  })
})
