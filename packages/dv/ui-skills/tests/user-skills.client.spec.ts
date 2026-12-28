// @vitest-environment jsdom
/** Browser client calls for `/api/dv/skills*` routes and `DvApiError` decoding. */
import { describe, expect, it, vi } from 'vitest'
import { DvApiError } from '@dv/ui-kit/api.ts'
import { UserSkillsClient } from '../src/client/user-skills.ts'

describe('UserSkillsClient', () => {
  it('lists, uploads, imports, and deletes user skills with expected routes and bodies', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({ url, init })
      if (url === '/api/dv/skills') return Response.json([{ name: 'a', description: 'A', modelInvocable: true }])
      if (url.startsWith('/api/dv/skills/upload')) return Response.json({ name: 'a', description: 'A', modelInvocable: true })
      if (url.startsWith('/api/dv/skills/import')) {
        return Response.json({ plugin: 'a', skills: [{ name: 'a', description: 'A', modelInvocable: true, plugin: 'a' }] })
      }
      if (url.startsWith('/api/dv/skills/delete')) return Response.json({ name: 'a' })
      return new Response('not found', { status: 404 })
    })
    const client = new UserSkillsClient(fetchMock)
    expect(await client.list()).toEqual([{ name: 'a', description: 'A', modelInvocable: true }])
    const single = new File(['md'], 'SKILL.md')
    expect(await client.upload(single)).toEqual({ name: 'a', description: 'A', modelInvocable: true })
    expect(await client.importSkills([new File(['zip'], 'pack.zip')])).toMatchObject({ plugin: 'a' })
    expect(await client.importSkills([single, new File(['md2'], 'b.md')])).toMatchObject({ plugin: 'a' })
    expect(await client.remove('a')).toEqual({ name: 'a' })

    expect(calls.map(call => call.url)).toEqual([
      '/api/dv/skills',
      '/api/dv/skills/upload?filename=SKILL.md',
      '/api/dv/skills/import?filename=pack.zip',
      '/api/dv/skills/import',
      '/api/dv/skills/delete?name=a',
    ])
    expect(calls[3]?.init?.body).toBeInstanceOf(FormData)
  })

  it('decodes server JSON errors into DvApiError with status and code', async () => {
    const client = new UserSkillsClient(async () => Response.json(
      { error: 'SKILL.md is missing', code: 'invalid_skill' },
      { status: 400 },
    ))
    await expect(client.upload(new File(['bad'], 'bad.md'))).rejects.toEqual(
      new DvApiError(400, 'SKILL.md is missing', 'invalid_skill'),
    )
    const fallback = new UserSkillsClient(async () => new Response('boom', { status: 500 }))
    await expect(fallback.list()).rejects.toEqual(new DvApiError(500, 'HTTP 500', null))
    const primitive = new UserSkillsClient(async () => Response.json(null, { status: 400 }))
    await expect(primitive.list()).rejects.toEqual(new DvApiError(400, 'HTTP 400', null))
  })

  it('uses global fetch by default when no custom fetchImpl is supplied', async () => {
    const fetchMock = vi.fn(async () => Response.json([{ name: 'default-fetch', description: 'D', modelInvocable: true }]))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const client = new UserSkillsClient()
      expect(await client.list()).toEqual([{ name: 'default-fetch', description: 'D', modelInvocable: true }])
      expect(fetchMock).toHaveBeenCalledWith('/api/dv/skills', undefined)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
