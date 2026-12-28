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

/** The fields of a skill written or edited on the Skills page. */
export interface UserSkillText {
  name: string
  description: string
  instructions: string
}

/** A saved skill as the editor reads it: its fields and the path of its SKILL.md on the harness machine. */
export interface SavedUserSkillText extends UserSkillText {
  path: string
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

/** Same-origin HTTP client for listing, reading, writing, uploading, importing, and deleting user-uploaded skills. */
export class UserSkillsClient {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  /**
   * List the saved user skill library.
   * @returns the saved skills, including before the first chat exists.
   */
  async list(): Promise<UserSkillEntry[]> {
    return decode<UserSkillEntry[]>(await this.fetchImpl('/api/dv/skills'))
  }

  /**
   * Upload one skill file.
   * @param file - Markdown instructions or a single-skill ZIP bundle.
   * @returns installed metadata after the server commits the bundle.
   */
  async upload(file: File): Promise<UserSkillEntry> {
    const response = await this.fetchImpl(`/api/dv/skills/upload?${new URLSearchParams({ filename: file.name })}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file,
    })
    return decode<UserSkillEntry>(response)
  }

  /**
   * Import a selection of skill files; several skills register as one skill plugin.
   * @param files - Markdown instructions and ZIP skill bundles selected together.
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

  /**
   * Read one saved skill for the editor.
   * @param name - a saved skill's name.
   * @returns its name, description, instructions, and the path of its SKILL.md.
   */
  async read(name: string): Promise<SavedUserSkillText> {
    return decode<SavedUserSkillText>(await this.fetchImpl(`/api/dv/skills/read?${new URLSearchParams({ name })}`))
  }

  /**
   * Save a new skill written on the Skills page.
   * @param text - the new skill's name, description and instructions.
   * @returns saved metadata; a name already used is refused.
   */
  async create(text: UserSkillText): Promise<UserSkillEntry> {
    return decode<UserSkillEntry>(await this.fetchImpl('/api/dv/skills/create', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(text),
    }))
  }

  /**
   * Replace a saved skill's description and instructions; its name stays.
   * @param text - a saved skill's name, and its new description and instructions.
   * @returns saved metadata.
   */
  async update(text: UserSkillText): Promise<UserSkillEntry> {
    return decode<UserSkillEntry>(await this.fetchImpl('/api/dv/skills/update', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(text),
    }))
  }

  /**
   * Delete one saved skill, and its skill plugin with its last member.
   * @param name - skill from the persistent user library.
   * @returns the deleted skill name.
   */
  async remove(name: string): Promise<{ name: string }> {
    const response = await this.fetchImpl(`/api/dv/skills/delete?${new URLSearchParams({ name })}`, { method: 'POST' })
    return decode<{ name: string }>(response)
  }
}
