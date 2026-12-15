import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComfyClient } from '../src/client.ts'

const output = { node: 'save', field: 'images' }
const baseUrl = 'http://comfy.test/'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.doUnmock('../src/fasth3-v2.manifest.json')
})

function fetchStub() {
  const fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function acceptAndReport(history: (id: string) => unknown) {
  const fetchMock = fetchStub()
  let id = ''
  fetchMock.mockImplementationOnce((_url, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON submission.')
    const submission = JSON.parse(init.body) as { prompt_id: string }
    id = submission.prompt_id
    return Promise.resolve(Response.json({ prompt_id: id }))
  })
  fetchMock.mockImplementationOnce(() => Promise.resolve(Response.json(history(id))))
  return fetchMock
}

describe('ComfyUI worker protocol', () => {
  it.each(['bad URL', 'file:///models', 'http://user@comfy.test', 'http://user:pass@comfy.test', 'http://comfy.test/?q=1',
    'http://comfy.test/#here'])('refuses the URL %s', (url) => {
    expect(() => new ComfyClient(url)).toThrow('baseUrl must be an HTTP(S) URL')
  })

  it('refuses an endpoint that responds with a different health format', async () => {
    const fetchMock = fetchStub().mockResolvedValueOnce(Response.json({ status: 'healthy' }))
    await expect(new ComfyClient(baseUrl).checkReady()).rejects.toThrow('invalid system status')
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(new URL('http://comfy.test/system_stats'))
  })

  it.each([
    ['upstream response', 'returned HTTP 502: upstream response'],
    ['', 'returned HTTP 502.'],
    [JSON.stringify({ error: { details: 'Server is stopping' } }), 'returned HTTP 502: Server is stopping'],
    [JSON.stringify({ error: { message: '' }, node_errors: { save: {} } }), '"node_errors":{"save":{}}'],
    [JSON.stringify({ node_errors: { save: { errors: [{}] } } }), 'returned HTTP 502: node save'],
  ])('keeps the error detail returned by the worker', async (body, expected) => {
    fetchStub().mockResolvedValueOnce(new Response(body, { status: 502 }))
    await expect(new ComfyClient(baseUrl).render({}, output)).rejects.toThrow(expected)
  })

  it('refuses an unrelated prompt ID', async () => {
    fetchStub().mockResolvedValueOnce(Response.json({ prompt_id: 'elsewhere' }))
    await expect(new ComfyClient(baseUrl).render({}, output)).rejects.toThrow('unexpected prompt ID')
  })

  it('refuses history in the wrong format', async () => {
    acceptAndReport(() => [])
    await expect(new ComfyClient(baseUrl).render({}, output)).rejects.toThrow('invalid job history')
  })

  it('reports a terminal error even when ComfyUI has no node diagnostic', async () => {
    acceptAndReport(id => ({ [id]: { status: { status_str: 'error' } } }))
    await expect(new ComfyClient(baseUrl).render({}, output)).rejects.toThrow(/job [\w-]+ failed\./)
  })

  it('refuses missing bytes even when ComfyUI returned a saved file descriptor', async () => {
    acceptAndReport(id => ({ [id]: { status: { status_str: 'success' }, outputs: {
      save: { images: [{ type: 'output', subfolder: '', filename: 'clip.mp4' }] },
    } } })).mockResolvedValueOnce(new Response())
    await expect(new ComfyClient(baseUrl).render({}, output)).rejects.toThrow('empty video')
  })

  it('reports the job deadline even when cancellation loses its connection', async () => {
    const deadline = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const fetchMock = fetchStub().mockImplementationOnce(() => {
      deadline.abort()
      return Promise.reject(new Error('Request aborted'))
    }).mockRejectedValueOnce(new Error('offline'))
    await expect(new ComfyClient(baseUrl).render({}, output)).rejects.toThrow('did not finish the render within 1800000 ms')
    const cancellation = fetchMock.mock.calls[1]?.[0]
    expect(cancellation instanceof URL ? cancellation.href : cancellation).toMatch(/^http:\/\/comfy\.test\/api\/jobs\/[\w-]+\/cancel$/)
  })

  it('sends partial_execution_targets, suffixes filename_prefix, and extracts key-agnostic metadata.kind outputs', async () => {
    const fetchMock = fetchStub()
    let submittedBody: Record<string, unknown> = {}
    let id = ''
    fetchMock.mockImplementationOnce((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected JSON body.')
      submittedBody = JSON.parse(init.body) as Record<string, unknown>
      id = typeof submittedBody['prompt_id'] === 'string' ? submittedBody['prompt_id'] : ''
      return Promise.resolve(Response.json({ prompt_id: id, node_errors: {} }))
    })
    fetchMock.mockImplementationOnce(() => Promise.resolve(Response.json({
      [id]: {
        status: { status_str: 'success' },
        outputs: {
          preview: { images: [{ type: 'temp', subfolder: '', filename: 'preview.png' }] },
          save: {
            gifs: [{ type: 'output', subfolder: '', filename: 'render_00001.bin', metadata: { kind: 'video' } }],
          },
        },
      },
    })))
    fetchMock.mockResolvedValueOnce(new Response(Buffer.from('fake-mp4-bytes')))

    const graph = { save: { class_type: 'SaveVideo', inputs: { filename_prefix: 'video/clip' } } }
    const out = await new ComfyClient(baseUrl).renderArtifact(graph, { node: 'save', field: 'images' }, 'video')
    expect(submittedBody['partial_execution_targets']).toEqual(['save'])
    const prompt = submittedBody['prompt'] as Record<string, { inputs: Record<string, unknown> }>
    expect(prompt['save']?.inputs['filename_prefix']).toMatch(/^video\/clip_[a-z0-9]{8}$/iu)
    expect(out.filename).toBe('render_00001.bin')
  })

  it('surfaces HTTP 200 node_errors with truncated combo lists and falls back to /interrupt on 404 cancel', async () => {
    const fetchMock = fetchStub()
    fetchMock.mockImplementationOnce((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected JSON body.')
      const parsed = JSON.parse(init.body) as { prompt_id: string }
      return Promise.resolve(Response.json({
        prompt_id: parsed.prompt_id,
        node_errors: {
          '127': {
            errors: [{ details: 'unet_name: bad.safetensors not in [a.safetensors, b.safetensors, c.safetensors]' }],
          },
        },
      }))
    })
    await expect(new ComfyClient(baseUrl).renderArtifact({}, output, 'image'))
      .rejects.toThrow('unet_name: bad.safetensors not in [installed options] in node 127')

    // 404 on /api/jobs/{id}/cancel triggers fallback to /interrupt.
    const abort = new AbortController()
    const cancelMock = fetchStub()
      .mockImplementationOnce(() => {
        abort.abort(new Error('user cancelled'))
        return Promise.reject(new Error('aborted'))
      })
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 200 }))
    await expect(new ComfyClient(baseUrl).renderArtifact({}, output, 'image', abort.signal))
      .rejects.toThrow('user cancelled')
    const fallbackUrl = cancelMock.mock.calls[2]?.[0]
    expect(fallbackUrl instanceof URL ? fallbackUrl.href : fallbackUrl).toBe('http://comfy.test/interrupt')
  })
})

