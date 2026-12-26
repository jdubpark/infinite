---
name: Infinite
description: Native controls and readable records for persistent agent sessions.
colors:
  canvas: '#eeeee7'
  paper: '#fafaf6'
  ink: '#222a27'
  muted-ink: '#59645e'
  rule: '#d5d9d1'
  forest: '#23654e'
  white: '#ffffff'
  field-rule: '#bcc6b9'
  placeholder: '#687469'
  focus: '#518d75'
  selected-row: '#dce3d5'
  secondary-surface: '#edf0e7'
  secondary-ink: '#35533c'
  screen-surface: '#eef1e9'
  screen-ink: '#334431'
  running: '#307d54'
  warning-surface: '#f7e8ce'
  warning-ink: '#724314'
  error: '#9d382a'
  terminal-surface: '#202923'
  terminal-ink: '#e4e9de'
  instrument-canvas: '#1b2320'
  instrument-ink: '#e6ebe3'
  instrument-muted-ink: '#86938c'
  state-needs-you: '#f2b23e'
  state-in-review: '#6aaee6'
  state-working: '#5ac98f'
  state-fault: '#e5645a'
  glass: 'rgba(252,252,249,0.86)'
  glass-rim: 'rgba(34,42,39,0.10)'
  scrim: 'rgba(24,30,27,0.28)'
typography:
  caption:
    fontFamily: system-ui, sans-serif
    fontSize: 12px
    lineHeight: 16px
  label:
    fontFamily: system-ui, sans-serif
    fontSize: 13px
    lineHeight: 18px
  compact:
    fontFamily: system-ui, sans-serif
    fontSize: 14px
    lineHeight: 20px
  body:
    fontFamily: system-ui, sans-serif
    fontSize: 16px
    lineHeight: 24px
  heading:
    fontFamily: system-ui, sans-serif
    fontSize: 18px
    lineHeight: 24px
  title:
    fontFamily: system-ui, sans-serif
    fontSize: 20px
    lineHeight: 24px
  screen:
    fontFamily: system-ui, sans-serif
    fontSize: 24px
    lineHeight: 32px
  large:
    fontFamily: system-ui, sans-serif
    fontSize: 34px
    lineHeight: 44px
rounded:
  none: 0px
  badge: 2px
  small: 4px
  control: 8px
  panel: 12px
  capsule: 999px
spacing:
  none: 0px
  micro: 2px
  tight: 4px
  iconGap: 6px
  compact: 8px
  iconInset: 10px
  row: 12px
  inset: 16px
  group: 20px
  section: 24px
  roomy: 28px
  block: 32px
  wide: 40px
  spacious: 48px
  open: 56px
components:
  button-primary:
    backgroundColor: '{colors.forest}'
    textColor: '{colors.white}'
    typography: '{typography.body}'
    rounded: '{rounded.control}'
    padding: 12px 16px
  button-secondary-native:
    backgroundColor: '{colors.secondary-surface}'
    textColor: '{colors.secondary-ink}'
    typography: '{typography.body}'
    rounded: '{rounded.control}'
    padding: 12px 16px
  field:
    backgroundColor: '{colors.white}'
    textColor: '{colors.ink}'
    typography: '{typography.body}'
    rounded: '{rounded.control}'
    padding: 12px 16px
  native-status-chip:
    backgroundColor: '{colors.white}'
    textColor: '{colors.ink}'
    typography: '{typography.label}'
    rounded: '{rounded.capsule}'
    padding: 4px 8px
  native-sheet:
    backgroundColor: '{colors.paper}'
    rounded: '{rounded.panel}'
---

# Infinite design system

## Overview

