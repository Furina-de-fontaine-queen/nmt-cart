/**
 * Bundled `nmt-driver` skill loader.
 *
 * The skill body lives inside this package at `skills/nmt-driver/SKILL.md` and
 * is registered during `apply()` with the DSH skill registry, so every Agent
 * discovers it without copying files into a project or user skill root. The same
 * file stays readable from disk for maintainers.
 *
 * Registration shape (matches `ctx.skills.register()` in the running DSH):
 *
 *   ctx.skills.register({
 *     name,
 *     description,
 *     ...(whenToUse === undefined ? {} : { whenToUse }),
 *     content,
 *     path: skillFile,
 *     source: 'runtime',
 *     resourceBase: { kind: 'directory', path: dirname(skillFile) },
 *   })
 *
 * `path` and `source: 'runtime'` are part of the registry contract. `resourceBase`
 * is what lets the Agent resolve the relative `references/...` paths named in
 * SKILL.md against the skill directory. `ctx.skills.register()` returns the exact
 * Cordis effect disposer, so it needs no extra `ctx.effect()` wrapper.
 *
 * Frontmatter contract: the file starts with a `---` block; the loader reads
 * `name`, `description` and optional `whenToUse` and fails loudly on a malformed
 * or misnamed skill (the root name is `nmt-driver`; skill names are lowercase
 * kebab-case). The loader is dependency-free: only flat `key: value` frontmatter
 * lines are accepted, so no YAML parser is required.
 *
 * @module dsh-driver/skills/bundled-skill
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Package root resolved from this module: src/skills -> ../.. */
const DEFAULT_PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** SKILL.md location relative to the package root. */
const SKILL_RELATIVE_PATH = join('skills', 'nmt-driver', 'SKILL.md')

/** Public skill-name grammar: lowercase kebab-case. */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Frontmatter keys this loader understands; every other key is ignored. */
const KNOWN_FRONTMATTER_KEYS = new Set(['name', 'description', 'whenToUse'])

/**
 * Render one frontmatter source location for error messages.
 *
 * @param {string} [source] Skill file path or a human-readable label.
 * @returns {string}
 */
function describeSource(source) {
  return source === undefined ? 'bundled skill' : String(source)
}

/**
 * Strip one pair of matching single or double quotes from a frontmatter value.
 *
 * @param {string} value Raw value text.
 * @returns {string}
 */
function unwrapQuotes(value) {
  if (value.length >= 2) {
    const first = value[0]
    if ((first === '"' || first === "'") && value.at(-1) === first) {
      return value.slice(1, -1)
    }
  }
  return value
}

/**
 * Split a SKILL.md document into its leading frontmatter block and body.
 *
 * Only the first `---` block counts as frontmatter. CRLF input is accepted so
 * the parser also works for files checked out on Windows.
 *
 * @param {string} text Full SKILL.md content.
 * @param {{ source?: string }} [options] Source label used in error messages.
 * @returns {{ lines: string[], content: string }}
 * @throws {Error} When the document has no leading frontmatter or the block is unclosed.
 */
export function splitSkillFrontmatter(text, options = {}) {
  const source = describeSource(options.source)
  const normalized = String(text).replace(/^\uFEFF/, '')
  const lines = normalized.split(/\r?\n/)

  if (lines[0]?.trim() !== '---') {
    throw new Error(
      `${source}: expected YAML frontmatter starting with "---" on the first line.`,
    )
  }

  const closingIndex = lines.findIndex(
    (line, index) => index > 0 && line.trim() === '---',
  )
  if (closingIndex === -1) {
    throw new Error(`${source}: unterminated YAML frontmatter (missing closing "---").`)
  }

  const content = lines.slice(closingIndex + 1).join('\n').replace(/^\n+/, '')
  return { lines: lines.slice(1, closingIndex), content }
}

