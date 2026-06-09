# Connection Form UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the GPTDBA connection profile form into a sectioned, theme-aware UX with progressive disclosure, explicit adapter selection, and profile-level visual theming defaults plus overrides.

**Architecture:** Keep the existing single webview entry point, but split the new behavior across three focused layers: core form parsing/state, presentation-model theme resolution, and webview rendering/client-side interaction. Introduce a small profile-theme model that resolves `profile override -> adapter default -> fallback`, then let the form consume the resolved theme metadata without hard-coding UI accents inline.

**Tech Stack:** TypeScript, VS Code Webview API, Vitest, existing GPTDBA presentation-model pattern.

---

## File Structure

- `src/core/databaseProfileForm.ts`: form submission model, defaults, parsing, and validation for adapter/theme fields.
- `src/core/databaseProfileFormPresentationModel.ts`: human-facing labels, field groups, advanced-section copy, and resolved theme metadata for the form view.
- `src/core/databaseProfileTheme.ts`: theme token types plus adapter-default/profile-override resolution helpers.
- `src/views/databaseProfileFormWebview.ts`: panel HTML, responsive layout, advanced toggle, inline validation, and submit payload wiring.
- `src/profiles/databaseProfiles.ts`: persisted profile/theme shape for saved connections.
- `test/databaseProfileFormPresentationModel.test.ts`: presentation-model coverage for grouped fields and theme resolution.
- `test/databaseProfileFormWebview.test.ts`: form defaults, parsing, HTML structure, and client-facing payload/rendering expectations.

## Task 1: Add Profile Theme And Adapter Fields To The Core Form Model

**Files:**
- Create: `src/core/databaseProfileTheme.ts`
- Modify: `src/core/databaseProfileForm.ts`
- Modify: `src/profiles/databaseProfiles.ts`
- Test: `test/databaseProfileFormWebview.test.ts`

- [ ] **Step 1: Extend the failing webview/core test with adapter and theme expectations**

Update `test/databaseProfileFormWebview.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  createDatabaseProfileFormModel,
  parseDatabaseProfileFormSubmission,
} from "../src/core/databaseProfileForm";
import { renderDatabaseProfileFormHtml } from "../src/views/databaseProfileFormWebview";

describe("databaseProfileFormWebview", () => {
  it("renders a database profile form with adapter and theme fields", () => {
    const html = renderDatabaseProfileFormHtml();

    expect(html).toContain('name="name"');
    expect(html).toContain('name="adapterId"');
    expect(html).toContain('name="host"');
    expect(html).toContain('name="port"');
    expect(html).toContain('name="database"');
    expect(html).toContain('name="username"');
    expect(html).toContain('name="password"');
    expect(html).toContain('name="themeAccent"');
    expect(html).toContain('name="themeIcon"');
    expect(html).toContain('data-role="advanced-toggle"');
    expect(html).toContain('type="submit"');
  });

  it("parses a submitted database profile form with explicit adapter and theme override", () => {
    const profile = parseDatabaseProfileFormSubmission({
      name: "Prod Postgres",
      adapterId: "postgres",
      host: "db.internal",
      port: "5432",
      database: "app",
      username: "app",
      password: "secret",
      themeAccent: "rose",
      themeIcon: "rocket",
    });

    expect(profile).toEqual({
      name: "Prod Postgres",
      adapterId: "postgres",
      host: "db.internal",
      port: 5432,
      database: "app",
      username: "app",
      password: "secret",
      theme: {
        accent: "rose",
        icon: "rocket",
      },
    });
  });

  it("falls back to the adapter default theme when overrides are blank", () => {
    const profile = parseDatabaseProfileFormSubmission({
      name: "Local Postgres",
      adapterId: "postgres",
      host: "localhost",
      port: "5432",
      database: "app",
      username: "app",
      password: "secret",
      themeAccent: "",
      themeIcon: "",
    });

    expect(profile.theme).toBeUndefined();
  });

  it("rejects invalid ports", () => {
    expect(() =>
      parseDatabaseProfileFormSubmission({
        name: "Broken",
        adapterId: "postgres",
        host: "localhost",
        port: "0",
        database: "app",
        username: "app",
        password: "secret",
        themeAccent: "violet",
        themeIcon: "elephant",
      }),
    ).toThrowError("Port must be a positive number.");
  });

  it("creates a default database profile form model in the core layer", () => {
    expect(createDatabaseProfileFormModel()).toEqual({
      name: "",
      adapterId: "postgres",
      host: "localhost",
      port: "5432",
      database: "",
      username: "",
      password: "",
      themeAccent: "",
      themeIcon: "",
    });
  });
});
```

