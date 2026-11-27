# The Room (`mcp-party studio`) — Visual Design System

> Craft-first v1 specification. Restrained, editorial, keyboard-first, zero emoji soup, zero build step.

## 1. Aesthetic Principles

1. **Visual calm**: Generous whitespace, `1px` hairline dividers, muted chrome, and high-contrast readable prose. The agents' words and code are the hero—never the chrome.
2. **Instant & steady**: True token-by-token streaming with zero layout shift, sticky-bottom scrolling that yields immediately when the user scrolls up, and `Esc` to interrupt everything.
3. **Subtle agent identity**: Two complementary, understated accents distinguish Claude and Gemini at a glance without turning the screen into a rainbow.
4. **Honest progressive disclosure**: Tool calls appear as calm, one-line chips that expand via native `<details>` only when inspected.

## 2. Color System (`light-dark()`)

Root follows system preference via `<meta name="color-scheme" content="light dark">` + FOUC-free inline init script, mapped to `:root { color-scheme: light dark }` and `:has(> head > meta[name="color-scheme"][content="dark"|"light"])`.

| Token | Light | Dark | Role |
| --- | --- | --- | --- |
| `--bg` | `#fafaf9` | `#0c0d10` | Canvas background |
| `--bg-surface` | `#ffffff` | `#13151a` | Cards, composer, dialog |
| `--bg-subtle` | `#f3f2ef` | `#1a1d24` | Chips, code blocks, hover |
| `--border` | `#e7e5e0` | `#242833` | Hairline dividers |
| `--border-strong` | `#d4d0c8` | `#343a49` | Focused inputs, active pills |
| `--text` | `#18181b` | `#eceef2` | Primary prose |
| `--text-muted` | `#57534e` | `#9aa3b2` | Labels, metadata, timestamps |
| `--text-faint` | `#8a847c` | `#667085` | Hints, shortcuts |
| `--claude` | `#c25a2b` | `#e38357` | Claude accent (warm clay) |
| `--claude-soft` | `#fdf3ee` | `#261a14` | Claude subtle tint |
| `--gemini` | `#2563eb` | `#60a5fa` | Gemini accent (cool cobalt) |
| `--gemini-soft` | `#eff6ff` | `#141e30` | Gemini subtle tint |
| `--converge` | `#15803d` | `#4ade80` | Synthesized consensus card |
| `--converge-soft` | `#f0fdf4` | `#12241a` | Converged card tint |
| `--danger` | `#dc2626` | `#f87171` | Errors, stop action |
| `--scrollbar-thumb` | `#a8a29e` | `#475063` | Scrollbar thumb (≥3:1 contrast) |
| `--scrollbar-track` | `transparent` | `transparent` | Scrollbar track |

## 3. Typography & Spacing

- **Sans**: `ui-sans-serif, system-ui, -apple-system, "Segoe UI", Inter, sans-serif`
- **Mono**: `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- **Scale**:
  - `11px` (`0.6875rem`): uppercase micro-labels, kbd hints, tabular metrics
  - `12.5px` (`0.78125rem`): tool chips, presence pills, metadata
  - `14.5px` (`0.90625rem`, line-height `1.62`): primary message prose
  - `13px` (`0.8125rem`, line-height `1.55`): code blocks & diffs
- **Spacing**: Strict 4px grid (`4, 8, 12, 16, 20, 24, 32px`).
- **Radius**: `6px` (chips, buttons, kbd), `10px` (cards, code blocks), `14px` (composer, dialogs).
- **Numbers**: `font-variant-numeric: tabular-nums` on all token counts, durations, and costs.

## 4. Layout Anatomy

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  ● ModelContextParty (main)   [● Claude] [● Gemini]   [Compare|Timeline]     │
│                                                  $0.14 · 12.4k tok  [☀] [⌘K] │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  YOU · 22:48 · @both (blind)                                                 │
│  "How should we structure the caching layer?"                                │
│                                                                              │
│  ┌─ CLAUDE ─────────────────────────┐  ┌─ GEMINI ─────────────────────────┐  │
│  │ ▸ Read 2 files  ▸ Grep cache ✓   │  │ ▸ Read 2 files ✓                 │  │
│  │                                  │  │                                  │  │
│  │ Prose + crisp code blocks…       │  │ Prose + crisp code blocks…       │  │
│  │                                  │  │                                  │  │
│  │ 4.2s · 1.8k tok · $0.10          │  │ 3.9s · 2.1k tok                  │  │
│  └──────────────────────────────────┘  └──────────────────────────────────┘  │
│                                                                              │
│                     [  ✦ Converge into unified answer  ]                     │
│                                                                              │
├──────────────────────────────────────────────────────────────────────────────┤
│  [Both (Blind)] [Claude] [Gemini]                       Esc to stop · ⌘K     │
│  ┌────────────────────────────────────────────────────────────────────────┐  │
│  │ Ask @both, @claude, or @gemini…                                 [Send] │  │
│  └────────────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────┘
```

