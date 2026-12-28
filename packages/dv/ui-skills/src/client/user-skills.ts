/**
 * Browser client for `@dv/user-skills`'s authenticated `/api/dv/skills*` HTTP routes.
 *
 * @module @dv/ui-skills/user-skills
 */
import { DvApiError } from '@dv/ui-kit/api.ts'

/** Metadata of a skill saved in the user's persistent library. */
export interface UserSkillEntry {
  name: string
  description: string
  modelInvocable: boolean
  /** Plugin name for a skill imported as part of a group. */
  plugin?: string
}

/** Skills installed from one selection, with their plugin name for a multi-skill import. */
export interface UserSkillImport {
  skills: UserSkillEntry[]
  plugin?: string
}

/** Decode a JSON response, turning error HTTP statuses into {@link DvApiError}. */
async function decode<T>(response: Response): Promise<T> {
  const body: unknown = await response.json().catch(() => ({}))
  if (!response.ok) {
    const fields = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
    const reason = typeof fields['error'] === 'string' ? fields['error'] : `HTTP ${String(response.status)}`
    throw new DvApiError(response.status, reason, typeof fields['code'] === 'string' ? fields['code'] : null)
  }
  return body as T
}

/** Same-origin HTTP client for listing, uploading, importing, and deleting user-uploaded skills. */
export class UserSkillsClient {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  /** @returns the saved user skill library, including before the first chat exists. */
  async list(): Promise<UserSkillEntry[]> {
    return decode<UserSkillEntry[]>(await this.fetchImpl('/api/dv/skills'))
  }

  /** @param file - Markdown instructions or a single-skill ZIP bundle.
   * @returns installed metadata after the server commits the bundle.
   */
  async upload(file: File): Promise<UserSkillEntry> {
    const response = await this.fetchImpl(`/api/dv/skills/upload?${new URLSearchParams({ filename: file.name })}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file,
    })
    return decode<UserSkillEntry>(response)
  }

  /** @param files - Markdown instructions and ZIP skill bundles selected together.
   * @returns the saved skills and, for multiple skills, their registered plugin.
   */
  async importSkills(files: readonly File[]): Promise<UserSkillImport> {
    const route = '/api/dv/skills/import'
    const [first] = files
    if (files.length === 1 && first !== undefined) {
      const response = await this.fetchImpl(`${route}?${new URLSearchParams({ filename: first.name })}`, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: first,
      })
      return decode<UserSkillImport>(response)
    }
    const form = new FormData()
    for (const file of files) form.append('file', file)
    const response = await this.fetchImpl(route, { method: 'POST', body: form })
    return decode<UserSkillImport>(response)
  }

  /** @param name - skill from the persistent user library.
   * @returns the deleted skill name.
   */
  async remove(name: string): Promise<{ name: string }> {
    const response = await this.fetchImpl(`/api/dv/skills/delete?${new URLSearchParams({ name })}`, { method: 'POST' })
    return decode<{ name: string }>(response)
  }
}
