---
name: context-retrieval
description: Retrieve just enough MeshCore context for a task — context packs, targeted grep, ADR/lesson search — instead of reading the repository. Use whenever you need background.
---
# Context retrieval
1. `make context TASK="..." PATHS="crates/x src/y"` → `.context/<slug>.md` (≤ 60 KB).
2. Decisions: `grep -i <kw> docs/agent-state/DECISIONS.md`, then open only the matching ADR.
3. Lessons: `grep -i -A3 <kw> docs/engineering/lessons.md`.
4. Code: `grep -rn "pub fn <name>" crates/`; read the file region, not the whole file.
5. Spec: `grep -n '^#' specifications/protocol/*.md` then read one section.