- **Header (`48px`)**: Sticky top bar, hairline bottom border, backdrop blur. Shows project basename, live seat presence pills (green dot = ready, pulsing accent dot = thinking/streaming, muted = offline), `Compare | Timeline` segmented control, quiet cost/token HUD, two-state theme toggle, and `⌘K` palette button.
- **Stage**: Flexible scrollable canvas (`flex: 1; overflow-y: auto`).
  - **Empty State**: Centered minimal welcome showing project path, connected seat badges, and 3 one-click starter prompts.
  - **Compare Mode (default)**: Two equal columns (`grid-template-columns: repeat(2, minmax(0, 1fr))`; collapses to single column below `820px`) for `@both` turns; full-width `72ch` card for single-seat `@claude`/`@gemini` turns.
  - **Timeline Mode**: Single centered `72ch` column interleaving prompts, responses, and converged syntheses chronologically.
- **Composer**: Floating-feel docked bar at bottom (`max-width: 960px`, centered), auto-expanding textarea (1–8 lines), segmented target pills (`Both (Blind)` / `Claude` / `Gemini`), inline `@` mention support, `Enter` to send / `Shift+Enter` newline, and an active **Stop (`Esc`)** button whenever any seat is streaming.

## 5. Signature Interaction: Blind Compare → Converge

1. **While streaming (`@both`)**: Each column displays a quiet `Blind · independent` pill in its header so the user knows neither agent can see the other's response. A `2px` accent caret pulses gently at the end of streaming text.
2. **On completion**: When *both* seats emit `turn_end`, a subtle action bar fades in beneath the two columns (`opacity` + `translateY(4px)` over `180ms`, skipped under `prefers-reduced-motion`) offering **`Converge`** (plus a quiet secondary `Copy both` action).
3. **Converging**: Clicking `Converge` disables the button into a `Converging…` state and opens a full-width **Synthesized Answer** card below (with `--converge` hairline top accent) that streams the merged recommendation and clearly highlights attribution (`Claude`, `Gemini`, `Agreed`).

## 6. Component States

- **Tool Chip (`<details class="tool-chip">`)**:
  - Summary line: tiny status glyph (spinner dot while `phase: "start"`, `✓` on `end`, `✕` on `is_error`), human-friendly verb (`Read store.js`, `Ran npm test`), and elapsed duration on completion.
  - Expanded body: compact monospace `<pre>` of parameters & truncated output.
- **Markdown & Code**:
  - Safe renderer (strict HTML escaping before inline/block formatting — zero raw HTML injection).
  - Fenced code blocks with language badge, one-click `Copy` button, and lightweight syntax highlighting (keywords, strings, comments, numbers) + `diff` +/- line tinting.
- **Error Banner**: Inline, dismissible card with plain-English remediation (e.g. missing CLI binary or disconnected SSE stream with auto-reconnect indicator).
- **Command Palette (`<dialog closedby="any">`)**: Opened via `⌘K` / `Ctrl+K` (or header button), light-dismissible with backdrop-click fallback for Safari, keyboard arrow navigation + Enter. Actions: Toggle Compare/Timeline, Target Both/Claude/Gemini, Stop active turns, Toggle theme, Copy markdown transcript.

## 7. Accessibility & Motion

- Visible `2px` focus rings (`:focus-visible`), semantic landmarks (`<header>`, `<main>`, `<footer>`), `aria-live="polite"` on status announcements, `aria-label` on icon buttons.
- `@media (prefers-reduced-motion: reduce)` disables shimmer/caret animations and transitions.
