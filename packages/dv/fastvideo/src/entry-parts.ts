/**
 * The parts that the video entries of `@dv/fastvideo` and its audio entries of `./audio.ts` build the same way: the
 * prompt skill read from `skills/`, and the problems of a request's `extra` values.
 *
 * @module @dv/fastvideo/entry-parts
 */
import { readFileSync } from 'node:fs'
import { validateArgs, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ModelEntry, TaskId } from '@dv/models'

/** The prompt skill of one model and task: its name, its description, and its file in `skills/`. */
export interface SkillFile { name: string; description: string; file: string }

/**
 * The `promptSkill` of an entry.
 * @param skill - the skill and its file.
 * @returns the skill with the text of its file as `content`.
 * @throws Error when the file cannot be read.
 */
export function promptSkill(skill: SkillFile): NonNullable<ModelEntry['promptSkill']> {
  return {
    name: skill.name, description: skill.description,
    content: readFileSync(new URL(`../skills/${skill.file}`, import.meta.url), 'utf8'),
  }
}

/**
 * The problems of a request's `extra` values for a task: names the task does not take are refused in one sentence that
 * lists its parameters, and the values of known names are checked against their schema.
 * @param model - the model name.
 * @param task - the task.
 * @param schema - the task's extra parameters.
 * @param extra - the request's `extra` values.
 * @returns one sentence per problem; empty when the values are valid.
 */
export function extraProblems(model: string, task: TaskId, schema: ParameterSchemaSpec, extra: Record<string, unknown>): string[] {
  const known = Object.keys(schema)
  const unknown = Object.keys(extra).filter(name => !known.includes(name))
  if (unknown.length > 0) {
    return [`${model} has no extra parameter ${unknown.map(name => `\`${name}\``).join(', ')} for task ${task}; `
      + `its extra parameters: ${known.join(', ') || 'none'}.`]
  }
  return validateArgs(schema, extra).map(message => `extra${message.startsWith('.') ? '' : '.'}${message}.`)
}
