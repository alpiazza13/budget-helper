# ADR-0021: shadcn/ui + Tailwind for the web app's components

- Status: accepted
- Date: 2026-11-25

## Context
Stage 7a needs a handful of UI pieces: buttons, badges, cards, text fields, a strict pick-from-a-list field (Category and Method, which must come from the tab's lists), a dialog (reject with a note) and toasts (publish results). The plan left the choice between shadcn/ui + Tailwind and plain CSS modules (ARCHITECTURE §7). The app is used mainly in a laptop browser, with phone widths as a fallback (owner decision D1, Stage 7a). The owner also wants the stack to be one that's widely recognized, since the project is something they'll talk about.

The hard parts of a dropdown or a dialog are behavior, not looks: opening and closing, arrow-key navigation, closing on Escape, keeping keyboard focus inside a dialog, and being announced correctly by screen readers.

## Decision
Owner decision D2 (Stage 7a): **Tailwind CSS v4** for styling and **shadcn/ui** components on **Radix** primitives for behavior.
- shadcn/ui isn't a dependency: its components are copied into `apps/web/src/components/ui/` and owned here. They were written out by hand from shadcn's source, not with its CLI, because the CLI installs the newest versions and edits configs, while this repo pins exact versions released at least two weeks earlier (Stage 4 rule).
- Radix comes through the single `radix-ui` package, used only inside those components. Styling is Tailwind classes with shadcn's theme tokens (`apps/web/src/index.css`), plus `warning` and `success` colors.
- Toasts are Sonner, shadcn's standard toast.
- Category and Method use the Select (strict: no free typing), never a combo box.

## Alternatives considered
- **Plain CSS modules + native elements** (`<select>`, `<dialog>`, `<input list>`): no extra dependencies and every line is small. The look is plainer, native dropdowns can barely be styled, and it's less recognizable.
- **Tailwind alone with native elements**: the same styling without Radix. Viable now that the category list is strict (a native `<select>` covers it), but it gives up Radix's keyboard and screen-reader behavior for dialogs and dropdowns.
- **A full component kit (e.g. Mantine)**: fastest to build, but heavy, opinionated and hard to move off later.

## Consequences
- New dependencies: `tailwindcss` + `@tailwindcss/vite`, `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react` (icons), `sonner`.
- The copied components are ours to maintain and must pass the repo's strict lint. Updating them means re-copying from shadcn by hand.
- Radix needs a few browser APIs jsdom lacks (`hasPointerCapture`, `scrollIntoView`, `ResizeObserver`); `apps/web/src/test/setup.ts` stubs them. Sonner keeps toasts in a module-level store, so the setup also clears them between tests.
- Layout is laptop first: two panes from Tailwind's `md` width (768 px) up, one screen at a time below it.
