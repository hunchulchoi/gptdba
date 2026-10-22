import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  createDatabaseProfileFormModel,
  parseDatabaseProfileFormSubmission,
} from "../src/core/databaseProfileForm";
import { createFallbackLocalizer } from "../src/core/i18n";
import {
  DatabaseProfileInput,
  DatabaseProfileManager,
  KeyValueStore,
  SecretStore,
} from "../src/profiles/databaseProfiles";
import { renderDatabaseProfileFormHtml } from "../src/views/databaseProfileFormWebview";

describe("databaseProfileFormWebview", () => {
  it("renders localized profile form chrome", () => {
    const localizer = createFallbackLocalizer({
      "profileForm.title": "새 연결",
      "profileForm.subtitle": "GPTDBA에서 재사용할 데이터베이스 연결 프로필을 저장합니다.",
      "profileForm.sections.primaryTitle": "연결 정보",
      "profileForm.fields.name.label": "연결 이름",
      "profileForm.actions.submit": "저장",
      "profileForm.actions.testConnection": "연결 테스트",
      "profileForm.actions.cancel": "취소",
      "webview.profileForm.documentTitle": "GPTDBA 연결",
    });

    const html = renderDatabaseProfileFormHtml(createDatabaseProfileFormModel(), "vscode-resource:", localizer);

    expect(html).toContain("<title>GPTDBA 연결</title>");
    expect(html).toContain("새 연결");
    expect(html).toContain("연결 이름");
    expect(html).toContain("연결 테스트");
  });
  it("renders a sectioned database profile form with theme and validation hooks", () => {
    const html = renderDatabaseProfileFormHtml({
      name: "Warehouse",
      adapterId: "postgres",
      host: "db.internal",
      port: "5432",
      database: "analytics",
      username: "reader",
      password: "",
      themeAccent: "rose",
      themeIcon: "rocket",
    });

    expect(html).toContain('class="profile-shell"');
    expect(html).toContain('class="profile-card theme-rose"');
    expect(html).toContain('data-theme-accent="rose"');
    expect(html).toContain('data-role="profile-card"');
    expect(html).toContain('data-role="profile-icon"');
    expect(html).toContain('data-role="profile-badge"');
    expect(html).not.toContain('data-theme-icon="rocket"');
    expect(html).toContain("PostgreSQL");
    expect(html).toContain('name="name"');
    expect(html).toContain('value="Warehouse"');
    expect(html).toContain('name="name"');
    expect(html).toContain('name="adapterId"');
    expect(html.indexOf('data-field="adapterId"')).toBeLessThan(html.indexOf('data-field="name"'));
    expect(html.indexOf('data-field="name"')).toBeLessThan(html.indexOf('data-field="themeAccent"'));
    expect(html.indexOf('data-field="themeAccent"')).toBeLessThan(html.indexOf('data-field="host"'));
    expect(html).toContain('class="field-grid primary-grid"');
    expect(html).toContain('class="field-grid connection-grid"');
    expect(html.indexOf('data-field="host"')).toBeLessThan(html.indexOf('data-field="port"'));
    expect(html.indexOf('data-field="port"')).toBeLessThan(html.indexOf('data-field="database"'));
    expect(html).not.toContain('class="field full-width" data-field="database"');
    expect(html).toContain('data-role="visual-select"');
    expect(html).toContain('data-role="visual-select-menu"');
    expect(html).toContain('class="visual-select-swatch"');
    expect(html).not.toContain('class="visual-select-icon"');
    expect(html).toContain('class="visual-select-dbms-icon"');
    expect(html).toContain('data-dbms-icon-svg="true"');
    expect(html).toContain('data-default-accent="violet"');
    expect(html).toContain('data-default-port="5432"');
    expect(html).toContain('data-default-port="1521"');
    expect(html).toContain("updateProfilePreview");
    expect(html).toContain("updateAdapterDefaultPort");
    expect(html).toContain('<option value="postgres" selected');
    expect(html).toContain('<option value="mysql" disabled');
    expect(html).toContain('name="host"');
    expect(html).toContain('name="port"');
    expect(html).toContain('name="database"');
    expect(html).toContain('name="username"');
    expect(html).toContain('name="password"');
    expect(html).not.toContain('data-required-message="Password is required."');
    expect(html).toContain('name="themeAccent"');
    expect(html).toContain('<option value="rose" selected');
    expect(html).toContain('data-accent-color="#e46b93"');
    expect(html).toContain('style="--option-color: #e46b93"');
    expect(html).not.toContain('name="themeIcon"');
    expect(html).not.toContain('data-profile-icon=');
    expect(html).not.toContain('data-role="advanced-toggle"');
    expect(html).not.toContain('data-role="advanced-panel"');
    expect(html).toContain('data-field="name"');
    expect(html).toContain('data-field="port"');
    expect(html).toContain('data-role="field-error"');
    expect(html).toContain('data-required-message="Name is required."');
    expect(html).toContain('data-port-message-invalid="Port must be a positive number."');
    expect(html).toContain('data-port-message-range="Port must be between 1 and 65535."');
    expect(html).toContain("focusFirstInvalidField");
    expect(html).toContain('themeAccent: String(data.get("themeAccent") ?? "")');
    expect(html).not.toContain('themeIcon: String(data.get("themeIcon") ?? "")');
    expect(html).toContain('adapterId: String(data.get("adapterId") ?? "")');
    expect(html).toContain("Test Connection");
    expect(html).toContain('id="test-connection-button"');
    expect(html).toContain('id="save-button" disabled');
    expect(html).toContain("data-dbms-icon");
    expect(html).toContain('type="submit"');
  });

  it("uses a strong nonce consistently in CSP and script tags", () => {
    const html = renderDatabaseProfileFormHtml();
    const cspMatch = html.match(/script-src 'nonce-([^']+)'/);
    const scriptMatch = html.match(/<script nonce="([^"]+)">/);

    expect(cspMatch?.[1]).toBeDefined();
    expect(scriptMatch?.[1]).toBeDefined();
    expect(cspMatch?.[1]).toBe(scriptMatch?.[1]);
    expect(cspMatch?.[1]).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  });

  it("blocks saving until a connection test succeeds", () => {
    const runtime = mountWebviewRuntime({
      name: "Warehouse",
      adapterId: "postgres",
      host: "db.internal",
      port: "5432",
      database: "analytics",
      username: "reader",
      password: "",
      themeAccent: "rose",
      themeIcon: "rocket",
    });

    expect(runtime.saveButton.disabled).toBe(true);

    runtime.submitForm();

    expect(runtime.messages).toEqual([]);

    runtime.receiveTestConnectionResult(true);

    expect(runtime.saveButton.disabled).toBe(false);

    runtime.submitForm();

    expect(runtime.messages).toEqual([
      {
        type: "submit",
        profile: {
          name: "Warehouse",
          adapterId: "postgres",
          host: "db.internal",
          port: "5432",
          database: "analytics",
          username: "reader",
          password: "",
          themeAccent: "rose",
        },
      },
    ]);
    expect(runtime.fields.password.focused).toBe(false);
  });

  it("disables saving again when tested connection fields change", () => {
    const runtime = mountWebviewRuntime();

    runtime.receiveTestConnectionResult(true);
    expect(runtime.saveButton.disabled).toBe(false);

    runtime.fields.host.value = "db.changed.internal";
    runtime.fields.host.dispatch("input");

    expect(runtime.saveButton.disabled).toBe(true);
  });

  it("sends cancel messages", () => {
    const runtime = mountWebviewRuntime();

    runtime.clickCancel();

    expect(runtime.messages).toEqual([{ type: "cancel" }]);
  });

  it("posts a test connection message without submitting the form", () => {
    const runtime = mountWebviewRuntime({
      name: "Warehouse",
      adapterId: "oracle",
      host: "db.internal",
      port: "1521",
      database: "XEPDB1",
      username: "reader",
      password: "secret",
    });

    runtime.clickTestConnection();

    expect(runtime.messages).toEqual([
      {
        type: "testConnection",
        profile: {
          name: "Warehouse",
          adapterId: "oracle",
          host: "db.internal",
          port: "1521",
          database: "XEPDB1",
          username: "reader",
          password: "secret",
          themeAccent: "",
        },
      },
    ]);
  });

  it("blocks test connection when required fields are invalid", () => {
    const runtime = mountWebviewRuntime({
      name: "Warehouse",
      adapterId: "postgres",
      host: "db.internal",
      port: "0",
      database: "analytics",
      username: "reader",
      password: "",
    });

    runtime.clickTestConnection();

    expect(runtime.messages).toEqual([]);
    expect(runtime.fieldContainers.port.getAttribute("data-invalid")).toBe("true");
  });

  it("blocks invalid submit, shows inline errors, and focuses the first invalid field", () => {
    const runtime = mountWebviewRuntime({
      name: "   ",
      adapterId: "postgres",
      host: "db.internal",
      port: "70000",
      database: "analytics",
      username: "reader",
      password: "",
      themeAccent: "",
      themeIcon: "",
    });

    runtime.submitForm();

    expect(runtime.messages).toEqual([]);
    expect(runtime.fieldContainers.name.getAttribute("data-invalid")).toBe("true");
    expect(runtime.fieldErrors.name.textContent).toBe("Name is required.");
    expect(runtime.fieldContainers.port.getAttribute("data-invalid")).toBe("true");
    expect(runtime.fieldErrors.port.textContent).toBe("Port must be between 1 and 65535.");
    expect(runtime.fields.name.focused).toBe(true);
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

  it("parses Oracle profiles using database as service name", () => {
    const profile = parseDatabaseProfileFormSubmission({
      name: "Local Oracle",
      adapterId: "oracle",
      host: "localhost",
      port: "1521",
      database: "XEPDB1",
      username: "app",
      password: "secret",
      themeAccent: "",
      themeIcon: "",
    });

    expect(profile).toEqual({
      name: "Local Oracle",
      adapterId: "oracle",
      host: "localhost",
      port: 1521,
      database: "XEPDB1",
      username: "app",
      password: "secret",
      theme: undefined,
    });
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

  it("rejects out-of-range ports", () => {
    expect(() =>
      parseDatabaseProfileFormSubmission({
        name: "Broken",
        adapterId: "postgres",
        host: "localhost",
        port: "70000",
        database: "app",
        username: "app",
        password: "secret",
        themeAccent: "",
        themeIcon: "",
      }),
    ).toThrowError("Port must be between 1 and 65535.");
  });

  it.each([
    ["name", { name: "   ", host: "localhost", database: "app", username: "app" }, "Name is required."],
    ["host", { name: "Prod", host: "   ", database: "app", username: "app" }, "Host is required."],
    ["database", { name: "Prod", host: "localhost", database: "   ", username: "app" }, "Database is required."],
    ["username", { name: "Prod", host: "localhost", database: "app", username: "   " }, "Username is required."],
  ])("rejects blank required %s fields", (_field, overrides, message) => {
    expect(() =>
      parseDatabaseProfileFormSubmission({
        name: "Prod",
        adapterId: "postgres",
        host: "localhost",
        port: "5432",
        database: "app",
        username: "app",
        password: "secret",
        themeAccent: "",
        themeIcon: "",
        ...overrides,
      }),
    ).toThrowError(message);
  });

  it("rejects unsupported adapters even when a theme default exists for them", () => {
    expect(() =>
      parseDatabaseProfileFormSubmission({
        name: "MySQL Prod",
        adapterId: "mysql",
        host: "localhost",
        port: "3306",
        database: "app",
        username: "app",
        password: "secret",
        themeAccent: "",
        themeIcon: "",
      }),
    ).toThrowError('Unsupported adapter: mysql. Supported adapters: postgres, oracle.');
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

  it.each([
    [
      "blank name",
      { name: "   " },
      "Name is required.",
    ],
    [
      "blank host",
      { host: "   " },
      "Host is required.",
    ],
    [
      "blank database",
      { database: "   " },
      "Database is required.",
    ],
    [
      "blank username",
      { username: "   " },
      "Username is required.",
    ],
    [
      "unsupported adapter",
      { adapterId: "mysql" as DatabaseProfileInput["adapterId"] },
      "Unsupported adapter: mysql. Supported adapters: postgres, oracle.",
    ],
    [
      "port above range",
      { port: 70000 },
      "Port must be between 1 and 65535.",
    ],
  ])("manager rejects direct invalid input for %s", async (_caseName, overrides, message) => {
    const manager = new DatabaseProfileManager(createMemoryState(), createMemorySecrets());

    await expect(
      manager.addProfile({
        name: "Prod",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        password: "secret",
        ...overrides,
      }),
    ).rejects.toThrowError(message);
  });
});

function createMemoryState(): KeyValueStore {
  const values = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return values.get(key) as T | undefined;
    },
    update<T>(key: string, value: T): void {
      values.set(key, value);
    },
  };
}

function createMemorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    store(key: string, value: string): void {
      values.set(key, value);
    },
    get(key: string): string | undefined {
      return values.get(key);
    },
    delete(key: string): void {
      values.delete(key);
    },
  };
}