- [ ] **Step 2: Run the focused test to see the expected failures**

Run:

```bash
npm test -- --run test/databaseProfileFormWebview.test.ts
```

Expected: FAIL with missing `adapterId`, `themeAccent`, and `themeIcon` fields in the form model/parser.

- [ ] **Step 3: Add the theme model helper with adapter defaults and safe fallback**

Create `src/core/databaseProfileTheme.ts`:

```ts
export type DatabaseProfileThemeAccent = "violet" | "rose" | "amber" | "emerald";
export type DatabaseProfileThemeIcon = "elephant" | "dolphin" | "leaf" | "cube" | "rocket";

export interface DatabaseProfileThemeOverride {
  accent?: DatabaseProfileThemeAccent;
  icon?: DatabaseProfileThemeIcon;
}

export interface ResolvedDatabaseProfileTheme {
  accent: DatabaseProfileThemeAccent;
  icon: DatabaseProfileThemeIcon;
  badgeLabel: string;
}

const adapterThemeDefaults: Record<string, ResolvedDatabaseProfileTheme> = {
  postgres: {
    accent: "violet",
    icon: "elephant",
    badgeLabel: "PostgreSQL",
  },
  mysql: {
    accent: "amber",
    icon: "dolphin",
    badgeLabel: "MySQL",
  },
  mariadb: {
    accent: "rose",
    icon: "leaf",
    badgeLabel: "MariaDB",
  },
  sqlite: {
    accent: "emerald",
    icon: "cube",
    badgeLabel: "SQLite",
  },
};

const fallbackTheme: ResolvedDatabaseProfileTheme = {
  accent: "violet",
  icon: "rocket",
  badgeLabel: "Database",
};

export function resolveDatabaseProfileTheme(
  adapterId: string,
  override?: DatabaseProfileThemeOverride,
): ResolvedDatabaseProfileTheme {
  const base = adapterThemeDefaults[adapterId] ?? fallbackTheme;
  return {
    accent: override?.accent ?? base.accent,
    icon: override?.icon ?? base.icon,
    badgeLabel: base.badgeLabel,
  };
}
```

- [ ] **Step 4: Thread adapter/theme fields through the form model and profile input types**

Update `src/core/databaseProfileForm.ts`:

