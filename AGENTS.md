# AppTrek contributor rules

This repository is the sole source of application code, fixes, features, tests, migrations, builds, releases and related pull requests. Start from the reviewed public main, work on a branch and reference the public commit in follow-up work. Keep non-public requirements, decision records, acceptance results and deployment settings outside this repository. Do not copy repository histories or maintain a second source tree.

Read README.md, docs/architecture.md, docs/operations.md, SECURITY.md and the relevant contract. Check git status and revision before editing. Preserve existing tests and authorization, audit, budget, stop and policy checks. Use PostgreSQL for integration tests. Never run project code on the application server. Do not introduce fallback models, change colleague identity on model switches, or bypass review gates. Keep test fixtures synthetic.

Use isolated credentials and volumes. No live providers, repository writes, merges, deployment, secret exports or destructive migrations without explicit authorization. Before publication review tracked files, Git parents, dependencies and licenses. Run secret scans on both tree and history, then CI and the relevant smoke checks. Report skips and exact revisions. Commit no local configuration, archives, credentials, generated binaries or identifiable user records.
