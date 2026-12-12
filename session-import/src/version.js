/**
 * Converter generation included in every source fingerprint.
 *
 * Bumping this value invalidates all existing mappings on the next sync, so a
 * converter or host-header change is re-applied to every imported Session
 * without creating duplicates: unchanged DSH Sessions are overwritten in
 * place, already-continued Sessions switch to a new copy.
 *
 * Configuration toggles (fullHistory / cwdRemap / workspaceMode / prefixes /
 * storeImages / includePiToolCalls / contextBudget) are folded into a separate
 * conversion signature in `config.js`, so changing them re-imports without
 * requiring a version bump here.
 *
 * History:
 *   1 — initial neutral converter (DB-only agy, linear pi)
 *   2 — vendored dsh-chat-import conversion core + default agent preset
 *
 * @module dsh-session-import/src/version
 */
export const CONVERTER_VERSION = 2