```ts
import { DatabaseProfileInput } from "../profiles/databaseProfiles";
import {
  DatabaseProfileThemeAccent,
  DatabaseProfileThemeIcon,
  DatabaseProfileThemeOverride,
} from "./databaseProfileTheme";

export interface DatabaseProfileFormSubmission {
  name: string;
  adapterId: string;
  host: string;
  port: string;
  database: string;
  username: string;
  password: string;
  themeAccent: string;
  themeIcon: string;
}

export interface DatabaseProfileFormModel extends DatabaseProfileFormSubmission {}

export function createDatabaseProfileFormModel(): DatabaseProfileFormModel {
  return {
    name: "",
    adapterId: "postgres",
    host: "localhost",
    port: "5432",
    database: "",
    username: "",
    password: "",
    themeAccent: "",
    themeIcon: "",
  };
}

export function parseDatabaseProfileFormSubmission(
  submission: DatabaseProfileFormSubmission,
): DatabaseProfileInput {
  const port = Number.parseInt(submission.port, 10);
  if (Number.isNaN(port) || port <= 0) {
    throw new Error("Port must be a positive number.");
  }

  const adapterId = submission.adapterId.trim();
  if (adapterId !== "postgres") {
    throw new Error("Only PostgreSQL profiles can be created right now.");
  }

  const theme = toThemeOverride(submission.themeAccent, submission.themeIcon);

  return {
    name: submission.name.trim(),
    adapterId,
    host: submission.host.trim(),
    port,
    database: submission.database.trim(),
    username: submission.username.trim(),
    password: submission.password,
    theme,
  };
}

function toThemeOverride(
  accent: string,
  icon: string,
): DatabaseProfileThemeOverride | undefined {
  const normalizedAccent = accent.trim() as DatabaseProfileThemeAccent | "";
  const normalizedIcon = icon.trim() as DatabaseProfileThemeIcon | "";
  if (!normalizedAccent && !normalizedIcon) {
    return undefined;
  }

  return {
    ...(normalizedAccent ? { accent: normalizedAccent } : {}),
    ...(normalizedIcon ? { icon: normalizedIcon } : {}),
  };
}
```

Update `src/profiles/databaseProfiles.ts`:

```ts
import { randomUUID } from "node:crypto";
import { ConnectionProfile } from "../domain/types";
import { DatabaseProfileThemeOverride } from "../core/databaseProfileTheme";

export interface DatabaseProfile extends ConnectionProfile {
  passwordSecretKey: string;
  createdAt: string;
  updatedAt: string;
  lastIndexedAt?: string;
  indexExclusions?: IndexExclusionRules;
  theme?: DatabaseProfileThemeOverride;
}

export interface DatabaseProfileSummary {
  id: string;
  name: string;
  adapterId: string;
  host: string;
  port: number;
  database: string;
  username: string;
  active: boolean;
  lastIndexedAt?: string;
  indexExclusions: IndexExclusionRules;
  theme?: DatabaseProfileThemeOverride;
}

export interface DatabaseProfileInput {
  name: string;
  adapterId: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  theme?: DatabaseProfileThemeOverride;
}
```

Also update the `profile` object creation and summary mapping in `DatabaseProfileManager` to persist `theme: input.theme`.

- [ ] **Step 5: Re-run the focused parser test**

Run:

```bash
npm test -- --run test/databaseProfileFormWebview.test.ts
```

Expected: FAIL only on HTML-render expectations because the new fields are not rendered yet.

- [ ] **Step 6: Commit the core form and theme model**

```bash
git add test/databaseProfileFormWebview.test.ts src/core/databaseProfileTheme.ts src/core/databaseProfileForm.ts src/profiles/databaseProfiles.ts
git commit -m "feat: add connection profile theme model"
```

## Task 2: Build A Theme-Aware Presentation Model

**Files:**
- Modify: `src/core/databaseProfileFormPresentationModel.ts`
- Modify: `test/databaseProfileFormPresentationModel.test.ts`
- Test: `test/databaseProfileFormPresentationModel.test.ts`

- [ ] **Step 1: Write a failing presentation-model test for grouped fields and resolved profile theme**

