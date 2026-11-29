/**
 * dsh-driver-agent-preset — Agent-preset boundary plugin.
 *
 * Mounted ONLY inside the `nmt-driver` agent preset (see ../cordis.patch.yml),
 * so this module runs in the preset's standing scope, not in the Host scope.
 * It contributes the three things a preset cannot get from the tool definitions
 * alone:
 *
 * 1. **Tool isolation.** Every Agent joining this preset inherits the Host
 *    tool registry; without a restriction it would see every tool the profile
 *    mounts elsewhere (bash, filesystem, web, skill, ...). `ctx.tools.restrict`
 *    applies an allow mask to the tools this scope INHERITS, so the mask keeps
 *    exactly the five `nmt_*` tools the dsh-driver Host plugin registers and
 *    hides everything else — presentation, lookup, and dispatch all read the
 *    same resolver, so hidden tools are also un-callable.
 *
 *    `restrict()` cannot hide tools another plugin registers into the Agent's
 *    OWN scope (the installed Agent Teams tool plugin does exactly that for
 *    every top-level session), so a monotonic `ctx.tools.guard` additionally
 *    denies every dispatch whose tool name is outside the plugin's set. The
 *    guard is a dispatch-level backstop: such tools may stay listed on a
 *    deployment that mounts Agent Teams, but they cannot run.
 *
 * 2. **The operation manual.** The preset deliberately mounts no `skill` tool,
 *    so the bundled `nmt-driver` skill body would never reach the model.
 *    Instead its `SKILL.md` body (frontmatter and maintainer comments stripped)
 *    is registered as an ordered system-prompt section, with interpolation
 *    disabled so the text is delivered literally.
 *
 * 3. **Native tool presentation.** `ctx.tools.presentAs('native')` pins this
 *    preset's Agents to one JSON schema per visible tool. Under a deployment-
 *    wide `ptc` tools mode the reserved `run_code` transport is appended AFTER
 *    restriction filtering and cannot be restricted, which would break the
 *    "only plugin tools" boundary; a nearer `native` declaration wins for these
 *    Agents while leaving other presets on the deployment default.
 *
 * Ordering and change handling: preset definitions mount eagerly during Host
 * startup, and the dsh-driver row that registers the `nmt_*` tools may activate
 * before or after this preset's tree. The restriction is therefore (re)built
 * on every `tools/change` event from the global tool surface. Until the driver
 * tools exist, an empty allow list is installed, which hides every inherited
 * tool — the safe default: a preset Agent can never see a non-`nmt_*` tool,
 * not even during a startup race or after the driver bundle is toggled.
 *
 * The restriction mask is released by the Cordis effect that created it, so
 * preset-revision disposal and HMR replacement lift it automatically.
 *
 * @module dsh-driver-agent-preset
 */

import { loadBundledSkill } from '../../src/skills/bundled-skill.js'
import { NMT_TOOL_NAMES } from '../../src/tool-names.js'

/** Cordis plugin name; independent of the bundle row id in cordis.patch.yml. */
export const name = 'dsh-driver-agent-preset-boundary'

/** The registries this plugin contributes to. */
export const inject = ['tools', 'systemPrompt']

/** System-prompt section carrying the bundled operation manual. */
const MANUAL_SECTION = Object.freeze({
  /** Unique name; a duplicate registration would throw. */
  name: 'nmt-driver:manual',
  /** After the persona (0), before the first-party policy sections (500+). */
  order: 300,
})

/** Appended below the skill body; explains why the referenced files are absent. */
const MANUAL_FOOTER = [
  '',
  '> 本预设不提供 `skill` 或文件读取工具，`references/` 下的详细资料无法读取；',
  '> 以上正文就是完整操作规程，请直接按它执行。',
].join('\n')

/**
 * The skill's trailing "## 详细资料" section only lists reference files this
 * preset cannot read (no `skill`/file tools), so it is dropped from the
 * injected manual. Matched only as the final section to avoid touching body
 * text that happens to mention the same heading.
 */
const REFERENCE_SECTION = /\n## 详细资料[\s\S]*$/

/**
 * Failure reason returned by the dispatch guard for any non-plugin tool.
 *
 * @param {string} toolName Attempted tool name.
 * @returns {string} Monotonic denial reason.
 */
function denialReason(toolName) {
  return (
    `dsh-driver-agent-preset: tool "${toolName}" is not available in the nmt-driver preset; ` +
    `only ${NMT_TOOL_NAMES.join(', ')} may be called`
  )
}

