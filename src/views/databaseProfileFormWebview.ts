import { randomBytes } from "node:crypto";
import { createDatabaseProfileFormModel, DatabaseProfileFormModel } from "../core/databaseProfileForm";
import {
  createDatabaseProfileFormPresentationModel,
} from "../core/databaseProfileFormPresentationModel";
import { defaultLocalizer, Localizer } from "../core/i18n";

export function renderDatabaseProfileFormHtml(
  model: DatabaseProfileFormModel = createDatabaseProfileFormModel(),
  cspSource = "vscode-resource:",
  localizer: Localizer = defaultLocalizer,
): string {
  const viewModel = createDatabaseProfileFormPresentationModel(model, localizer);
  const nonce = createNonce();
  const themeClass = `theme-${viewModel.theme.accent}`;
  return `<!DOCTYPE html>
<html lang="ko">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(localizer.t("webview.profileForm.documentTitle"))}</title>
    <style>
      :root {
        color-scheme: light dark;
      }
      body {
        margin: 0;
        min-height: 100vh;
        color: var(--vscode-foreground);
        background: var(--vscode-editor-background);
        font-family: var(--vscode-font-family);
      }
      button,
      input,
      select {
        font: inherit;
      }
      .profile-shell {
        min-height: 100vh;
        box-sizing: border-box;
        padding: 24px;
        display: flex;
        align-items: center;
        justify-content: center;
        background:
          radial-gradient(circle at top left, color-mix(in srgb, var(--profile-accent) 16%, transparent), transparent 36%),
          linear-gradient(180deg, color-mix(in srgb, var(--profile-accent) 7%, transparent), transparent 28%);
      }
      .profile-card {
        --profile-accent: var(--vscode-button-background);
        width: min(100%, 880px);
        border: 1px solid color-mix(in srgb, var(--profile-accent) 34%, var(--vscode-panel-border, transparent));
        border-radius: 20px;
        background:
          linear-gradient(180deg, color-mix(in srgb, var(--profile-accent) 10%, var(--vscode-editorWidget-background, var(--vscode-editor-background))), var(--vscode-editorWidget-background, var(--vscode-editor-background)) 26%),
          var(--vscode-editorWidget-background, var(--vscode-editor-background));
        box-shadow: 0 22px 54px rgba(0, 0, 0, 0.18);
        overflow: hidden;
      }
      .theme-violet {
        --profile-accent: #7c6cff;
      }
      .theme-rose {
        --profile-accent: #e46b93;
      }
      .theme-amber {
        --profile-accent: #d39b29;
      }
      .theme-emerald {
        --profile-accent: #2ea46f;
      }
      .profile-header {
        padding: 24px 24px 18px;
        border-bottom: 1px solid color-mix(in srgb, var(--profile-accent) 24%, var(--vscode-panel-border, transparent));
      }
      .profile-badge-row {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-bottom: 14px;
      }
      .profile-icon {
        width: 40px;
        height: 40px;
        border-radius: 14px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 18px;
        background: color-mix(in srgb, var(--profile-accent) 10%, transparent);
        color: var(--profile-accent);
        overflow: hidden;
      }
      .profile-icon svg {
        width: 34px;
        height: 34px;
        display: block;
      }
      .profile-badge {
        display: inline-flex;
        align-items: center;
        padding: 5px 10px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0.02em;
        color: var(--profile-accent);
        background: color-mix(in srgb, var(--profile-accent) 16%, transparent);
      }
      h1 {
        margin: 0;
        font-size: 22px;
        line-height: 1.2;
      }
      .hint {
        margin: 8px 0 0;
        color: var(--vscode-descriptionForeground);
        font-size: 13px;
        line-height: 1.5;
      }
      form {
        display: grid;
        gap: 20px;
        padding: 24px;
      }
      .section {
        display: grid;
        gap: 14px;
      }
      .section-heading {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .section-title {
        margin: 0;
        font-size: 13px;
        font-weight: 700;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: color-mix(in srgb, var(--profile-accent) 62%, var(--vscode-foreground));
      }
      .field-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 14px;
      }
      .field-grid.primary-grid {
        grid-template-columns: minmax(170px, 0.95fr) minmax(220px, 1.25fr) minmax(180px, 1fr);
      }
      .field-grid.connection-grid {
        grid-template-columns: minmax(0, 1.35fr) minmax(110px, 0.55fr) minmax(0, 1.1fr);
      }
      .field {
        display: grid;
        gap: 6px;
      }
      .field.full-width {
        grid-column: 1 / -1;
      }
      .field-label {
        font-size: 12px;
        font-weight: 600;
        color: var(--vscode-foreground);
      }
      .field-description {
        font-size: 12px;
        color: var(--vscode-descriptionForeground);
      }
      input,
      select {
        width: 100%;
        box-sizing: border-box;
        padding: 10px 12px;
        border: 1px solid var(--vscode-input-border, transparent);
        border-radius: 10px;
        background: var(--vscode-input-background);
        color: var(--vscode-input-foreground);
        outline: none;
        transition: border-color 120ms ease, box-shadow 120ms ease, background 120ms ease;
      }
      input:focus,
      select:focus {
        border-color: var(--profile-accent);
        box-shadow: 0 0 0 1px var(--profile-accent);
      }
      .native-select {
        position: absolute;
        width: 1px;
        height: 1px;
        opacity: 0;
        pointer-events: none;
      }
      .visual-select {
        position: relative;
      }
      .visual-select-button {
        width: 100%;
        min-height: 42px;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        border: 1px solid var(--vscode-input-border, transparent);
        border-radius: 10px;
        padding: 8px 10px;
        background: var(--vscode-input-background);
        color: var(--vscode-input-foreground);
        text-align: left;
      }
      .visual-select-value,
      .visual-select-option-content {
        min-width: 0;
        display: inline-flex;
        align-items: center;
        gap: 8px;
      }
      .visual-select-menu {
        position: absolute;
        z-index: 20;
        inset-inline: 0;
        top: calc(100% + 4px);
        display: grid;
        gap: 2px;
        padding: 6px;
        border: 1px solid var(--vscode-dropdown-border, var(--vscode-panel-border, transparent));
        border-radius: 10px;
        background: var(--vscode-dropdown-background, var(--vscode-input-background));
        box-shadow: 0 12px 28px rgba(0, 0, 0, 0.22);
      }
      .visual-select-menu[hidden] {
        display: none;
      }
      .visual-select-option {
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        border: 0;
        border-radius: 8px;
        padding: 8px 10px;
        background: transparent;
        color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
        text-align: left;
      }
      .visual-select-option:hover,
      .visual-select-option[data-selected="true"] {
        background: var(--vscode-list-hoverBackground, color-mix(in srgb, var(--profile-accent) 12%, transparent));
      }
      .visual-select-option:disabled {
        opacity: 0.48;
        cursor: not-allowed;
      }
      .visual-select-swatch,
      .visual-select-dbms-icon {
        width: 20px;
        height: 20px;
        flex: 0 0 20px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 6px;
        font-size: 11px;
        font-weight: 700;
      }
      .visual-select-swatch {
        background: var(--option-color);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.28);
      }
      .visual-select-dbms-icon {
        overflow: hidden;
        background: transparent;
      }
      .visual-select-dbms-icon svg {
        width: 20px;
        height: 20px;
        display: block;
      }
      .visual-select-caret {
        color: var(--vscode-descriptionForeground);
      }
      .field[data-invalid="true"] input,
      .field[data-invalid="true"] select {
        border-color: var(--vscode-inputValidation-errorBorder, #d33b3b);
        box-shadow: 0 0 0 1px var(--vscode-inputValidation-errorBorder, #d33b3b);
      }
      .field[data-invalid="true"] .visual-select-button {
        border-color: var(--vscode-inputValidation-errorBorder, #d33b3b);
        box-shadow: 0 0 0 1px var(--vscode-inputValidation-errorBorder, #d33b3b);
      }
      .field-error {
        min-height: 16px;
        font-size: 11px;
        color: var(--vscode-inputValidation-errorForeground, #f14c4c);
      }
      .actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 10px;
        padding-top: 4px;
        border-top: 1px solid var(--vscode-panel-border, transparent);
      }
      button {
        border: 0;
        border-radius: 10px;
        padding: 10px 16px;
        cursor: pointer;
      }
      button[type="submit"] {
        background: var(--vscode-button-background);
        color: var(--vscode-button-foreground);
      }
      button.secondary {
        background: var(--vscode-button-secondaryBackground);
        color: var(--vscode-button-secondaryForeground);
      }
      @media (max-width: 720px) {
        .profile-shell {
          padding: 16px;
          align-items: stretch;
        }
        .profile-card {
          width: 100%;
        }
        .field-grid {
          grid-template-columns: 1fr;
        }
        .field-grid.primary-grid {
          grid-template-columns: 1fr;
        }
        .field-grid.connection-grid {
          grid-template-columns: 1fr;
        }
      }
    </style>
  </head>
  <body>
    <div class="profile-shell">
      <div class="profile-card ${escapeAttribute(themeClass)}" data-role="profile-card" data-theme-accent="${escapeAttribute(viewModel.theme.accent)}">
        <header class="profile-header">
          <div class="profile-badge-row">
            <span class="profile-icon" data-role="profile-icon" aria-hidden="true">${sanitizeInlineSvg(viewModel.theme.dbmsIconSvg)}</span>
            <span class="profile-badge" data-role="profile-badge">${escapeHtml(viewModel.theme.badgeLabel)}</span>
          </div>
          <h1>${escapeHtml(viewModel.title)}</h1>
          <p class="hint">${escapeHtml(viewModel.subtitle)}</p>
        </header>
        <form id="profile-form" novalidate>
          <section class="section" aria-labelledby="primary-section-title">
            <div class="section-heading">
              <h2 class="section-title" id="primary-section-title">${escapeHtml(viewModel.sections.primaryTitle)}</h2>
            </div>
            <div class="field-grid primary-grid">
              ${renderSelectField({
                name: "adapterId",
                label: viewModel.fields.adapterId.label,
                value: viewModel.fields.adapterId.value,
                options: viewModel.fields.adapterId.options,
                requiredMessage: "Database type is required.",
              })}
              ${renderInputField({
                name: "name",
                label: viewModel.fields.name.label,
                value: viewModel.fields.name.value,
                placeholder: viewModel.fields.name.placeholder,
                type: viewModel.fields.name.inputType ?? "text",
                requiredMessage: "Name is required.",
                autofocus: true,
              })}
              ${renderSelectField({
                name: "themeAccent",
                label: viewModel.fields.themeAccent.label,
                value: viewModel.fields.themeAccent.value,
                options: [
                  { value: "", label: "Use adapter default", disabled: false },
                  ...viewModel.fields.themeAccent.options,
                ],
              })}
            </div>
            <div class="field-grid connection-grid">
              ${renderInputField({
                name: "host",
                label: viewModel.fields.host.label,
                value: viewModel.fields.host.value,
                placeholder: viewModel.fields.host.placeholder,
                type: viewModel.fields.host.inputType ?? "text",
                requiredMessage: "Host is required.",
              })}
              ${renderInputField({
                name: "port",
                label: viewModel.fields.port.label,
                value: viewModel.fields.port.value,
                placeholder: viewModel.fields.port.placeholder,
                type: viewModel.fields.port.inputType ?? "text",
                requiredMessage: "Port is required.",
                min: "1",
                max: "65535",
                inputMode: "numeric",
                extraAttributes:
                  ' data-port-message-invalid="Port must be a positive number." data-port-message-range="Port must be between 1 and 65535."',
              })}
              ${renderInputField({
                name: "database",
                label: viewModel.fields.database.label,
                value: viewModel.fields.database.value,
                placeholder: viewModel.fields.database.placeholder,
                type: viewModel.fields.database.inputType ?? "text",
                requiredMessage: "Database is required.",
              })}
            </div>
            <div class="field-grid">
              ${renderInputField({
                name: "username",
                label: viewModel.fields.username.label,
                value: viewModel.fields.username.value,
                placeholder: viewModel.fields.username.placeholder,
                type: viewModel.fields.username.inputType ?? "text",
                requiredMessage: "Username is required.",
              })}
              ${renderInputField({
                name: "password",
                label: viewModel.fields.password.label,
                value: viewModel.fields.password.value,
                placeholder: viewModel.fields.password.placeholder,
                type: viewModel.fields.password.inputType ?? "password",
              })}
            </div>
          </section>
          <div class="actions">
            <button type="button" class="secondary" id="test-connection-button">${escapeHtml(viewModel.actions.testConnection)}</button>
            <button type="button" class="secondary" id="cancel-button">${escapeHtml(viewModel.actions.cancel)}</button>
            <button type="submit" id="save-button" disabled>${escapeHtml(viewModel.actions.submit)}</button>
          </div>
        </form>
      </div>
    </div>
    <script nonce="${nonce}">
      const vscode = acquireVsCodeApi();
      const form = document.getElementById("profile-form");
      const cancelButton = document.getElementById("cancel-button");
      const testConnectionButton = document.getElementById("test-connection-button");
      const saveButton = document.getElementById("save-button");
      const profileCard = document.querySelector('[data-role="profile-card"]');
      const profileIcon = document.querySelector('[data-role="profile-icon"]');
      const profileBadge = document.querySelector('[data-role="profile-badge"]');
      const requiredFieldNames = ["name", "adapterId", "host", "port", "database", "username"];
      const connectionFieldNames = [...requiredFieldNames, "password", "themeAccent"];
      let currentAdapterDefaultPort = selectedVisualOption("adapterId")?.getAttribute("data-default-port") || "";
      let connectionTestSucceeded = false;

      function getFieldContainer(name) {
        return form.querySelector('[data-field="' + name + '"]');
      }

      function getErrorElement(name) {
        return form.querySelector('[data-field="' + name + '"] [data-role="field-error"]');
      }

      function setFieldError(name, message) {
        const container = getFieldContainer(name);
        const error = getErrorElement(name);
        if (!container || !error) {
          return;
        }

        if (message) {
          container.setAttribute("data-invalid", "true");
          error.textContent = message;
        } else {
          container.removeAttribute("data-invalid");
          error.textContent = "";
        }
      }

      function validateRequiredField(name) {
        const field = form.elements.namedItem(name);
        if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) {
          return null;
        }

        const requiredMessage = field.dataset.requiredMessage || field.getAttribute("data-required-message");
        const value = field.value.trim();
        if (!value) {
          return requiredMessage || "This field is required.";
        }

        return null;
      }

      function validatePortField() {
        const field = form.elements.namedItem("port");
        if (!(field instanceof HTMLInputElement)) {
          return null;
        }

        const value = field.value.trim();
        if (!value) {
          return field.dataset.requiredMessage || "Port is required.";
        }

        if (!/^\\d+$/.test(value) || Number.parseInt(value, 10) <= 0) {
          return field.dataset.portMessageInvalid || "Port must be a positive number.";
        }

        if (Number.parseInt(value, 10) > 65535) {
          return field.dataset.portMessageRange || "Port must be between 1 and 65535.";
        }

        return null;
      }

      function validateField(name) {
        let message = null;

        if (name === "port") {
          message = validatePortField();
        } else if (requiredFieldNames.includes(name)) {
          message = validateRequiredField(name);
        }

        setFieldError(name, message);
        return message;
      }

      function focusFirstInvalidField(names) {
        for (const name of names) {
          const field = form.elements.namedItem(name);
          if (!(field instanceof HTMLElement)) {
            continue;
          }

          const container = getFieldContainer(name);
          if (container && container.getAttribute("data-invalid") === "true") {
            field.focus();
            return field;
          }
        }

        return null;
      }

      function validateForm() {
        const names = [...requiredFieldNames, "themeAccent"];
        let hasError = false;

        for (const name of names) {
          const message = validateField(name);
          if (message) {
            hasError = true;
          }
        }

        if (hasError) {
          focusFirstInvalidField(requiredFieldNames);
        }

        return !hasError;
      }

      function setConnectionTestSucceeded(succeeded) {
        connectionTestSucceeded = succeeded;
        if (saveButton && "disabled" in saveButton) {
          saveButton.disabled = !succeeded;
          saveButton.setAttribute("aria-disabled", String(!succeeded));
        }
      }

      function invalidateConnectionTest() {
        setConnectionTestSucceeded(false);
      }

      function readProfilePayload() {
        const data = new FormData(form);
        return {
          name: String(data.get("name") ?? ""),
          adapterId: String(data.get("adapterId") ?? ""),
          host: String(data.get("host") ?? ""),
          port: String(data.get("port") ?? ""),
          database: String(data.get("database") ?? ""),
          username: String(data.get("username") ?? ""),
          password: String(data.get("password") ?? ""),
          themeAccent: String(data.get("themeAccent") ?? ""),
        };
      }

      function selectedVisualOption(selectName) {
        const select = form.elements.namedItem(selectName);
        if (!(select instanceof HTMLSelectElement) || typeof document.querySelector !== "function") {
          return null;
        }
        return document.querySelector('[data-select-name="' + selectName + '"] [data-option-value="' + select.value + '"]');
      }

      function updateProfilePreview() {
        if (!profileCard) {
          return;
        }

        const adapterOption = selectedVisualOption("adapterId");
        const accentOption = selectedVisualOption("themeAccent");
        const adapterDefaultAccent = adapterOption?.getAttribute("data-default-accent") || "violet";
        const selectedAccent = accentOption?.getAttribute("data-accent-value") || "";
        const accent = selectedAccent || adapterDefaultAccent;

        profileCard.className = profileCard.className.replace(/\btheme-\w+\b/g, "").trim() + " theme-" + accent;
        profileCard.setAttribute("data-theme-accent", accent);

        const iconSvg = adapterOption?.querySelector('[data-role="visual-select-option-content"] [data-dbms-icon-svg="true"]')?.innerHTML;
        if (profileIcon && iconSvg) {
          profileIcon.innerHTML = iconSvg;
        }
        if (profileBadge && adapterOption) {
          profileBadge.textContent = adapterOption.getAttribute("data-option-label") || "";
        }
      }

      function updateAdapterDefaultPort() {
        const adapterOption = selectedVisualOption("adapterId");
        const portField = form.elements.namedItem("port");
        if (!(portField instanceof HTMLInputElement) || !adapterOption) {
          return;
        }

        const nextDefaultPort = adapterOption.getAttribute("data-default-port") || "";
        const currentPort = portField.value.trim();
        if (!currentPort || currentPort === currentAdapterDefaultPort) {
          portField.value = nextDefaultPort;
          validateField("port");
        }
        currentAdapterDefaultPort = nextDefaultPort;
      }

      function initializeVisualSelects() {
        if (typeof document.querySelectorAll !== "function") {
          return;
        }

        for (const root of document.querySelectorAll('[data-role="visual-select"]')) {
          const selectName = root.getAttribute("data-select-name");
          const select = selectName ? form.elements.namedItem(selectName) : null;
          const button = root.querySelector('[data-role="visual-select-button"]');
          const menu = root.querySelector('[data-role="visual-select-menu"]');
          const valueLabel = root.querySelector('[data-role="visual-select-value"]');
          if (!(select instanceof HTMLSelectElement) || !button || !menu || !valueLabel) {
            continue;
          }

          const syncSelectedOption = () => {
            for (const optionButton of root.querySelectorAll("[data-option-value]")) {
              const selected = optionButton.getAttribute("data-option-value") === select.value;
              optionButton.setAttribute("data-selected", String(selected));
              if (selected) {
                valueLabel.innerHTML = optionButton.querySelector('[data-role="visual-select-option-content"]').innerHTML;
              }
            }
          };

          button.addEventListener("click", () => {
            menu.hidden = !menu.hidden;
          });

          for (const optionButton of root.querySelectorAll("[data-option-value]")) {
            optionButton.addEventListener("click", () => {
              if (optionButton.hasAttribute("disabled")) {
                return;
              }
              select.value = optionButton.getAttribute("data-option-value") || "";
              validateField(select.name);
              syncSelectedOption();
              if (select.name === "adapterId") {
                updateAdapterDefaultPort();
              }
              updateProfilePreview();
              invalidateConnectionTest();
              menu.hidden = true;
            });
          }

          select.addEventListener("change", () => {
            syncSelectedOption();
            if (select.name === "adapterId") {
              updateAdapterDefaultPort();
            }
            updateProfilePreview();
            invalidateConnectionTest();
          });
          syncSelectedOption();
        }
      }

      for (const name of connectionFieldNames) {
        const field = form.elements.namedItem(name);
        if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) {
          field.addEventListener("input", () => {
            validateField(name);
            invalidateConnectionTest();
          });
          field.addEventListener("blur", () => {
            validateField(name);
          });
          if (field instanceof HTMLSelectElement) {
            field.addEventListener("change", () => {
              validateField(name);
              invalidateConnectionTest();
            });
          }
        }
      }

      initializeVisualSelects();
      updateProfilePreview();
      setConnectionTestSucceeded(false);

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!validateForm()) {
          return;
        }
        if (!connectionTestSucceeded) {
          return;
        }

        vscode.postMessage({
          type: "submit",
          profile: readProfilePayload(),
        });
      });

      testConnectionButton.addEventListener("click", () => {
        if (!validateForm()) {
          return;
        }
        setConnectionTestSucceeded(false);

        vscode.postMessage({
          type: "testConnection",
          profile: readProfilePayload(),
        });
      });

      window.addEventListener("message", (event) => {
        const message = event.data;
        if (!message || message.type !== "testConnectionResult") {
          return;
        }
        setConnectionTestSucceeded(Boolean(message.ok));
      });

      cancelButton.addEventListener("click", () => {
        vscode.postMessage({ type: "cancel" });
      });
    </script>
  </body>
</html>`;
}