interface RuntimeModelOverrides {
  name?: string;
  adapterId?: string;
  host?: string;
  port?: string;
  database?: string;
  username?: string;
  password?: string;
  themeAccent?: string;
  themeIcon?: string;
}

function mountWebviewRuntime(overrides: RuntimeModelOverrides = {}) {
  const model = {
    ...createDatabaseProfileFormModel(),
    database: "app",
    username: "postgres",
    ...overrides,
  };
  const html = renderDatabaseProfileFormHtml(model);
  const script = extractInlineScript(html);
  const messages: unknown[] = [];
  const fieldContainers = createNamedRecord(() => new TestFieldContainer());
  const fieldErrors = createNamedRecord(() => new TestElement());
  const fields = {
    name: new TestInput(model.name, { requiredMessage: "Name is required." }),
    adapterId: new TestSelect(model.adapterId, { requiredMessage: "Database type is required." }),
    host: new TestInput(model.host, { requiredMessage: "Host is required." }),
    port: new TestInput(model.port, {
      requiredMessage: "Port is required.",
      portMessageInvalid: "Port must be a positive number.",
      portMessageRange: "Port must be between 1 and 65535.",
    }),
    database: new TestInput(model.database, { requiredMessage: "Database is required." }),
    username: new TestInput(model.username, { requiredMessage: "Username is required." }),
    password: new TestInput(model.password),
    themeAccent: new TestSelect(model.themeAccent),
    themeIcon: new TestSelect(model.themeIcon),
  };

  for (const [name, container] of Object.entries(fieldContainers)) {
    container.errorElement = fieldErrors[name];
  }

  const elements = new TestElements(fields);
  const form = new TestForm(fieldContainers, elements);
  const cancelButton = new TestElement();
  const testConnectionButton = new TestElement();
  const saveButton = new TestElement();
  const windowListeners = new Map<string, Array<(event: { data: unknown }) => void>>();
  const document = {
    getElementById(id: string) {
      if (id === "profile-form") {
        return form;
      }
      if (id === "cancel-button") {
        return cancelButton;
      }
      if (id === "test-connection-button") {
        return testConnectionButton;
      }
      if (id === "save-button") {
        return saveButton;
      }
      return null;
    },
    querySelector(selector: string) {
      return null;
    },
  };

  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({
      postMessage(message: unknown) {
        messages.push(message);
      },
    }),
    document,
    window: {
      addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
        const listeners = windowListeners.get(type) ?? [];
        listeners.push(listener);
        windowListeners.set(type, listeners);
      },
    },
    FormData: class {
      constructor(private readonly target: TestForm) {}

      get(name: string): string | null {
        const field = this.target.elements.namedItem(name);
        if (field instanceof TestInput || field instanceof TestSelect) {
          return field.value;
        }
        return null;
      }
    },
    HTMLElement: TestElement,
    HTMLInputElement: TestInput,
    HTMLSelectElement: TestSelect,
  });

  return {
    html,
    messages,
    form,
    fields,
    saveButton,
    fieldContainers,
    fieldErrors,
    submitForm() {
      form.dispatch("submit");
    },
    clickCancel() {
      cancelButton.dispatch("click");
    },
    clickTestConnection() {
      testConnectionButton.dispatch("click");
    },
    receiveTestConnectionResult(ok: boolean) {
      for (const listener of windowListeners.get("message") ?? []) {
        listener({ data: { type: "testConnectionResult", ok } });
      }
    },
  };
}