Update `test/databaseProfileFormPresentationModel.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { createDatabaseProfileFormPresentationModel } from "../src/core/databaseProfileFormPresentationModel";

describe("databaseProfileFormPresentationModel", () => {
  it("builds a grouped, theme-aware profile form model", () => {
    const model = createDatabaseProfileFormPresentationModel({
      name: "Production",
      adapterId: "postgres",
      host: "db.internal",
      port: "5432",
      database: "app",
      username: "app",
      password: "secret",
      themeAccent: "rose",
      themeIcon: "rocket",
    });

    expect(model.title).toBe("New Connection");
    expect(model.subtitle).toBe("Save a reusable database connection profile for GPTDBA.");
    expect(model.theme.badgeLabel).toBe("PostgreSQL");
    expect(model.theme.accent).toBe("rose");
    expect(model.theme.icon).toBe("rocket");
    expect(model.fields.adapterId.label).toBe("Database type");
    expect(model.fields.adapterId.options).toEqual([
      { value: "postgres", label: "PostgreSQL", disabled: false },
      { value: "mysql", label: "MySQL", disabled: true },
      { value: "mariadb", label: "MariaDB", disabled: true },
      { value: "sqlite", label: "SQLite", disabled: true },
    ]);
    expect(model.advanced.title).toBe("Advanced settings");
    expect(model.advanced.themeAccent.options.map((option) => option.value)).toEqual([
      "violet",
      "rose",
      "amber",
      "emerald",
    ]);
    expect(model.actions.submit).toBe("Save");
  });

  it("falls back to adapter defaults when theme overrides are blank", () => {
    const model = createDatabaseProfileFormPresentationModel({
      name: "",
      adapterId: "postgres",
      host: "localhost",
      port: "5432",
      database: "",
      username: "",
      password: "",
      themeAccent: "",
      themeIcon: "",
    });

    expect(model.theme.accent).toBe("violet");
    expect(model.theme.icon).toBe("elephant");
  });
});
```

- [ ] **Step 2: Run the presentation-model test and confirm it fails first**

Run:

```bash
npm test -- --run test/databaseProfileFormPresentationModel.test.ts
```

Expected: FAIL because the presentation model does not yet expose adapter options, advanced theme controls, or resolved theme metadata.

- [ ] **Step 3: Expand the presentation model to describe layout sections and theme options**

Replace `src/core/databaseProfileFormPresentationModel.ts` with:

```ts
import { DatabaseProfileFormModel } from "./databaseProfileForm";
import {
  DatabaseProfileThemeAccent,
  DatabaseProfileThemeIcon,
  ResolvedDatabaseProfileTheme,
  resolveDatabaseProfileTheme,
} from "./databaseProfileTheme";

interface DatabaseProfileFormFieldModel {
  label: string;
  placeholder?: string;
  value: string;
  inputType?: "text" | "number" | "password";
  description?: string;
}

interface DatabaseProfileFormSelectOption {
  value: string;
  label: string;
  disabled: boolean;
}

interface DatabaseProfileFormSelectFieldModel {
  label: string;
  value: string;
  options: DatabaseProfileFormSelectOption[];
}

interface DatabaseProfileThemeOption<T extends string> {
  value: T;
  label: string;
}

export interface DatabaseProfileFormPresentationModel {
  title: string;
  subtitle: string;
  theme: ResolvedDatabaseProfileTheme;
  sections: {
    primaryTitle: string;
    advancedTitle: string;
  };
  fields: {
    name: DatabaseProfileFormFieldModel;
    adapterId: DatabaseProfileFormSelectFieldModel;
    host: DatabaseProfileFormFieldModel;
    port: DatabaseProfileFormFieldModel;
    database: DatabaseProfileFormFieldModel;
    username: DatabaseProfileFormFieldModel;
    password: DatabaseProfileFormFieldModel;
  };
  advanced: {
    title: string;
    description: string;
    themeAccent: {
      label: string;
      value: string;
      options: DatabaseProfileThemeOption<DatabaseProfileThemeAccent>[];
    };
    themeIcon: {
      label: string;
      value: string;
      options: DatabaseProfileThemeOption<DatabaseProfileThemeIcon>[];
    };
  };
  actions: {
    submit: string;
    cancel: string;
  };
}

export function createDatabaseProfileFormPresentationModel(
  model: DatabaseProfileFormModel,
): DatabaseProfileFormPresentationModel {
  return {
    title: "New Connection",
    subtitle: "Save a reusable database connection profile for GPTDBA.",
    theme: resolveDatabaseProfileTheme(model.adapterId, {
      accent: model.themeAccent || undefined,
      icon: model.themeIcon || undefined,
    }),
    sections: {
      primaryTitle: "Connection details",
      advancedTitle: "Advanced settings",
    },
    fields: {
      name: {
        label: "Connection name",
        placeholder: "Production Postgres",
        value: model.name,
        inputType: "text",
      },
      adapterId: {
        label: "Database type",
        value: model.adapterId,
        options: [
          { value: "postgres", label: "PostgreSQL", disabled: false },
          { value: "mysql", label: "MySQL", disabled: true },
          { value: "mariadb", label: "MariaDB", disabled: true },
          { value: "sqlite", label: "SQLite", disabled: true },
        ],
      },
      host: {
        label: "Host",
        value: model.host,
        inputType: "text",
      },
      port: {
        label: "Port",
        value: model.port,
        inputType: "number",
      },
      database: {
        label: "Database",
        placeholder: "app",
        value: model.database,
        inputType: "text",
      },
      username: {
        label: "Username",
        placeholder: "postgres",
        value: model.username,
        inputType: "text",
      },
      password: {
        label: "Password",
        value: model.password,
        inputType: "password",
      },
    },
    advanced: {
      title: "Advanced settings",
      description: "Adjust a visual identity for this profile without changing the active VS Code theme.",
      themeAccent: {
        label: "Theme accent",
        value: model.themeAccent,
        options: [
          { value: "violet", label: "Violet" },
          { value: "rose", label: "Rose" },
          { value: "amber", label: "Amber" },
          { value: "emerald", label: "Emerald" },
        ],
      },
      themeIcon: {
        label: "Profile icon",
        value: model.themeIcon,
        options: [
          { value: "elephant", label: "Elephant" },
          { value: "rocket", label: "Rocket" },
          { value: "dolphin", label: "Dolphin" },
          { value: "leaf", label: "Leaf" },
          { value: "cube", label: "Cube" },
        ],
      },
    },
    actions: {
      submit: "Save",
      cancel: "Cancel",
    },
  };
}
```