Infinite uses [Fluent 2](https://fluent2.microsoft.design/layout) for mobile layout, spacing, type and shape. A person checking an agent on a phone needs to see the current record, its freshness and any pending decision together. The four-unit scale keeps related actions close together. The [type scales](https://fluent2.microsoft.design/typography) use system fonts on Android and iOS.

Keep the phone's warm sheet, dark ink, ruled rows and forest controls. Keep the Mac's dark palette and native window controls. The web client retired on 2026-12-22. Its viewport rules no longer apply. The visual direction comes from the existing code. The [concept seed](.impeccable/concept-seed.txt) records its origin. It does not establish visual approval.

Native screens put the current record first. Plain icons handle navigation. The main action uses a forest fill. A labeled picker opens a sheet for less frequent choices. The sheet leaves room for the keyboard and system navigation.

### Comparison of the six guides

The figures below describe each source. Infinite uses the Fluent scale for layout. Breakpoints are lower bounds. Web values use CSS pixels.

| System | Grid and adaptation | Spacing, alignment and hierarchy |
| --- | --- | --- |
| [Apple HIG](https://developer.apple.com/design/human-interface-guidelines/layout) | Use the safe area, readable content guides and horizontal and vertical size classes. Compact and regular depend on the available space. | Use system margins and align related labels along their leading edge. Keep primary content first. Let larger text reflow. Apple gives no single numeric spacing scale for all its platforms. |
| [Material 3](https://m3.material.io/foundations/layout/canonical-examples/overview) | Feed, list and detail, and supporting panes can change the column count and pane placement. Retain selection on resize. [Window widths](https://m3.material.io/foundations/layout/breakpoints) change at 600, 840, 1200 and 1600 dp. | [Grid examples](https://m3.material.io/foundations/layout/grids-spacing) align content across columns. Compact margins start at 16 dp and medium margins at 24 dp. Give the primary pane more space. |
| [Fluent 2](https://fluent2.microsoft.design/layout) | Use a baseline grid for rows, a single column for reading, or a column or modular grid for comparison. Fixed and fluid regions can share a window. Widths start at 320, 480, 640, 1024, 1366 and 1920. | Use 4-unit steps with 2, 6 and 10 for fine alignment. The full ramp spans 0 through 56. Align text and reserve more space around a change of subject. |
| [Carbon](https://carbondesignsystem.com/building-blocks/foundations/spacing/overview) | The [2x grid](https://carbondesignsystem.com/elements/2x-grid/overview/) uses 4, 8 or 16 columns. Widths start at 320, 672, 1056, 1312 and 1584. | The scale is 2, 4, 8, 12, 16, 24, 32, 40, 48, 64, 80, 96 and 160. Let the parent set gaps between siblings. Use larger gaps to separate dense sections. |
| [Atlassian](https://atlassian.design/foundations/spacing/) | Its [grid](https://atlassian.design/foundations/grid/) uses 2, 6 or 12 columns. Widths start at 320, 480, 768, 1024, 1440 and 1768. | The 8-unit base gives 0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64 and 80. Repeat the same inset for peers. Use 12 or 16 for gutters. |
| [Ant Design](https://ant.design/docs/spec/layout/) | Its [24-column grid](https://ant.design/components/grid/) changes at 576, 768, 992, 1200, 1600 and 1920. A fixed sidebar can sit beside fluid content. | Use an 8-unit base. Align blocks to common edges, hold gutters steady as columns grow and group actions near their content. |

### Token ownership

[apps/design-tokens.json](apps/design-tokens.json) defines shared spacing, corner radii, width thresholds, icon sizes and stroke widths. React Native reads it through [layout.ts](apps/mobile/src/layout.ts). [theme.ts](apps/mobile/src/theme.ts) pairs type sizes with line heights and names mobile component sizes. Feed keeps its appearance settings and uses the same measurements.

Phone measurements use logical units. The frontmatter and [design preview](.impeccable/design.json) show the Android defaults at normal text size.

The mobile linter rejects literal sizes in common style properties and icon props. The [contract tests](tests/mobile-design-tokens.test.ts) check the tab targets and the reading column at different widths and text scales. Run them with `infinite-check -- node --import tsx --test tests/mobile-design-tokens.test.ts`.

## Colors

On the phone, use `paper` for the reading surface and `canvas` around it. Use `ink` for content and `mutedInk` for supporting text. Use `forest` for the primary action and selected tab. Use `rule` between records and `fieldRule` around editable fields. Warnings use `warningInk` on `warningSurface`. Errors use `error`. The terminal uses its own dark surface. Mac uses the [native palette](apps/macos/Sources/InfiniteDesktop/Glass.swift) for the same roles.

**The State With Words Rule.** Pair operational color with a readable state label. A green indicator alone cannot establish freshness, successful execution, or task completion.

## Typography

**The Title First Rule.** Put the session title before provider and status metadata. Keep process qualifiers subordinate without hiding them.

Apply a complete type role. Each pair gives the font size and line height at the default text scale. Keep the platform's letter spacing. Allow text to scale and wrap. Hide optional icons when labels need the space.

| Role | Android | iOS | Use |
| --- | --- | --- | --- |
| `caption` | 12/16 | 12/16 | Counters and supporting details |
| `label` | 13/18 | 13/18 | Timestamps, status and captions |
| `compact` | 14/20 | 15/20 | Dense rows, tabs and field labels |
| `body` | 16/24 | 17/22 | Messages, input and actions |
| `heading` | 18/24 | 20/25 | Section headings |
| `title` | 20/24 | 22/28 | Record titles |
| `screen` | 24/32 | 28/34 | Screen titles |
| `large` | 34/44 | 34/41 | Pairing heading and key totals |

Keep code, terminal output and stable identifiers in monospace. Use tabular figures for changing numbers and align each amount to the trailing edge of its column.

## Layout

### Grid and breakpoints

| Available width | Phone layout |
| --- | --- |
| Below 480 | Keep one column inside the safe area. With three or more segments, hide optional glyphs and move any counts under their labels. Keep actions and freshness visible. |
| 480 through 639 | Keep one column. Let segmented controls show inline counts when text fits. Center sheets and limit them to 480. |
| 640 and above | Center the navigation stack and reading views at a maximum of 640. A full-screen map may use the whole window for zooming. |

For text-sensitive controls, `fitsInline` divides the reading width by the text scale, with a minimum scale of one. At 1.3 scale a 480-unit window uses compact controls. At 640 they fit inline. The larger Fluent thresholds of 1024, 1366 and 1920 name width classes. They add no extra phone columns.

### Alignment and whitespace

Put titles, labels and record text on a common leading edge. Align text in adjacent columns by its first baseline. Center an icon in its control and align the control to the row. Reserve the same column for the header and each value. Let the parent set the space between siblings.

| Space tokens | Values | Relationship |
| --- | --- | --- |
| `none`, `micro`, `tight` | 0, 2, 4 | Use no gap between ruled rows. Keep metadata beside its title. |
| `iconGap`, `compact`, `iconInset` | 6, 8, 10 | Account for space inside an icon. Keep its label close. |
| `row`, `inset` | 12, 16 | Use row padding inside controls and a common outer edge for a list. |
| `group`, `section`, `roomy` | 20, 24, 28 | Separate field groups, sections and the pairing title. |
| `block`, `wide`, `spacious`, `open` | 32, 40, 48, 56 | Separate major regions or leave space around a short form. |

Keep the space inside a group smaller than the space before the next group. Prefer a gap over a new panel. Let the record scroll above the composer. Preserve the selection and the position of the controls when the record changes.

## Elevation & Depth

Use a rule, a selected row or a pale inset surface to separate records. Reserve the shared lift for floating controls and sheets. Keep the terminal, Swarm seats and graph nodes flat. Preserve the contrast of each state when transparency or motion is reduced.

## Shapes

Use the [Fluent corner scale](https://fluent2.microsoft.design/shapes/). Use `none` for adjoining edges, `badge` (2) for thin bars, `small` (4) for small surfaces, `control` (8) for fields and buttons, and `panel` (12) for sheets and grouped content. Use `capsule` for circles and pills. Its large value lets the renderer clamp the curve to the shorter side.

Native icons use custom SVG paths on a 24-unit grid. Selected tabs use filled shapes. A dashed circle marks backlog and an empty circle marks to do. Progress fills in quarters. Review uses a check ring. Done uses a filled check. Attention, blocked and cancelled use filled marks. The Linear chip pairs the issue state icon with its identifier and includes the state in its accessibility label.

## Components

### Controls

Choose a role by its job. A touch target and a major section gap happen to share a value. Changing one must leave the other intact.

| Phone role | Logical units | Behavior |
| --- | --- | --- |
| `icon.inline`, `small`, `action`, `tab`, `feature` | 12, 16, 20, 24, 32 | Keep the visual mark separate from its touch target. Give icon buttons an accessible name. |
| `size.target` | 48 | Use as the minimum touch target. Extend the hit area for smaller visible buttons. |
| `size.field`, `bar`, `row` | 52, 56, 64 | Let fields and rows grow for wrapped labels. Add safe area space to the tab bar. |

A primary action uses forest and white. A secondary action uses pale green and dark ink. A busy button keeps its spinner in the icon slot and ignores repeat taps. Keep labels above their fields. Put errors beside the field or composer. Let command keys wrap. Keep an uncertain message available for explicit retry.

### Navigation

The phone opens on Board. The bottom tabs also lead to Sessions, Swarm, Feed and Understand. At the default caption size, reserve 56 units for Sessions and 80 for Understand. The other three tabs each need a 48 unit target. The labels grow at the same rate until the row fills or the text reaches 150%. The Board project filter opens a searchable list for larger workspaces. The machine menu holds connection settings. Sessions groups records by state and folds stopped groups. Search also finds sessions that belong to a team. The Sessions title opens the list of views and machine tools. A waiting request in another list has a direct link. The creation button follows the selected list of sessions, teams or goals.

Understand opens a workspace on its architecture. A repository picker appears when the workspace contains several repositories. A linked diagram node opens the component directly. On narrow screens a large diagram previews the first connections. Its full map opens at a readable scale. Fit shows the entire graph. The Sections menu leads to the component index, work records, projects and plans, delivery and maintenance. Back returns to the previous view. An offline saved overview only shows the workspace and repository labels and states.

The owner directs a team through its coordinator. A team agent's session links to the team. An approval that needs a person appears on the team with the coordinator's reason. The overview keeps pending approvals visible and groups progress and team controls separately.

Native copy stays terse. Icons, counts, and chips carry state. Sentences remain only where a decision or an honesty qualifier needs them, shortened to markers such as "agent claim", "not approval", and "Offline · last received".

The Feed title opens its views and settings. The compose button sits in the top bar so it leaves the posts and their actions clear. The Feed settings sheet offers Auto, Light and Dark. The phone applies the choice to the Feed, its detail screens and its controls. Auto follows the appearance reported by the app. `apps/mobile/app.json` still requests light appearance at the app level.

Native sessions open on Chat. The top bar lets the reader switch to Activity, Files, Context and Details. Session controls live in Details. Resume and unconfirmed requests stay visible in Chat. Native team detail has Overview, Tasks, Agents and Activity.

### Session record and composer

The session heading starts with the title, then provider and process state. Keep the execution location and host check time nearby. Connection warnings remain distinct from the process state shown in the record.

The app measures keyboard overlap once around the navigation stack. Both phone platforms hide the bottom tabs during text entry. Each native modal has its own window and handles the keyboard there. A screen inside the stack must not add the keyboard height again.

Below 480 units of available height, Chat and Terminal keep the message field compact. They reserve one touch target for the record when it fits above a row of controls. When larger text leaves too little width for the message and its controls, the controls move below the field. Connection and dictation notices can scroll below the title. When the screen cannot fit both a notice and a row of controls above the keyboard, the notices scroll with the composer.

A delivery receipt sits immediately above the composer. It describes delivery to the terminal and explicitly leaves agent execution unconfirmed. View-only devices do not receive active steering controls. Context carries its version and source explanation. These labels are part of the visual hierarchy because they determine how confidently the user can act.

### Swarm and terminal

Keep [Swarm](docs/swarm.md) marks stable between polls. Pair each state with a distinct shape and an accessible name. Leave room for stale status. Preserve the ordering and position of unchanged agents.

The terminal and [CLI](packages/tui/src/theme/tokens.ts) measure output in character cells. Keep terminal font metrics, pixel art, vector coordinates and graph geometry within their renderers. Apply the shared tokens to surrounding controls and insets.

## App icon and mark

The mark is an infinity loop left open at its upper right, with a live dot in the opening. The loop stands for a session that persists, and the dot for the process still running in it. The dot uses a green from the working family. Amber stays reserved for "needs you".

App icons show a paper loop and a mint dot (`#8fe3b5`) on forest. The splash screen shows the mark on the paper sheet. Android's themed icon and the notification icon are white silhouettes. Favicons, notifications, and Mac icons of 32 points or less use a heavier cut with a wider opening.

`scripts/brand-icons.swift` draws every size from one geometry. Run `swift scripts/brand-icons.swift` on an enrolled Mac after changing the mark.

## Do's and Don'ts

- Use a named type, spacing, shape or component role. Preserve the sizing constraints of the existing Mac windows when choosing desktop widths. Add a missing role in the owning theme with a specific use. Keep measured content, safe area and keyboard offsets dynamic.
- Keep the frame still while status changes. Show temporary progress inside the existing control. Pause controls as soon as the view goes stale. Show the warning after about three visible seconds in a reserved slot or overlay. Exclude time in a hidden tab.
- Keep stale warnings with cached records. Distinguish a host check, process state and delivery receipt. None proves task completion, approval or merge.
- Keep provider accents local to their marks. Feed appearance and the dark terminal do not change the whole app's theme.