function extractInlineScript(html: string): string {
  const match = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  if (!match) {
    throw new Error("Expected inline webview script.");
  }

  return match[1];
}

function createNamedRecord<T>(factory: () => T): Record<string, T> {
  return {
    name: factory(),
    adapterId: factory(),
    host: factory(),
    port: factory(),
    database: factory(),
    username: factory(),
    password: factory(),
    themeAccent: factory(),
    themeIcon: factory(),
  };
}

class TestElement {
  readonly dataset: Record<string, string>;
  hidden = false;
  disabled = false;
  textContent = "";
  focused = false;
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(event: TestEvent) => void>>();

  constructor(dataset: Record<string, string> = {}) {
    this.dataset = { ...dataset };
  }

  addEventListener(type: string, listener: (event: TestEvent) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type: string): TestEvent {
    const event = new TestEvent();
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
    return event;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "disabled") {
      this.disabled = true;
    }
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") {
      this.disabled = false;
    }
  }

  focus(): void {
    this.focused = true;
  }

  querySelector(_selector: string): TestElement | null {
    return null;
  }
}

class TestInput extends TestElement {
  constructor(public value: string, dataset: Record<string, string> = {}) {
    super(dataset);
  }
}

class TestSelect extends TestElement {
  constructor(public value: string, dataset: Record<string, string> = {}) {
    super(dataset);
  }
}

class TestEvent {
  defaultPrevented = false;

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class TestFieldContainer extends TestElement {
  errorElement = new TestElement();
}

class TestElements {
  constructor(private readonly fields: Record<string, TestInput | TestSelect>) {}

  namedItem(name: string): TestInput | TestSelect | null {
    return this.fields[name] ?? null;
  }
}

class TestForm extends TestElement {
  constructor(
    private readonly fieldContainers: Record<string, TestFieldContainer>,
    readonly elements: TestElements,
  ) {
    super();
  }

  override querySelector(selector: string): TestElement | null {
    const fieldMatch = selector.match(/^\[data-field="([^"]+)"\](?: \[data-role="field-error"\])?$/);
    if (!fieldMatch) {
      return null;
    }

    const container = this.fieldContainers[fieldMatch[1]];
    if (!container) {
      return null;
    }

    return selector.includes("[data-role=\"field-error\"]") ? container.errorElement : container;
  }
}
