# GPTDBA Connection Form UX Design

Date: 2026-06-08
Status: Proposed

## Goal

Redesign the database connection form so users can start entering a connection immediately without being overwhelmed by advanced options.

The target experience is a lightweight first view with clear defaults, strong visual hierarchy, and room to grow into richer connection settings later.

## Context

The current connection form is a minimal stacked form with six fields and two actions. It works for MVP data entry, but it does not create the "tooling-grade" UX the product needs for a database workflow.

The new design should borrow the dense, professional feel of database client tools while staying honest to the actual GPTDBA feature set. In particular, the UI should not imply multi-database support or advanced connection features that do not yet work.

## Selected Approach

Use a single-section form with progressive disclosure.

This keeps the primary connection flow in one screen, avoids wizard friction, and fits the current webview architecture with limited code churn. The form will expose only the core connection fields by default and hide future-facing options behind a collapsed advanced section.

The form also introduces a lightweight profile theme layer. The base UI continues to follow VS Code theme variables, while each saved connection profile can carry a small set of accent tokens such as icon, highlight color, and badge styling. Database type provides the starting defaults, but profile-level overrides are the primary customization mechanism.

## Alternatives Considered

### 1. Single Form With Progressive Disclosure

Show the core connection fields immediately and place advanced settings behind an expand/collapse section.

Pros:

- Fastest path to a useful MVP upgrade.
- Best match for "basic first, advanced later."
- Preserves one-screen completion.
- Fits the existing form submission flow.

Cons:

- Requires careful layout and hierarchy to avoid feeling like a plain form with a toggle.

### 2. DB Selector + Full Dense Form

Place database type selection at the top and keep most fields visible at once, closer to desktop database client tools.

Pros:

- Strong visual match to the reference direction.
- Easy to scan when many connection capabilities exist.

Cons:

- Too easy to over-promise unsupported databases and options.
- Adds visual weight before the product has corresponding features.

### 3. Multi-Step Wizard

Split the flow into a base connection step and a credentials/advanced step.

Pros:

- Lowest initial cognitive load.
- Clear progression.

Cons:

- Slower for expert users.
- Adds navigation friction for a task that should feel direct.
- Harder to justify with the current narrow field set.

## Information Architecture

The form is organized into one primary card with clear internal sections.

### Header

- Title: `New Connection`
- Short subtitle describing that the user is saving a reusable database connection for GPTDBA.

### Primary Fields

Display these fields immediately:

1. Connection name
2. Database type
3. Host
4. Port
5. Database
6. Username
7. Password

### Advanced Section

Render a collapsed `Advanced settings` section below the primary fields.

This section is a structural placeholder for future options such as SSL, SSH tunnel, socket path, schema targeting, or engine-specific settings. In this phase it may contain either a short helper message or a minimal placeholder row, but it should establish the interaction model now.

### Footer Actions

- Secondary action: `Cancel`
- Primary action: `Save`

The footer layout should leave room for a future `Test Connection` action without needing a major structure change.

## Field Behavior

### Connection Name

- Autofocus on open.
- Required.
- Plain text input.

### Database Type

- Required.
- Rendered as a select/dropdown.
- Only `PostgreSQL` is enabled in this phase.
- The field exists now to support future adapter expansion and to make the form structure feel intentional instead of hard-coded.
- Database selection seeds the default theme suggestion for the profile, but the final visual treatment belongs to the profile theme.

### Host

- Required.
- Default value: `localhost`

### Port

- Required.
- Numeric input.
- Default value: `5432`
- Inline validation for non-positive or invalid numeric values.

### Database

- Required.
- Plain text input.

### Username

- Required.
- Plain text input.

### Password

- Required in the current MVP behavior.
- Masked by default.
- May include a show/hide affordance if implementation cost stays low and does not complicate the current webview unnecessarily.

## Interaction Model

### Default State

- The form opens with the primary fields visible.
- Advanced settings are collapsed.
- The cursor is placed in the connection name field.
- Host and port are prefilled.

### Validation

- Required-field validation happens on submit.
- Port validation should also be enforced inline when the field contains an invalid value.
- Validation errors should appear near the affected field, not only in a generic message.

### Submission State