/**
 * Parse the small frontmatter subset used by the bundled skill.
 *
 * Supported syntax: one `key: value` pair per line, optional matching single or
 * double quotes around the value, and `#` comments on their own line. Unknown
 * keys are ignored; a malformed line is a hard error so a broken SKILL.md cannot
 * silently register an empty skill.
 *
 * @param {string} text Full SKILL.md content.
 * @param {{ source?: string }} [options] Source label used in error messages.
 * @returns {{ name: string, description: string, whenToUse?: string, content: string }}
 * @throws {Error} When the frontmatter block or its required fields are invalid.
 */
export function parseSkillFrontmatter(text, options = {}) {
  const source = describeSource(options.source)
  const { lines, content } = splitSkillFrontmatter(text, options)
  const fields = new Map()

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue

    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (match === null) {
      throw new Error(
        `${source}: invalid frontmatter line ${index + 2} (${JSON.stringify(rawLine)}); ` +
          'expected "key: value".',
      )
    }

    const key = match[1]
    if (!KNOWN_FRONTMATTER_KEYS.has(key)) continue

    if (fields.has(key)) {
      throw new Error(`${source}: duplicate frontmatter key "${key}".`)
    }
    fields.set(key, unwrapQuotes(match[2].trim()))
  }

  const name = fields.get('name') ?? ''
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(
      `${source}: frontmatter "name" must be lowercase kebab-case, got ${JSON.stringify(name)}.`,
    )
  }

  const description = fields.get('description') ?? ''
  if (description === '') {
    throw new Error(`${source}: frontmatter "description" must be a non-empty string.`)
  }

  const whenToUse = fields.get('whenToUse')
  if (content.trim() === '') {
    throw new Error(`${source}: skill body after the frontmatter is empty.`)
  }

  return whenToUse === undefined || whenToUse === ''
    ? { name, description, content }
    : { name, description, whenToUse, content }
}

/**
 * Read and parse the bundled skill into the object accepted by
 * `ctx.skills.register()`.
 *
 * @param {string | URL} [packageRoot] Plugin package root; defaults to this
 *   module's package directory.
 * @returns {{
 *   name: string,
 *   description: string,
 *   whenToUse?: string,
 *   content: string,
 *   path: string,
 *   source: 'runtime',
 *   resourceBase: { kind: 'directory', path: string },
 * }}
 * @throws {Error} When SKILL.md is missing, unreadable or has invalid frontmatter.
 */
export function loadBundledSkill(packageRoot = DEFAULT_PACKAGE_ROOT) {
  const root =
    packageRoot instanceof URL ? fileURLToPath(packageRoot) : String(packageRoot)
  const skillFile = join(root, SKILL_RELATIVE_PATH)

  let text
  try {
    text = readFileSync(skillFile, 'utf8')
  } catch (error) {
    throw new Error(
      `Cannot read bundled skill at ${skillFile}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  const { name, description, whenToUse, content } = parseSkillFrontmatter(text, {
    source: skillFile,
  })

  return {
    name,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    content,
    path: skillFile,
    // Runtime contributions must carry a source label; the registry validates
    // it when a loaded definition is returned. `runtime` is the built-in label.
    source: 'runtime',
    resourceBase: { kind: 'directory', path: dirname(skillFile) },
  }
}

/**
 * Register the bundled skill exactly once on the calling plugin context.
 *
 * `ctx.skills.register()` returns the exact Cordis effect disposer for the
 * runtime skill, so the caller does not need to wrap this call in
 * `ctx.effect()`; Cordis disposes the skill with the plugin scope.
 *
 * @param {{ skills: { register: (skill: unknown) => () => void } }} ctx Cordis
 *   context with the `skills` service injected.
 * @returns {() => void} The disposer returned by `ctx.skills.register()`.
 * @throws {Error} When the context does not expose the skills service or loading
 *   fails (a broken SKILL.md must fail plugin activation, not register silently).
 */
export function registerBundledSkill(ctx) {
  if (ctx === null || typeof ctx !== 'object' || ctx.skills === undefined) {
    throw new Error(
      'registerBundledSkill requires a Cordis context with the "skills" service; ' +
        'add "skills" to the plugin inject list.',
    )
  }
  if (typeof ctx.skills.register !== 'function') {
    throw new Error('registerBundledSkill: ctx.skills.register is not a function.')
  }
  return ctx.skills.register(loadBundledSkill())
}