it.each([{ node: 'missing', input: 'prompt' }, { node: '105:104', input: 'missing' }])(
  'identifies a binding that the curated graph is missing', async (binding) => {
    vi.resetModules()
    vi.doMock('../src/fasth3-v2.manifest.json', async (original) => {
      const { default: manifest } = await original<{ default: { inputs: Record<string, unknown> } }>()
      return { default: { ...manifest, inputs: { ...manifest.inputs, prompt: binding } } }
    })
    const { bindWorkflow } = await import('../src/workflow.ts')
    expect(() => bindWorkflow({
      prompt: 'A ferry', seed: 123, references: [], firstFrame: null, lastFrame: null, extra: {},
    })).toThrow(`${binding.node}.${binding.input}`)
  },
)

it('shares health checks and applies the configured timeouts to schema and upload calls', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  const client = new ComfyClient(baseUrl, { pollIntervalMs: 1, requestTimeoutMs: 500, objectInfoTimeoutMs: 600, jobTimeoutMs: 700 })
  const fetch = fetchStub().mockResolvedValueOnce(Response.json({ system: {}, devices: [1] }))
  await Promise.all([client.checkReady(), client.checkReady()])
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(timeout).toHaveBeenCalledWith(500)
  fetch.mockResolvedValueOnce(Response.json({ system: {}, devices: [] }))
  expect(await client.checkReady({ signal: new AbortController().signal })).toEqual({ deviceCount: 0 })
  fetch.mockResolvedValueOnce(Response.json([]))
  await expect(client.objectInfo()).rejects.toThrow('invalid object_info')
  expect(timeout).toHaveBeenCalledWith(600)
  for (const [response, expected] of [[Response.json({ A: 'B' }), { A: 'B' }], [Response.json([]), {}]] as const) {
    fetch.mockResolvedValueOnce(response)
    expect(await client.nodeReplacements()).toEqual(expected)
  }
  fetch.mockRejectedValueOnce(new Error('offline'))
  expect(await client.nodeReplacements()).toEqual({})
  const upload = () => client.uploadInput(Buffer.from('test'), '', '')
  fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(new Response('', { status: 400 }))
    .mockResolvedValueOnce(new Response('bad image', { status: 400 })).mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ name: 'foo.png', subfolder: '' }))
  await expect(upload()).rejects.toThrow('could not be reached')
  await expect(upload()).rejects.toThrow('HTTP 400.')
  await expect(upload()).rejects.toThrow('bad image')
  expect(await upload()).toMatch(/^dreamverse\/[a-f0-9]+\.bin$/)
  expect(await upload()).toBe('foo.png')
})