/**
 * Read the bundled skill body once at plugin activation.
 *
 * A missing or malformed `skills/nmt-driver/SKILL.md` must fail the preset mount
 * loudly (it is a packaging error), not silently compose an Agent without its
 * operating manual. Maintainer-only HTML comments are stripped: they belong to
 * the repository file, not to the model-visible system prompt.
 *
 * @returns {string} The manual text contributed to the system prompt.
 */
function loadManual() {
  const body = loadBundledSkill()
    .content.replace(/<!--[\s\S]*?-->/g, '')
    .replace(REFERENCE_SECTION, '')
    .trimEnd()
  return `${body}${MANUAL_FOOTER}`
}

/**
 * Names currently present in the GLOBAL tool surface.
 *
 * `schemas()` with no explicit scope argument resolves the global view, which
 * is pre-restriction. That is exactly what the allow-list validation expects:
 * `tools.restrict()` may only name inherited (not scope-local) tools.
 *
 * @param {object} tools The `ctx.tools` service.
 * @returns {Set<string>} Global tool names as currently registered.
 */
function globalToolNames(tools) {
  return new Set(tools.schemas().map((schema) => schema.name))
}

/**
 * Keep this scope's inherited-tool allow mask in sync with the live registry.
 *
 * @param {object} ctx Cordis context of the preset scope.
 * @returns {() => void} Disposer that stops following `tools/change`.
 */
function installToolBoundary(ctx) {
  /** Names of the last successfully installed mask; `null` before the first. */
  let installedSignature = null
  /** Disposer of the restriction currently in force. */
  let disposer
  /** Whether at least one allow mask was installed during this activation. */
  let everInstalled = false
  /** Guards against the `tools/change` notification that `restrict()` itself emits. */
  let syncing = false

  const sync = () => {
    if (syncing) return
    syncing = true
    try {
      const known = globalToolNames(ctx.tools)
      const allow = NMT_TOOL_NAMES.filter((toolName) => known.has(toolName))
      const signature = allow.join('\n')
      if (signature === installedSignature) return

      // Install the replacement BEFORE releasing the old mask so the visible
      // set can only shrink, never briefly widen during the swap.
      const next = ctx.tools.restrict({ allow })
      const previous = disposer
      disposer = next
      installedSignature = signature
      everInstalled = true
      previous?.()
    } catch (error) {
      // `tools/change` listeners are called synchronously by the registry that
      // emitted the event; throwing here would surface inside that unrelated
      // plugin. Fail closed instead: hide every inherited tool and retry on the
      // next change (this path is not expected with the allow/known filtering).
      let hidden = false
      try {
        const failClosed = ctx.tools.restrict({ allow: [] })
        disposer?.()
        disposer = failClosed
        installedSignature = ''
        everInstalled = true
        hidden = true
      } catch {
        // The registry itself is unusable; fall through to the decision below.
      }
      ctx.logger.warn(
        `dsh-driver-agent-preset: tool allowlist update failed, ${hidden ? 'inherited tools are hidden' : 'no mask could be installed'}: ${String(error)}`,
      )
      // Never compose an Agent with an unrestricted inherited tool surface:
      // if nothing was ever closed, fail the preset mount so the roster shows a
      // broken diagnostic instead of silently widening the tool set.
      if (!everInstalled) throw error
    } finally {
      syncing = false
    }
  }

  sync()
  return ctx.on('tools/change', sync)
}

/**
 * Activate the preset boundary.
 *
 * @param {object} ctx Cordis context with `tools` and `systemPrompt` injected.
 * @returns {void}
 */
export function apply(ctx) {
  // Pin tool presentation to native (one JSON schema per visible tool) for
  // every Agent joining this preset. A deployment-wide `ptc` tools mode would
  // otherwise append the reserved `run_code` transport AFTER restriction
  // filtering — it cannot be restricted by design — so the Agent would see a
  // non-plugin tool in a preset whose whole point is "only nmt_* tools". The
  // nearest declaration wins, so this scope's choice covers its Agents.
  ctx.tools.presentAs('native')

  // Dispatch-level backstop for tools `restrict()` cannot hide: a plugin that
  // registers a tool into the Agent's OWN scope (the installed Agent Teams
  // plugin does this on `agent/created`) is exempt from restrictions by design,
  // so every dispatch is also guarded here. Guards are monotonic — a nearer
  // scope cannot turn a denial back into permission — and chain up from the
  // Agent scope to this preset scope.
  ctx.tools.guard((exec) => (NMT_TOOL_NAMES.includes(exec.name) ? undefined : denialReason(exec.name)))

  ctx.systemPrompt.section({
    ...MANUAL_SECTION,
    text: loadManual(),
    interpolate: false,
  })

  installToolBoundary(ctx)
}
