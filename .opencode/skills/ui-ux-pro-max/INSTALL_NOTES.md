# UI/UX Pro Max — AppTrek local installation

- Upstream: https://github.com/nextlevelbuilder/ui-ux-pro-max-skill (MIT, Copyright (c) 2024 Next Level Builder)
- Upstream version: 2.15.0 (`skill.json`), commit `336a501bafa5d34c3d91f39b45d35636d410252b` (2026-12-27)
- Installed: 2026-12-28 into the project tree only — `.opencode/skills/ui-ux-pro-max/`; nothing is installed globally in `~/.config/opencode`.
- Method: the repository CLI was built from the same pinned commit
  (`cd cli && npm ci && npm run sync:assets && npm run build`; the published npm
  `ui-ux-pro-max-cli@2.15.0` is older than main and was not used), then
  `node dist/index.js init --ai opencode` was run in a temporary directory and only
  the `ui-ux-pro-max` skill directory was copied here.
- The upstream installer also copies six sibling skills (`banner-design`, `brand`,
  `design`, `design-system`, `slides`, `ui-styling`); they are intentionally not
  installed (AppTrek constraint: one design skill, no additional design skills).
- Local modifications: the AppTrek precedence note at the top of `SKILL.md`;
  `LICENSE` copied from upstream.
- Runtime: bundled scripts use the Python 3 standard library only, no network access;
  catalogs are local CSV files under `data/`.
- Локальные правки: блок приоритета AppTrek в SKILL.md обновлён под дизайн-систему 2.0 (29.12.2026).
