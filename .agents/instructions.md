# Writing agent instructions

## Naming

- Keep `AGENTS.md` as the root entry point. Put topic files directly in `.agents/`.
- Name each file for one responsibility using lowercase kebab-case and `.md`, e.g. `workflow.md` or `error-handling.md`.
- Avoid redundant prefixes, version numbers, and catch-all names such as `agents-workflow.md`, `frontend-v2.md`, or `misc.md`.

## Writing

- Start with one descriptive `#` title. Use `##` headings for distinct topics, numbered steps for ordered work, and bullets for independent rules.
- State when the rule applies, what to do, and how to tell when it is done. Include a reason or example only when it clarifies a non-obvious decision.
- Keep critical approval and safety rules in `AGENTS.md`. Give each other rule one home in the relevant topic file. Link directly from the root instead of chaining references.

## Maintenance

- Update an existing topic first. Add a file only when a distinct responsibility has concrete instructions. Skip empty placeholders.
- When adding, renaming, or removing a file, update its root link and reading condition in the same change. Remove obsolete or conflicting rules.
- Before pushing, check that each topic is linked once, every link resolves, and filenames follow the naming rules.