- The primary save action is visually emphasized.
- The save action remains enabled so the form feels direct and desktop-tool-like.
- On submit, invalid or missing values surface inline field errors and focus moves to the first invalid field.
- Cancel closes the webview without saving.

### Advanced Toggle

- The advanced section expands and collapses inline without leaving the page.
- The toggle should read clearly as an optional area, not as a second step.

## Visual Direction

The form should feel more like a connection panel than a raw HTML form, while still using VS Code theme variables.

### Layout

- Use a centered panel/card container instead of free-floating fields.
- Use a two-column responsive grid for paired fields.
- Collapse to one column on narrower widths.

Recommended pairings:

- Row 1: Connection name + Database type
- Row 2: Host + Port
- Row 3: Database
- Row 4: Username + Password

### Hierarchy

- Strong section title and muted supporting description.
- Clear label/input grouping.
- Subtle separation between primary fields, advanced settings, and footer actions.

### Profile Theme Layer

- Keep the base background, text, borders, and input surfaces aligned with the active VS Code theme.
- Allow each connection profile to override only lightweight accent elements:
  - header icon
  - accent color
  - optional small type badge or label treatment
  - focus or section-emphasis details where appropriate
- Do not change the full page background, overall card chrome, or button system per database in this phase.

Theme defaults should be prepared for:

- PostgreSQL
- MySQL
- MariaDB
- SQLite

Only PostgreSQL needs to be actively selectable in the first implementation, but the theme model should support:

- a database-type default theme suggestion
- profile-specific overrides for accent color and icon choice
- future expansion to additional visual tokens without changing the whole form structure

This allows multiple PostgreSQL profiles such as local, staging, and production to remain visually distinct even when they share the same adapter.

### Tone

- Dense and professional, inspired by database tooling.
- Slightly elevated from default VS Code forms through spacing, panel treatment, and action emphasis.
- No decorative badges, premium labels, or unsupported server icon galleries in this phase.

## Implementation Boundaries

### In Scope

- Restructure the existing form markup into a panel-based layout.
- Add a database type field to the presentation model and form submission model.
- Add a lightweight profile theme mapping in the presentation layer so each profile can resolve icon/accent metadata from adapter defaults plus profile overrides.
- Update the webview styling to support sections, responsive grid layout, and inline validation states.
- Add the advanced settings collapse/expand shell.
- Preserve the existing submit/cancel messaging contract, expanding it only as needed for the new field.

### Out of Scope

- Actual support for multiple database engines.
- SSH, SSL, Docker, Redis, or proxy connection flows.
- Real connection testing before save.
- Full multi-pane UX with a left-side saved-connections list.
- Adapter-specific field sets.
- A full visual theme editor with arbitrary design controls.

## Data And Domain Impact

The domain already stores `adapterId` on profiles, but the current form hard-codes PostgreSQL during parsing. The redesigned form should make `adapterId` explicit in the submission model and presentation model, while still validating to `postgres` in this phase.

This keeps the UX and data model aligned and avoids another future form rewrite when adapter support expands.

The profile model should also gain a lightweight theme descriptor or equivalent metadata shape. The recommended resolution order is:

1. profile override
2. adapter default theme
3. safe built-in fallback theme

The presentation model should expose resolved profile theme metadata so the view does not hard-code color or icon decisions inline.

## Error Handling

- Invalid port values should produce a field-level error.
- Empty required fields should produce clear local validation messages.
- Unsupported database types should not be user-selectable in this phase, so no runtime error path is needed for alternate adapters from the UI.
- Invalid or missing profile-theme overrides should gracefully fall back to the adapter default theme.

## Testing Strategy

At minimum, cover:

- Presentation model includes database type metadata and new labels.
- Presentation model returns the expected resolved profile theme metadata from adapter defaults and profile overrides.
- Form HTML renders the new information architecture and advanced toggle shell.
- Submission parsing accepts the explicit PostgreSQL adapter value.
- Submission parsing still rejects invalid ports.
- Client-side script behavior for advanced-section toggling and validation-critical wiring where practical.

## Rollout Notes

This redesign intentionally creates a future-ready shell without pretending unsupported features exist. The first implementation should make the primary path feel polished and trustworthy, then later iterations can populate the advanced section and expand database support.
