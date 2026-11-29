/**
 * dsh-driver — DSH Host plugin entry.
 *
 * Current capability:
 * - `nmt_selfcheck` one-shot power-on connectivity self-test (implemented)
 * - `nmt_cylinder`  air cylinder / solenoid: status, extend, retract, safe, test
 *                   (implemented; an execution tool that needs no self-check first)
 * - `nmt_servo3`    SERVO3 (board port 03): status, reset, rotate
 *                   (implemented; absolute observer-clockwise angle 0–180°,
 *                   0° = reset = servo code 30°)
 * - `nmt_servo2`    SERVO2 (board port 02): status, reset, rotate
 *                   (implemented; signed observer pitch angle −80…0°
 *                   for the gripper, 0° = reset/抬平 = servo code 180°)
 * - `nmt_camera_frame` capture the camera's current frame (implemented;
 *                   WSL -> Windows DirectShow via ffmpeg, native V4L2 or an
 *                   HTTP snapshot endpoint; returns the image itself plus the
 *                   saved JPEG path)
 * - bundled skill      skills/nmt-driver/SKILL.md registered through `ctx.skills`
 *                   (implemented; see src/skills/bundled-skill.js)
 *
 * Integration contract (verified against the running DSH):
 * - `ctx.tools.register(definition)` returns the Cordis effect disposer; call it
 *   during `apply()`.
 * - `ctx.skills.register({ name, description, content, path, source: 'runtime',
 *   resourceBase: { kind: 'directory', path } })` registers a runtime skill and
 *   returns the disposer. `resourceBase` is what makes the relative
 *   `references/...` paths in SKILL.md resolvable by the Agent.
 * - Registrations made from `apply()` are owned by the plugin scope, so no extra
 *   `ctx.effect()` wrapper is required.
 *
 * The serial port is opened lazily inside a tool's `execute()`, so installing or
 * enabling the bundle never touches the hardware.
 *
 * @module dsh-driver
 */

import { resolveConfig } from './config.js'
import { registerBundledSkill } from './skills/bundled-skill.js'
import { createCameraFrameTool } from './tools/camera.js'
import { createCylinderTool } from './tools/cylinder.js'
import { createSelfCheckTool } from './tools/selfcheck.js'
import { createServo2Tool } from './tools/servo2.js'
import { createServo3Tool } from './tools/servo3.js'

/** Cordis plugin name; independent of the bundle row id in cordis.patch.yml. */
export const name = 'dsh-driver'

/** Services that must exist before this plugin can activate. */
export const inject = ['tools', 'skills']

/**
 * Register the driver's tools and bundled skill.
 *
 * @param {object} ctx Cordis context exposing `tools` and `skills`.
 * @param {object} [config] Row config from cordis.patch.yml.
 * @returns {void}
 */
export function apply(ctx, config) {
  const cfg = resolveConfig(config)

  ctx.tools.register(createSelfCheckTool(cfg))
  ctx.tools.register(createCylinderTool(cfg))
  ctx.tools.register(createServo2Tool(cfg))
  ctx.tools.register(createServo3Tool(cfg))
  // The camera tool needs the plugin context itself: its execute() asks the
  // optional `attachments` service for the durable image block.
  ctx.tools.register(createCameraFrameTool(cfg, ctx))

  // Registers the bundled `nmt-driver` skill on the runtime skill registry;
  // the disposer is owned by the plugin scope.
  registerBundledSkill(ctx)
}