function createNonce(): string {
  return randomBytes(18).toString("base64url");
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtml(value: string): string {
  return escapeAttribute(value);
}

function renderInputField(options: {
  name: string;
  label: string;
  value: string;
  placeholder?: string;
  type: string;
  requiredMessage?: string;
  autofocus?: boolean;
  fullWidth?: boolean;
  min?: string;
  max?: string;
  inputMode?: string;
  extraAttributes?: string;
}): string {
  const classes = ["field"];
  if (options.fullWidth) {
    classes.push("full-width");
  }

  const attributes = [
    `name="${escapeAttribute(options.name)}"`,
    `type="${escapeAttribute(options.type)}"`,
    `value="${escapeAttribute(options.value)}"`,
  ];

  if (options.placeholder) {
    attributes.push(`placeholder="${escapeAttribute(options.placeholder)}"`);
  }
  if (options.requiredMessage) {
    attributes.push(`data-required-message="${escapeAttribute(options.requiredMessage)}"`);
  }
  if (options.autofocus) {
    attributes.push("autofocus");
  }
  if (options.min) {
    attributes.push(`min="${escapeAttribute(options.min)}"`);
  }
  if (options.max) {
    attributes.push(`max="${escapeAttribute(options.max)}"`);
  }
  if (options.inputMode) {
    attributes.push(`inputmode="${escapeAttribute(options.inputMode)}"`);
  }
  if (options.extraAttributes) {
    attributes.push(options.extraAttributes.trim());
  }

  return `<label class="${classes.join(" ")}" data-field="${escapeAttribute(options.name)}">
        <span class="field-label">${escapeHtml(options.label)}</span>
        <input ${attributes.join(" ")} />
        <span class="field-error" data-role="field-error" aria-live="polite"></span>
      </label>`;
}

function renderSelectField(options: {
  name: string;
  label: string;
  value: string;
  options: Array<{ value: string; label: string; disabled?: boolean; icon?: string; iconSvg?: string; color?: string; defaultAccent?: string; defaultPort?: string }>;
  requiredMessage?: string;
}): string {
  const selectAttributes = [`name="${escapeAttribute(options.name)}"`, 'class="native-select"'];
  if (options.requiredMessage) {
    selectAttributes.push(`data-required-message="${escapeAttribute(options.requiredMessage)}"`);
  }
  const selectedOption =
    options.options.find((option) => option.value === options.value) ??
    options.options.find((option) => !option.disabled) ??
    options.options[0];

  return `<label class="field" data-field="${escapeAttribute(options.name)}">
        <span class="field-label">${escapeHtml(options.label)}</span>
        <select ${selectAttributes.join(" ")}>
          ${options.options
            .map((option) => {
              const attributes = [`value="${escapeAttribute(option.value)}"`];
              if (option.value === options.value) {
                attributes.push("selected");
              }
              if (option.disabled) {
                attributes.push("disabled");
              }
              if (option.icon) {
                attributes.push(`data-dbms-icon="${escapeAttribute(option.icon)}"`);
              }
              if (option.color) {
                attributes.push(`data-accent-color="${escapeAttribute(option.color)}"`);
              }
              return `<option ${attributes.join(" ")}>${escapeHtml(option.label)}</option>`;
            })
            .join("")}
        </select>
        <div class="visual-select" data-role="visual-select" data-select-name="${escapeAttribute(options.name)}">
          <button type="button" class="visual-select-button" data-role="visual-select-button" aria-haspopup="listbox" aria-expanded="false">
            <span class="visual-select-value" data-role="visual-select-value">${renderVisualSelectOptionContent(selectedOption)}</span>
            <span class="visual-select-caret" aria-hidden="true">v</span>
          </button>
          <div class="visual-select-menu" data-role="visual-select-menu" role="listbox" hidden>
            ${options.options.map((option) => renderVisualSelectOption(options.name, option, option.value === options.value)).join("")}
          </div>
        </div>
        <span class="field-error" data-role="field-error" aria-live="polite"></span>
      </label>`;
}

function renderVisualSelectOption(
  selectName: string,
  option: { value: string; label: string; disabled?: boolean; icon?: string; iconSvg?: string; color?: string; defaultAccent?: string; defaultPort?: string },
  selected: boolean,
): string {
  const attributes = [
    'type="button"',
    'class="visual-select-option"',
    'role="option"',
    `data-option-value="${escapeAttribute(option.value)}"`,
    `data-option-label="${escapeAttribute(option.label)}"`,
    `data-selected="${selected ? "true" : "false"}"`,
    `aria-selected="${selected ? "true" : "false"}"`,
  ];
  if (option.disabled) {
    attributes.push("disabled");
  }
  if (option.color) {
    attributes.push(`style="--option-color: ${escapeAttribute(option.color)}"`);
    attributes.push(`data-accent-value="${escapeAttribute(option.value)}"`);
  }
  if (option.defaultAccent) {
    attributes.push(`data-default-accent="${escapeAttribute(option.defaultAccent)}"`);
  }
  if (option.defaultPort !== undefined) {
    attributes.push(`data-default-port="${escapeAttribute(option.defaultPort)}"`);
  }
  if (option.icon) {
    attributes.push(`data-dbms-icon="${escapeAttribute(option.icon)}"`);
  }
  if (selectName === "adapterId" && option.iconSvg) {
    attributes.push('data-dbms-icon-svg="true"');
  }
  return `<button ${attributes.join(" ")}>
              ${renderVisualSelectOptionContent(option)}
              ${selected ? '<span class="visual-select-check" aria-hidden="true">✓</span>' : ""}
            </button>`;
}

function renderVisualSelectOptionContent(option?: { label: string; icon?: string; iconSvg?: string; color?: string }): string {
  if (!option) {
    return "";
  }
  if (option.iconSvg) {
    return `<span class="visual-select-option-content" data-role="visual-select-option-content">
                <span class="visual-select-dbms-icon" aria-hidden="true" data-dbms-icon-svg="true">${sanitizeInlineSvg(option.iconSvg)}</span>
                <span>${escapeHtml(option.label)}</span>
              </span>`;
  }
  if (option.color) {
    return `<span class="visual-select-option-content" data-role="visual-select-option-content">
                <span class="visual-select-swatch" aria-hidden="true" style="--option-color: ${escapeAttribute(option.color)}"></span>
                <span>${escapeHtml(option.label)}</span>
              </span>`;
  }
  return `<span class="visual-select-option-content" data-role="visual-select-option-content">
              <span>${escapeHtml(option.label)}</span>
            </span>`;
}

function sanitizeInlineSvg(value: string): string {
  return value.replace(/<script[\s\S]*?<\/script>/gi, "");
}
