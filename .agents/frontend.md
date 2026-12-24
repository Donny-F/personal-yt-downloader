# Frontend

`apps/web` uses Next.js App Router, TypeScript, Tailwind CSS, and shadcn/ui.

## UI components

- Use **shadcn/ui** components from `apps/web/src/components/ui/` for all controls, dialogs, cards, badges, tabs, progress bars, tables, selects, switches, checkboxes, alerts, tooltips, skeletons, and notifications.
- If a matching shadcn/ui component is missing locally, install it with `pnpm --filter web dlx shadcn@latest add <component>` instead of building an HTML or Tailwind equivalent.
- Create a custom component only when shadcn/ui lacks the required interaction or design pattern. Compose shadcn/ui primitives inside it whenever possible.