- [ ] **Step 4: Re-run the presentation-model test**

Run:

```bash
npm test -- --run test/databaseProfileFormPresentationModel.test.ts
```

Expected: PASS

- [ ] **Step 5: Commit the presentation-model work**

```bash
git add test/databaseProfileFormPresentationModel.test.ts src/core/databaseProfileFormPresentationModel.ts
git commit -m "feat: add themed connection form presentation model"
```

## Task 3: Rebuild The Webview Into A Sectioned, Interactive Connection Panel

**Files:**
- Modify: `src/views/databaseProfileFormWebview.ts`
- Modify: `test/databaseProfileFormWebview.test.ts`
- Test: `test/databaseProfileFormWebview.test.ts`

- [ ] **Step 1: Strengthen the HTML test to cover layout, advanced controls, and theme hooks**

Append these expectations to `test/databaseProfileFormWebview.test.ts`:

```ts
  it("renders a card layout with theme badge, advanced settings, and validation hooks", () => {
    const html = renderDatabaseProfileFormHtml();

    expect(html).toContain("data-accent=");
    expect(html).toContain('data-role="profile-card"');
    expect(html).toContain('data-role="advanced-toggle"');
    expect(html).toContain('data-role="advanced-panel"');
    expect(html).toContain('data-role="field-error"');
    expect(html).toContain("Save");
    expect(html).toContain("Cancel");
  });
```

- [ ] **Step 2: Run the webview test and confirm the HTML expectations fail**

Run:

```bash
npm test -- --run test/databaseProfileFormWebview.test.ts
```

Expected: FAIL because the current HTML is still a flat form.

- [ ] **Step 3: Replace the webview HTML/CSS/script with the new panel layout**

Update `src/views/databaseProfileFormWebview.ts` so the renderer:

- wraps the form in a card container
- renders `Connection name + Database type`, `Host + Port`, `Database`, and `Username + Password`
- exposes a theme badge and icon slot using `viewModel.theme`
- renders an `Advanced settings` toggle with `Theme accent` and `Profile icon` selects
- validates required fields and port inline before posting the submit message
- moves focus to the first invalid field on submit

Use this structure inside the template body:

