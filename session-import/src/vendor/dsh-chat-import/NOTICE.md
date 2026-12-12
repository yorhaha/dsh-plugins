# Vendored subset of dsh-chat-import

- Upstream: https://github.com/Nwflower/dsh-chat-import
- Version: 0.26.10
- License: MIT (full text in `LICENSE` in this directory)
- Copyright: see upstream `LICENSE`

Only the pure conversion core is copied, so this plugin can match the
upstream's agy / pi fidelity without adopting its UI, commands, import
history, or file-import surface:

- `convert/antigravity.mjs`, `convert/pi.mjs`, `convert/pi-family.mjs`
- `convert/core.mjs`, `events.mjs`, `ir.mjs`, `trim.mjs`, `shape.mjs`,
  `image.mjs`, `inject.mjs`, `util.mjs`, `validate.mjs`
- `host-session.mjs` and `budget.mjs` (host-side shaping and budget chain)

Local modifications:

- `host-session.mjs` imports `SESSION_FORMAT_VERSION` from `convert/core.mjs`
  and `shapeToolResults` from `convert/shape.mjs`, because the upstream
  `convert/index.mjs` re-export barrel was not copied.
- `convert/validate.mjs` adds the 6 event types introduced in DSH `0.3.0-rc.1`
  `KNOWN_SESSION_EVENT_TYPES` (`action-cards/decision`, `job/registered`,
  `job/settled`, `team/mode`, `working-directory/change`, `workspace-root/change`).
- Everything else is byte-for-byte from the installed 0.26.10 package.

This plugin's sidebar page, sync button, mapping ledger, rewrite/switch
policy and title prefixes are its own implementation.
