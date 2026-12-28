# Third-party notices

AppTrek is distributed under the MIT License (see `LICENSE`). It depends on
third-party software distributed under its own licenses. The direct
dependencies at the time of the initial public snapshot are listed below;
transitive dependencies and their license texts are recorded in
`frontend/package-lock.json`, in the package metadata installed by `pip`, and
in the respective upstream distributions.

## Backend (Python 3.11)

| Component | Version | License |
| --- | --- | --- |
| FastAPI | 0.168.3 | MIT |
| Uvicorn | 0.34.0 | BSD-3-Clause |
| SQLAlchemy | 2.0.36 | MIT |
| Alembic | 1.14.0 | MIT |
| psycopg (and psycopg-binary) | 3.2.3 | LGPL-3.0 |
| pydantic-settings | 2.7.0 | MIT |
| argon2-cffi | 23.1.0 | MIT |
| cryptography | 51.0.1 | Apache-2.0 OR BSD-3-Clause |
| httpx | 0.28.1 | BSD-3-Clause |
| PyJWT | 2.15.1 | MIT |
| pytest (development only) | 8.3.4 | MIT |

psycopg is used as an unmodified library linked at run time; no changes are
made to it. FastAPI brings additional transitive runtime dependencies:
Starlette 1.11.2 (BSD-3-Clause), annotated-doc 0.0.7 (MIT) and
opentelemetry-api 1.46.2 (Apache-2.0); the exact resolved versions of all
direct and transitive packages are recorded by `pip freeze` in the installed
environment and in the built image. The helper scripts under `scripts/` use the Python standard
library only (plus Playwright/Node.js for the optional opt-in browser check
under `backend/tests/`).

## Frontend (Node.js)

Runtime dependencies:

| Component | License |
| --- | --- |
| react | MIT |
| react-dom | MIT |
| react-router-dom | MIT |

Build and test dependencies (Vite, TypeScript, Vitest, Testing Library, jsdom
and their transitive packages) are permissively licensed (MIT, ISC, Apache-2.0,
BSD-2-Clause, BSD-3-Clause, MIT-0); the one CC-BY-4.0 package is the
`caniuse-lite` browser data used at build time. No third-party fonts, icons or
images are included in this repository.

## Development tools (not shipped in the application)

| Component | Version | License | Location |
| --- | --- | --- | --- |
| UI/UX Pro Max skill | 2.15.0 (commit `336a501`, data/scripts from `src/ui-ux-pro-max`) | MIT (Copyright (c) 2024 Next Level Builder) | `.opencode/skills/ui-ux-pro-max/` |

The skill bundle is a development-time Agent Skill (instructions, Markdown
references and local CSV catalogs with Python standard-library scripts); it is
not imported, bundled or served by the AppTrek application. The upstream
MIT license text is kept at `.opencode/skills/ui-ux-pro-max/LICENSE`, the
provenance and local changes are recorded in
`.opencode/skills/ui-ux-pro-max/INSTALL_NOTES.md`. Six sibling skills that the
upstream installer would also copy are intentionally not installed.