```ts
  <body data-accent="${escapeAttribute(viewModel.theme.accent)}">
    <main class="shell">
      <section class="card" data-role="profile-card">
        <header class="hero">
          <div class="hero-mark" aria-hidden="true">${escapeHtml(viewModel.theme.icon)}</div>
          <div>
            <div class="badge">${escapeHtml(viewModel.theme.badgeLabel)}</div>
            <h1>${escapeHtml(viewModel.title)}</h1>
            <p class="hint">${escapeHtml(viewModel.subtitle)}</p>
          </div>
        </header>

        <form id="profile-form" novalidate>
          <section class="section">
            <h2>${escapeHtml(viewModel.sections.primaryTitle)}</h2>
            <div class="grid">
              ${renderTextField("name", viewModel.fields.name, true)}
              ${renderSelectField("adapterId", viewModel.fields.adapterId)}
              ${renderTextField("host", viewModel.fields.host, true)}
              ${renderTextField("port", viewModel.fields.port, true)}
              ${renderTextField("database", viewModel.fields.database, true, "grid-span-2")}
              ${renderTextField("username", viewModel.fields.username, true)}
              ${renderTextField("password", viewModel.fields.password, true)}
            </div>
          </section>

          <section class="section advanced">
            <button type="button" class="advanced-toggle" id="advanced-toggle" data-role="advanced-toggle" aria-expanded="false" aria-controls="advanced-panel">
              ${escapeHtml(viewModel.advanced.title)}
            </button>
            <div class="advanced-panel" id="advanced-panel" data-role="advanced-panel" hidden>
              <p class="hint">${escapeHtml(viewModel.advanced.description)}</p>
              <div class="grid">
                ${renderThemeSelect("themeAccent", viewModel.advanced.themeAccent)}
                ${renderThemeSelect("themeIcon", viewModel.advanced.themeIcon)}
              </div>
            </div>
          </section>

          <div class="actions">
            <button type="button" class="secondary" id="cancel-button">${escapeHtml(viewModel.actions.cancel)}</button>
            <button type="submit">${escapeHtml(viewModel.actions.submit)}</button>
          </div>
        </form>
      </section>
    </main>
```

Use a small validation script shaped like this:

```ts
      const requiredFieldNames = ["name", "host", "port", "database", "username", "password"];

      function setFieldError(fieldName, message) {
        const error = form.querySelector(`[data-role="field-error"][data-field="${fieldName}"]`);
        const input = form.elements.namedItem(fieldName);
        if (!(error instanceof HTMLElement) || !(input instanceof HTMLElement)) {
          return;
        }

        error.textContent = message;
        input.setAttribute("aria-invalid", message ? "true" : "false");
      }

      function validateForm() {
        let firstInvalid = null;
        for (const fieldName of requiredFieldNames) {
          const element = form.elements.namedItem(fieldName);
          if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) {
            continue;
          }

          const value = element.value.trim();
          let message = "";
          if (!value) {
            message = "This field is required.";
          } else if (fieldName === "port" && (!/^\\d+$/.test(value) || Number(value) <= 0)) {
            message = "Port must be a positive number.";
          }

          setFieldError(fieldName, message);
          if (message && !firstInvalid) {
            firstInvalid = element;
          }
        }

        return firstInvalid;
      }

      advancedToggle.addEventListener("click", () => {
        const expanded = advancedToggle.getAttribute("aria-expanded") === "true";
        advancedToggle.setAttribute("aria-expanded", String(!expanded));
        advancedPanel.hidden = expanded;
      });

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const firstInvalid = validateForm();
        if (firstInvalid) {
          firstInvalid.focus();
          return;
        }

        const data = new FormData(form);
        vscode.postMessage({
          type: "submit",
          profile: {
            name: String(data.get("name") ?? ""),
            adapterId: String(data.get("adapterId") ?? "postgres"),
            host: String(data.get("host") ?? ""),
            port: String(data.get("port") ?? ""),
            database: String(data.get("database") ?? ""),
            username: String(data.get("username") ?? ""),
            password: String(data.get("password") ?? ""),
            themeAccent: String(data.get("themeAccent") ?? ""),
            themeIcon: String(data.get("themeIcon") ?? ""),
          },
        });
      });
```

