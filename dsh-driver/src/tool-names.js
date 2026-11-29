/**
 * Canonical names of the model-facing tools this plugin registers.
 *
 * The registering definitions live in `src/tools/*.js`; each definition's
 * `name` is the string below. The list is exported here so that consumers that
 * must talk about the whole tool surface without importing every factory — for
 * example the `nmt-driver` agent preset boundary that restricts an Agent to
 * exactly these tools — have one authoritative list to read.
 *
 * Keep this list in sync with the definitions in `src/tools/*.js`. The
 * `nmt-driver` agent preset (agent-preset/) consumes it for its tool allowlist,
 * tool guard, and docs; that preset's isolated end-to-end verification asserts
 * the live registry exposes exactly these names.
 *
 * @module dsh-driver/tool-names
 */

/** Tool names registered by the dsh-driver Host plugin, in documentation order. */
export const NMT_TOOL_NAMES = Object.freeze([
  'nmt_selfcheck',
  'nmt_cylinder',
  'nmt_servo2',
  'nmt_servo3',
  'nmt_camera_frame',
])