it.each(['webp', 'png', 'gif', 'mov', 'webm', 'mkv'])('downloads a saved %s only from an expanded child', async (ext) => {
  const filename = 'render.' + ext
  const fetch = acceptAndReport(id => ({ [id]: { status: { status_str: 'success' }, outputs: {
    save: { ui: true, images: [null, {}, { filename: '' }, { filename, type: 'temp' }, { filename, type: 'input' },
      { filename: 'song.wav' }, { filename, metadata: { kind: 'audio' } }] },
    'save:1': { images: [{ filename }, { filename }] },
    'save:2': { images: [{ filename, metadata: ['png', 'webp'].includes(ext) ? { kind: 'image' } : {} }] },
    unrelated: { images: [{ filename: 'ignored.mp4' }] },
  } } }))
  fetch.mockResolvedValueOnce(new Response('video'))
  expect(await new ComfyClient(baseUrl).renderArtifact(null, output, 'video')).toMatchObject({ filename, subfolder: '' })
})

it('reports missing outputs and worker error locations', async () => {
  const client = new ComfyClient(baseUrl)
  acceptAndReport(id => ({ [id]: { status: { status_str: 'success' } } }))
  await expect(client.render({}, output)).rejects.toThrow('did not save')
  acceptAndReport(id => ({ [id]: { status: { messages: [['execution_error', {
    node_id: '12', node_type: 'VAE', exception_message: 'failed',
  }]] } } }))
  await expect(client.render({}, output)).rejects.toThrow('VAE #12: failed')
})

it('prefers video over the same node’s cover image and refuses ambiguous video results', async () => {
  const client = new ComfyClient(baseUrl)
  for (const count of [1, 2]) {
    const fetch = acceptAndReport(id => ({ [id]: { status: { status_str: 'success' }, outputs: {
      save: { images: [{ filename: 'cover.png' }], videos: Array(count).fill({ filename: 'movie.mp4' }) },
    } } }))
    fetch.mockResolvedValueOnce(new Response('clip'))
    const result = client.renderArtifact({}, output, 'video')
    if (count === 1) await expect(result).resolves.toMatchObject({ filename: 'movie.mp4' })
    else await expect(result).rejects.toThrow('did not save one video')
  }
})