Add private render helpers at the bottom of the file for text/select/theme fields so the HTML template stays readable.

- [ ] **Step 4: Run the targeted webview test again**

Run:

```bash
npm test -- --run test/databaseProfileFormWebview.test.ts
```

Expected: PASS

- [ ] **Step 5: Run the full relevant verification set**

Run:

```bash
npm test -- --run test/databaseProfileFormPresentationModel.test.ts test/databaseProfileFormWebview.test.ts
npm run compile
```

Expected:

- Vitest reports both test files passing.
- TypeScript compile completes without errors and writes `dist/*`.

- [ ] **Step 6: Commit the webview UX rebuild**

```bash
git add src/views/databaseProfileFormWebview.ts test/databaseProfileFormWebview.test.ts
git commit -m "feat: redesign connection form webview"
```

## Task 4: Final Consistency Pass For Profile Theme Persistence

**Files:**
- Modify: `src/profiles/databaseProfiles.ts`
- Test: `test/databaseProfileFormWebview.test.ts`

- [ ] **Step 1: Add a regression test assertion that saved profile summaries keep theme overrides**

If `test/databaseProfiles.test.ts` already exists, update it. Otherwise create `test/databaseProfiles.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { DatabaseProfileManager } from "../src/profiles/databaseProfiles";

describe("DatabaseProfileManager", () => {
  it("persists profile theme overrides in the summary", async () => {
    const state = new Map<string, unknown>();
    const secrets = new Map<string, string>();
    const manager = new DatabaseProfileManager(
      {
        get: (key) => state.get(key),
        update: (key, value) => {
          state.set(key, value);
        },
      },
      {
        store: (key, value) => {
          secrets.set(key, value);
        },
        get: (key) => secrets.get(key),
        delete: (key) => {
          secrets.delete(key);
        },
      },
    );

    const profile = await manager.addProfile({
      name: "Production",
      adapterId: "postgres",
      host: "db.internal",
      port: 5432,
      database: "app",
      username: "app",
      password: "secret",
      theme: {
        accent: "rose",
        icon: "rocket",
      },
    });

    expect(profile.theme).toEqual({
      accent: "rose",
      icon: "rocket",
    });
  });
});
```

- [ ] **Step 2: Run the persistence regression test**

Run:

```bash
npm test -- --run test/databaseProfiles.test.ts
```

Expected: PASS

- [ ] **Step 3: Run the final verification pass**

Run:

```bash
npm test -- --run test/databaseProfiles.test.ts test/databaseProfileFormPresentationModel.test.ts test/databaseProfileFormWebview.test.ts
npm run compile
```

Expected: all selected tests pass and TypeScript compile succeeds.

- [ ] **Step 4: Commit the persistence regression coverage**

```bash
git add test/databaseProfiles.test.ts src/profiles/databaseProfiles.ts
git commit -m "test: cover themed connection profile persistence"
```

## Self-Review

- Spec coverage: The plan covers explicit adapter selection, progressive disclosure, advanced settings, inline validation, theme defaults, profile overrides, and persistence of theme overrides on saved profiles.
- Placeholder scan: No `TODO`, `TBD`, or “similar to above” instructions remain; each code-changing step includes concrete snippets and verification commands.
- Type consistency: The same names are used throughout the plan: `adapterId`, `themeAccent`, `themeIcon`, `theme`, `resolveDatabaseProfileTheme`, and `DatabaseProfileThemeOverride`.

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-06-08-connection-form-ux.md`. Two execution options:

**1. Subagent-Driven (recommended)** - I dispatch a fresh subagent per task, review between tasks, fast iteration

**2. Inline Execution** - Execute tasks in this session using executing-plans, batch execution with checkpoints

Which approach?
