import { TableDetailsPresentationModel } from "../core/tableDetailsPresentationModel";
import { createErdPresentationModel } from "../core/erdPresentationModel";
import hljs from "highlight.js/lib/core";
import sql from "highlight.js/lib/languages/sql";

hljs.registerLanguage("sql", sql);

export function highlightSqlForWebview(source: string): string {
  return hljs.highlight(source || "", { language: "sql", ignoreIllegals: true }).value;
}

export function renderTableDetailsWebviewHtml(
  model: TableDetailsPresentationModel,
  cspSource: string,
  assets?: TableDetailsWebviewAssets,
): string {
  const tableDataScriptUri = assets?.tableDataScriptUri ?? "table-data.js";
  const tableDataStyleUri = assets?.tableDataStyleUri ?? "table-data.css";
  const erdScriptUri = assets?.erdScriptUri ?? "erd.js";
  const erdStyleUri = assets?.erdStyleUri ?? "erd.css";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource} 'unsafe-inline';">
<title>GPTDBA Table: ${escapeHtml(model.title)}</title>
<link rel="stylesheet" href="${escapeHtml(tableDataStyleUri)}">
${model.erd ? `<link rel="stylesheet" href="${escapeHtml(erdStyleUri)}">` : ""}
<style>
    :root {
      color-scheme: light dark;
      --surface: var(--vscode-editor-background);
      --text: var(--vscode-editor-foreground);
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-panel-border);
      --accent: var(--vscode-focusBorder);
      --field: var(--vscode-input-background);
      --field-border: var(--vscode-input-border);
      --button: var(--vscode-button-background);
      --button-text: var(--vscode-button-foreground);
    }

    body {
      margin: 0;
      background: var(--surface);
      color: var(--text);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }

    .page {
      box-sizing: border-box;
      min-height: 100vh;
      padding: 18px;
      display: grid;
      align-content: start;
      gap: 18px;
    }

    .sticky-detail-nav {
      position: sticky;
      top: 0;
      z-index: 10;
      display: grid;
      gap: 0;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }

    .table-details-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      padding: 12px 0 10px;
      background: var(--surface);
    }

    .title-stack {
      display: grid;
      min-width: 0;
      gap: 7px;
    }

    .title-row {
      display: flex;
      align-items: center;
      min-width: 0;
      gap: 10px;
    }

    .header-tag-chips {
      margin-left: 26px;
      max-width: min(920px, calc(100vw - 220px));
    }

    .table-title-icon {
      position: relative;
      flex: 0 0 auto;
      width: 16px;
      height: 16px;
      border: 1px solid var(--muted);
      border-radius: 2px;
      opacity: 0.9;
      box-sizing: border-box;
      background:
        linear-gradient(var(--muted), var(--muted)) 0 5px / 100% 1px no-repeat,
        linear-gradient(var(--muted), var(--muted)) 0 10px / 100% 1px no-repeat,
        linear-gradient(var(--muted), var(--muted)) 5px 0 / 1px 100% no-repeat,
        linear-gradient(var(--muted), var(--muted)) 10px 0 / 1px 100% no-repeat;
    }

    .table-title-comment {
      min-width: 0;
      color: var(--muted);
      font-size: 13px;
      line-height: 1.35;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    h1, h2 {
      margin: 0;
      font-weight: 600;
    }

    h1 {
      font-size: 20px;
    }

    h2 {
      font-size: 14px;
      margin-bottom: 10px;
    }

    section {
      display: grid;
      gap: 10px;
    }

    .identity {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 8px 14px;
    }

    .user-metadata-grid {
      display: grid;
      grid-template-columns: minmax(96px, max-content) minmax(220px, 1fr);
      gap: 8px 14px;
      align-items: start;
    }

    .kv {
      display: grid;
      gap: 3px;
    }

    .label {
      color: var(--muted);
      font-size: 11px;
      text-transform: uppercase;
    }

    .usage-control {
      display: inline-flex;
      width: auto;
    }

    .usage-control select {
      width: 88px;
      min-height: 28px;
      padding: 3px 6px;
    }

    .tag-editor {
      display: grid;
      gap: 6px;
    }

    .tag-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }

    .tag-chip {
      border: 1px solid var(--tag-border, hsl(var(--tag-hue) 78% 64% / 0.72));
      border-radius: 999px;
      background: var(--tag-bg, hsl(var(--tag-hue) 72% 34% / 0.28));
      color: var(--tag-fg, hsl(var(--tag-hue) 92% 88%));
      padding: 2px 7px;
      font-size: 11px;
      font-weight: 650;
      line-height: 1.4;
      white-space: nowrap;
    }

    input, textarea, select {
      box-sizing: border-box;
      width: 100%;
      border: 1px solid var(--field-border, var(--border));
      background: var(--field);
      color: var(--text);
      font: inherit;
      padding: 6px 8px;
    }

    input.dirty, textarea.dirty, select.dirty {
      border-color: var(--vscode-inputValidation-errorBorder);
      background: color-mix(in srgb, var(--field), var(--vscode-inputValidation-errorBackground) 35%);
    }

    textarea {
      min-height: 72px;
      resize: vertical;
    }

    .compact-memo {
      min-height: 30px;
      height: 30px;
      overflow: hidden;
      resize: none;
    }

    .compact-memo:focus,
    .compact-memo.expanded-memo {
      min-height: 72px;
      height: auto;
      overflow: auto;
      resize: vertical;
    }

    button {
      border: 0;
      background: var(--button);
      color: var(--button-text);
      min-height: 30px;
      padding: 0 12px;
      font: inherit;
      cursor: pointer;
    }

    button:disabled {
      opacity: 0.55;
      cursor: default;
    }

    table {
      width: 100%;
      border-collapse: collapse;
    }

    th, td {
      border-bottom: 1px solid var(--border);
      padding: 7px 6px;
      text-align: left;
      vertical-align: top;
    }

    th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
    }

    .metadata-table tbody tr:nth-child(even) {
      background: color-mix(in srgb, var(--surface), var(--field) 45%);
    }

    .metadata-table tbody tr:hover {
      background: color-mix(in srgb, var(--surface), var(--accent) 14%);
    }

    .metadata-table tbody tr.not-null-row {
      background: color-mix(in srgb, var(--surface), var(--vscode-charts-yellow) 8%);
    }

    .metadata-table tbody tr.not-null-row:hover {
      background: color-mix(in srgb, var(--surface), var(--vscode-charts-yellow) 14%);
    }

    .column-type-cell {
      background: color-mix(in srgb, var(--surface), var(--column-type-color) 16%);
    }

    .column-type-number {
      --column-type-color: var(--vscode-charts-blue);
    }

    .column-type-date {
      --column-type-color: var(--vscode-charts-green);
    }

    .column-type-char {
      --column-type-color: var(--vscode-charts-purple);
    }

    .column-name-cell {
      min-width: 150px;
    }

    .column-name-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

    .column-key-icons {
      display: inline-flex;
      gap: 3px;
      flex: 0 0 auto;
    }

    .column-key-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 16px;
      border: 1px solid var(--border);
      border-radius: 3px;
      padding: 0 3px;
      font-size: 9px;
      font-weight: 700;
      line-height: 1;
    }

    .column-key-icon-pk {
      border-color: var(--vscode-charts-yellow);
      color: var(--vscode-charts-yellow);
      background: color-mix(in srgb, var(--field), var(--vscode-charts-yellow) 18%);
    }

    .column-key-icon-fk {
      border-color: var(--vscode-charts-blue);
      color: var(--vscode-charts-blue);
      background: color-mix(in srgb, var(--field), var(--vscode-charts-blue) 18%);
    }

    .column-db-comment {
      margin-top: 3px;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.35;
    }

    .actions {
      display: flex;
      gap: 8px;
      align-items: center;
      justify-content: flex-start;
    }

    .favorite-toggle {
      min-width: 32px;
      padding: 0;
      border: 1px solid var(--border);
      background: var(--field);
      color: var(--muted);
      font-size: 16px;
      line-height: 1;
    }

    .favorite-toggle[aria-pressed="true"] {
      border-color: var(--accent);
      color: var(--vscode-charts-yellow);
      background: color-mix(in srgb, var(--field), var(--vscode-charts-yellow) 18%);
    }

    .tabs {
      position: sticky;
      top: 0;
      z-index: 11;
      display: flex;
      align-items: flex-end;
      gap: 2px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      padding: 0 0 0 26px;
    }

    .tab-button {
      border: 1px solid var(--border);
      border-bottom-color: transparent;
      background: color-mix(in srgb, var(--field), var(--surface) 42%);
      color: var(--muted);
      min-height: 32px;
      padding: 0 14px;
      margin-bottom: -1px;
      border-radius: 4px 4px 0 0;
    }

    .tab-button[aria-selected="true"] {
      border-color: var(--accent);
      border-bottom-color: var(--surface);
      background: var(--surface);
      color: var(--text);
    }

    .tab-panel[hidden] {
      display: none;
    }

    .property-tabs {
      display: flex;
      align-items: flex-end;
      gap: 18px;
      border-bottom: 1px solid var(--border);
      margin-top: 4px;
      padding: 0 0 0 2px;
      overflow-x: auto;
    }

    .property-tab-button {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-height: 38px;
      padding: 0 2px 8px;
      border: 0;
      border-bottom: 3px solid transparent;
      background: transparent;
      color: var(--muted);
      white-space: nowrap;
      font-weight: 650;
    }

    .property-tab-button[aria-selected="true"] {
      border-bottom-color: var(--text);
      color: var(--text);
    }

    .property-tab-icon {
      color: var(--property-tab-color, var(--accent));
      font-size: 18px;
      line-height: 1;
    }

    .property-panel {
      padding-top: 14px;
    }

    .property-panel[hidden] {
      display: none;
    }

    .placeholder-panel {
      color: var(--muted);
      border: 1px dashed var(--border);
      padding: 14px;
    }

    .ddl-source {
      min-height: 140px;
      max-height: 420px;
      overflow: auto;
      border: 1px solid var(--border);
      background: var(--field);
      padding: 12px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
    }

    .hljs-keyword {
      color: #ff7b72;
      font-weight: 650;
    }

    .hljs-string {
      color: #a5d6ff;
    }

    .hljs-number {
      color: #79c0ff;
    }

    .hljs-comment {
      color: #8b949e;
      font-style: italic;
    }

    .hljs-title,
    .hljs-built_in,
    .hljs-type,
    .hljs-literal {
      color: #d2a8ff;
    }

    .data-toolbar {
      display: flex;
      align-items: flex-start;
      justify-content: flex-end;
      gap: 10px;
      flex-wrap: wrap;
    }

    .data-panel-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      min-height: 32px;
    }

    .data-panel-header h2 {
      margin-bottom: 0;
    }

.data-table-wrap {
  min-height: 120px;
  border: 1px solid var(--border);
}

.embedded-erd {
  min-height: 720px;
  height: calc(100vh - 154px);
  border: 1px solid var(--border);
  background: var(--surface);
}

.embedded-erd #root {
  min-height: 720px;
  height: 100%;
}

    .data-table td,
    .data-table th {
      white-space: nowrap;
      max-width: 360px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .data-column-name {
      display: block;
    }

    .data-column-comment {
      display: block;
      margin-top: 3px;
      color: var(--muted);
      font-size: 10px;
      font-weight: 500;
      line-height: 1.25;
      text-transform: none;
    }

    .data-cell-number {
      color: var(--vscode-charts-blue);
      font-variant-numeric: tabular-nums;
      text-align: right;
    }

    .data-cell-date {
      color: var(--vscode-charts-green);
      font-variant-numeric: tabular-nums;
    }

    .muted {
      color: var(--muted);
    }

    .column-flags {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }

    .column-metadata-editor {
      display: flex;
      align-items: flex-start;
      gap: 8px;
    }

    .column-metadata-editor textarea {
      flex: 1 1 220px;
      min-width: 160px;
    }

    .column-flags label {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      border: 1px solid var(--border);
      background: var(--field);
      cursor: pointer;
    }

    .column-flags input {
      position: absolute;
      opacity: 0;
      pointer-events: none;
    }

    .column-flags label:has(input:checked) {
      border-color: var(--accent);
      background: color-mix(in srgb, var(--button), var(--field) 55%);
    }

    .flag-icon {
      position: relative;
      display: inline-block;
      width: 16px;
      height: 16px;
    }

    .personal-info-icon::before,
    .personal-info-icon::after {
      content: "";
      position: absolute;
      left: 50%;
      transform: translateX(-50%);
      background: var(--text);
    }

    .personal-info-icon::before {
      top: 2px;
      width: 6px;
      height: 6px;
      border-radius: 50%;
    }

    .personal-info-icon::after {
      bottom: 2px;
      width: 12px;
      height: 7px;
      border-radius: 7px 7px 3px 3px;
    }

    .encrypted-icon::before,
    .encrypted-icon::after {
      content: "";
      position: absolute;
      left: 50%;
      transform: translateX(-50%);
    }

    .encrypted-icon::before {
      top: 1px;
      width: 9px;
      height: 8px;
      border: 2px solid var(--text);
      border-bottom: 0;
      border-radius: 7px 7px 0 0;
    }

    .encrypted-icon::after {
      bottom: 1px;
      width: 14px;
      height: 10px;
      background: var(--text);
      border-radius: 2px;
    }
  </style>
</head>
<body>
  <main class="page">
    <div class="sticky-detail-nav">
      <header class="table-details-header">
        <div class="title-stack">
          <div class="title-row">
            <span class="table-title-icon" aria-hidden="true"></span>
            <h1>${escapeHtml(model.title)}</h1>
            ${renderTableTitleComment(model)}
          </div>
          ${renderHeaderTagChips(model)}
        </div>
        <div class="actions">
          ${renderFavoriteToggle(model.tableMetadata.favorite)}
          <button type="submit" form="table-details-form" id="save-changes" disabled>Save changes</button>
        </div>
      </header>
      <div class="tabs" role="tablist" aria-label="Table details tabs">
        <button class="tab-button" type="button" role="tab" id="details-tab" aria-controls="details-panel" aria-selected="true">속성</button>
        <button class="tab-button" type="button" role="tab" id="data-tab" aria-controls="data-panel" aria-selected="false">데이터</button>
        <button class="tab-button" type="button" role="tab" id="erd-tab" aria-controls="erd-panel" aria-selected="false">ERD</button>
        <button class="tab-button" type="button" role="tab" id="history-tab" aria-controls="history-panel" aria-selected="false">History</button>
      </div>
    </div>
    <section class="tab-panel" id="details-panel" role="tabpanel" aria-labelledby="details-tab">
    <form id="table-details-form">
    <section>
      <h2>Identity</h2>
      <div class="identity">
        ${model.identity.map(renderIdentityItem).join("\n")}
      </div>
    </section>
    <section>
      <h2>User Metadata</h2>
      <div class="user-metadata-grid">
        <label class="kv"><span class="label">Usage</span>${renderUsageControl(model.tableMetadata.usageStatus)}</label>
        <label class="kv"><span class="label">Tags</span><span class="tag-editor"><input name="table-tags" list="table-tag-options" value="${escapeHtml(model.tableMetadata.tagsText)}" data-original="${escapeHtml(model.tableMetadata.tagsText)}">${renderTagOptions(model)}${renderTagChips(model)}</span></label>
      </div>
      <label class="kv"><span class="label">Memo</span><textarea name="table-memo" data-original="${escapeHtml(formatMemo(model.tableMetadata.comment, model.tableMetadata.note))}">${escapeHtml(formatMemo(model.tableMetadata.comment, model.tableMetadata.note))}</textarea></label>
    </section>
        <section>
          <h2>속성</h2>
          <div class="property-tabs" role="tablist" aria-label="속성 탭">
            ${renderPropertyTab("property-ddl", "DDL", "D", "#89d185")}
            ${renderPropertyTab("property-columns", "열", "C", "#3794ff", true)}
            ${renderPropertyTab("property-foreign-keys", "외래 키", "FK", "#d19a66")}
            ${renderPropertyTab("property-indexes", "인덱스", "IX", "#c586c0")}
            ${renderPropertyTab("property-triggers", "트리거", "TR", "#9d9d9d")}
            ${renderPropertyTab("property-checks", "체크", "CK", "#f44747")}
          </div>
          <div class="property-panel" id="property-ddl-panel" role="tabpanel" aria-labelledby="property-ddl-tab" hidden>
            <p class="muted" id="table-ddl-status">Loading DDL...</p>
            <pre class="ddl-source hljs language-sql" id="table-ddl-source"></pre>
          </div>
          <div class="property-panel" id="property-columns-panel" role="tabpanel" aria-labelledby="property-columns-tab">
            ${renderColumns(model)}
          </div>
          <div class="property-panel" id="property-foreign-keys-panel" role="tabpanel" aria-labelledby="property-foreign-keys-tab" hidden>
            ${renderPrimaryKeys(model)}
            ${renderRelationships(model)}
          </div>
          <div class="property-panel" id="property-indexes-panel" role="tabpanel" aria-labelledby="property-indexes-tab" hidden>
            ${renderIndexes(model)}
          </div>
          <div class="property-panel" id="property-triggers-panel" role="tabpanel" aria-labelledby="property-triggers-tab" hidden>
            <div class="placeholder-panel">트리거 메타데이터는 아직 제공되지 않습니다.</div>
          </div>
          <div class="property-panel" id="property-checks-panel" role="tabpanel" aria-labelledby="property-checks-tab" hidden>
            <div class="placeholder-panel">체크 제약 메타데이터는 아직 제공되지 않습니다.</div>
          </div>
        </section>
    <section id="statistics-panel">
      <h2>Statistics</h2>
      <p class="muted" id="statisticsUnavailable">${escapeHtml(model.statistics.message)}</p>
      <div class="actions"><button type="button" id="load-statistics">Load statistics</button></div>
    </section>
    </form>
    </section>
    <section class="tab-panel" id="data-panel" role="tabpanel" aria-labelledby="data-tab" hidden>
      <div class="data-panel-header">
        <h2>Data</h2>
        <div class="data-toolbar">
          <button type="button" id="load-table-data">Load data</button>
          <span class="muted" id="table-data-status">Preview loads up to 100 rows.</span>
        </div>
      </div>
      <div class="data-table-wrap" id="table-data-body"><div id="table-data-grid-root"></div></div>
    </section>
    <section class="tab-panel" id="erd-panel" role="tabpanel" aria-labelledby="erd-tab" hidden>
      ${renderEmbeddedErd(model)}
    </section>
    <section class="tab-panel" id="history-panel" role="tabpanel" aria-labelledby="history-tab" hidden>
      <div class="placeholder-panel">변경 이력은 아직 제공되지 않습니다.</div>
    </section>
  </main>
  <script>
    const vscode = acquireVsCodeApi();
    window.acquireVsCodeApi = () => vscode;
    const detailsForm = document.getElementById("table-details-form");
    const saveButton = document.getElementById("save-changes");
    const knownCategoryTags = new Set(${JSON.stringify(model.tableMetadata.tagOptions.map((option) => option.label))});
    const dataColumnComments = new Map(${JSON.stringify(dataColumnCommentEntries(model))});
    const dataColumnTypes = new Map(${JSON.stringify(dataColumnTypeEntries(model))});
    window.__GPTDBA_TABLE_DATA_METADATA__ = {
      comments: ${JSON.stringify(dataColumnCommentEntries(model))},
      types: ${JSON.stringify(dataColumnTypeEntries(model))}
    };
    let tableDataLoaded = false;
    let tableDdlLoaded = false;

    function escapeHtml(value) {
      return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function currentValue(input) {
      if (input.type === "checkbox") {
        return String(input.checked);
      }
      return input.value;
    }

    function markDirty(input) {
      input.classList.toggle("dirty", currentValue(input) !== input.dataset.original);
    }

    function syncMemoHeight(textarea) {
      textarea.classList.toggle("expanded-memo", textarea.value.trim().length > 0 || document.activeElement === textarea);
    }

    function buildSavePayload() {
      const form = new FormData(detailsForm);
      return {
        table: {
          usageStatus: form.get("table-usage") || undefined,
          memo: form.get("table-memo") || "",
          tagsText: form.get("table-tags") || ""
        },
        columns: Array.from(detailsForm.querySelectorAll("[data-column-id]")).map((row) => ({
          columnId: row.getAttribute("data-column-id"),
          memo: row.querySelector('[name="column-memo"]').value || "",
          personalInfo: row.querySelector('[name="column-personal-info"]').checked,
          encrypted: row.querySelector('[name="column-encrypted"]').checked
        }))
      };
    }

    function parseCategoryTags(value, fallbackCategory) {
      return String(value).split(",").map((token) => token.trim()).filter(Boolean).map((token) => {
        const separatorIndex = token.indexOf(":");
        if (separatorIndex < 0) {
          return (fallbackCategory ? fallbackCategory + ":" : "") + token;
        }
        return token.slice(0, separatorIndex).trim() + ":" + token.slice(separatorIndex + 1).trim();
      }).filter((token) => !token.endsWith(":"));
    }

    function confirmNewCategoryTags(payload) {
      const tags = parseCategoryTags(payload.table.tagsText || "", "");
      const newTags = tags.filter((tag) => !knownCategoryTags.has(tag));
      if (newTags.length === 0) {
        return true;
      }
      return window.confirm("새 태그를 추가할까요?\\n" + newTags.join(", "));
    }

    function hasDirtyFields() {
      return Array.from(detailsForm.querySelectorAll("input, textarea, select"))
        .some((input) => currentValue(input) !== input.dataset.original);
    }

    function syncSaveButtonState() {
      saveButton.disabled = !hasDirtyFields();
    }

    function postDirtyState() {
      syncSaveButtonState();
      vscode.postMessage({
        type: "tableDetailsDirtyState",
        dirty: hasDirtyFields(),
        payload: buildSavePayload()
      });
    }

    detailsForm.querySelectorAll("input, textarea, select").forEach((input) => {
      if (input.dataset.original === undefined) {
        input.dataset.original = currentValue(input);
      }
      markDirty(input);
      if (input.classList.contains("compact-memo")) {
        syncMemoHeight(input);
        input.addEventListener("focus", () => syncMemoHeight(input));
        input.addEventListener("blur", () => syncMemoHeight(input));
      }
      input.addEventListener("input", () => {
        markDirty(input);
        if (input.classList.contains("compact-memo")) {
          syncMemoHeight(input);
        }
        postDirtyState();
      });
      input.addEventListener("change", () => {
        markDirty(input);
        syncSaveButtonState();
        postDirtyState();
      });
    });
    syncSaveButtonState();

    detailsForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const payload = buildSavePayload();
      if (!confirmNewCategoryTags(payload)) {
        return;
      }
      vscode.postMessage({
        type: "saveTableDetailsMetadata",
        ...payload
      });
    });

    window.addEventListener("beforeunload", (event) => {
      if (!hasDirtyFields()) {
        return;
      }
      event.preventDefault();
      event.returnValue = "Unsaved changes";
    });

    document.getElementById("load-statistics").addEventListener("click", () => {
      vscode.postMessage({ type: "loadStatistics" });
    });

    document.getElementById("toggle-favorite").addEventListener("click", () => {
      vscode.postMessage({
        type: "toggleTableFavorite",
        favorite: document.getElementById("toggle-favorite").getAttribute("aria-pressed") !== "true"
      });
    });

    function selectTab(tabId) {
      document.querySelectorAll(".tab-button").forEach((button) => {
        const selected = button.id === tabId;
        button.setAttribute("aria-selected", String(selected));
        const panelId = button.getAttribute("aria-controls");
        if (panelId) {
          document.getElementById(panelId).hidden = !selected;
        }
      });
      if (tabId === "data-tab" || tabId === "erd-tab") {
        requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
      }
      if (tabId === "data-tab" && !tableDataLoaded) {
        loadTableData();
      }
    }

    function selectPropertyTab(tabId) {
      document.querySelectorAll(".property-tab-button").forEach((button) => {
        const selected = button.id === tabId;
        button.setAttribute("aria-selected", String(selected));
        const panelId = button.getAttribute("aria-controls");
        if (panelId) {
          document.getElementById(panelId).hidden = !selected;
        }
      });
      if (tabId === "property-ddl-tab" && !tableDdlLoaded) {
        loadTableDdl();
      }
    }

    function loadTableDdl() {
      tableDdlLoaded = true;
      document.getElementById("table-ddl-status").textContent = "Loading DDL...";
      vscode.postMessage({ type: "loadTableDdl" });
    }

    function loadTableData() {
      tableDataLoaded = true;
      document.getElementById("table-data-status").textContent = "Loading data...";
      vscode.postMessage({ type: "loadTableData" });
    }

    function dataColumnComment(column) {
      const key = String(column);
      return dataColumnComments.get(key) || dataColumnComments.get(key.toLowerCase()) || "";
    }

    function dataColumnType(column) {
      const key = String(column);
      return dataColumnTypes.get(key) || dataColumnTypes.get(key.toLowerCase()) || "";
    }

    function renderDataColumnHeader(column) {
      const name = String(column);
      const comment = dataColumnComment(name);
      const title = comment ? name + "\\n" + comment : name;
      return '<th title="' + escapeHtml(title) + '"><span class="data-column-name">' + escapeHtml(name) + '</span>' +
        (comment ? '<span class="data-column-comment">' + escapeHtml(comment) + '</span>' : '') +
        '</th>';
    }

    function isNumericDataColumn(column) {
      return /\\b(number|numeric|decimal|dec|integer|int|bigint|smallint|float|double|real|binary_float|binary_double)\\b/i.test(dataColumnType(column));
    }

    function isDateDataColumn(column) {
      return /\\b(date|datetime|timestamp|time)\\b/i.test(dataColumnType(column));
    }

    function isNumericDataCell(value, column) {
      if (!isNumericDataColumn(column)) {
        return false;
      }
      if (typeof value === "number") {
        return Number.isFinite(value);
      }
      const text = String(value).trim().replace(/,/g, "");
      return /^[-+]?\\d+(\\.\\d+)?$/.test(text);
    }

    function isDateDataCell(value, column) {
      return isDateDataColumn(column) && formatDateDataCellValue(value) !== null;
    }

    function formatDataCellValue(value, column) {
      if (isDateDataColumn(column)) {
        return formatDateDataCellValue(value) ?? String(value ?? "");
      }
      if (!isNumericDataCell(value, column)) {
        return String(value ?? "");
      }
      const numericValue = typeof value === "number" ? value : Number(String(value).trim().replace(/,/g, ""));
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 20 }).format(numericValue);
    }

    function formatDateDataCellValue(value) {
      if (value == null || value === "") {
        return null;
      }
      const text = String(value).trim();
      const normalized = text.replace("T", " ").replace(/\\.\\d{3,}(?=\\s|Z|[+-]\\d{2}:?\\d{2}|$)/, "");
      const match = normalized.match(/^(\\d{4})-(\\d{2})-(\\d{2})(?:\\s+(\\d{2}):(\\d{2})(?::(\\d{2}))?)?/);
      if (!match) {
        return null;
      }
      const dateText = match[1] + "-" + match[2] + "-" + match[3];
      const timeText = match[4] ? match[4] + ":" + match[5] + ":" + (match[6] || "00") : "";
      return timeText && timeText !== "00:00:00" ? dateText + " " + timeText : dateText;
    }

    function dataCellClassName(value, column) {
      if (isNumericDataCell(value, column)) {
        return "data-cell-number";
      }
      if (isDateDataCell(value, column)) {
        return "data-cell-date";
      }
      return "";
    }

    function renderDataCell(value, column) {
      const formattedValue = formatDataCellValue(value, column);
      const dataClassName = dataCellClassName(value, column);
      const className = dataClassName ? ' class="' + dataClassName + '"' : "";
      return '<td' + className + ' title="' + escapeHtml(value) + '">' + escapeHtml(formattedValue) + '</td>';
    }

    function renderTableData(preview) {
      if (!preview || !preview.columns || preview.columns.length === 0) {
        document.getElementById("table-data-status").textContent = "No rows returned.";
        return;
      }
      document.getElementById("table-data-status").textContent = preview.truncated ? 'Showing first ' + preview.limit + ' rows.' : preview.rows.length + ' rows loaded.';
    }

    window.addEventListener("message", (event) => {
      const message = event.data;
      if (!message) {
        return;
      }
      if (message.type === "tableDdlResult") {
        if (message.error) {
          tableDdlLoaded = false;
          document.getElementById("table-ddl-status").textContent = message.error;
          document.getElementById("table-ddl-source").textContent = "";
          return;
        }
        document.getElementById("table-ddl-status").textContent = "DDL loaded.";
        document.getElementById("table-ddl-source").innerHTML = message.highlightedSource || escapeHtml(message.source || "");
        return;
      }
      if (message.type !== "tableDataResult") {
        return;
      }
      if (message.error) {
        tableDataLoaded = false;
        document.getElementById("table-data-status").textContent = message.error;
        return;
      }
      renderTableData(message.preview);
      requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    });

    document.querySelectorAll(".tab-button").forEach((button) => {
      button.addEventListener("click", () => selectTab(button.id));
    });
    document.querySelectorAll(".property-tab-button").forEach((button) => {
      button.addEventListener("click", () => selectPropertyTab(button.id));
    });
    document.getElementById("load-table-data").addEventListener("click", loadTableData);
  </script>
  <script type="module" src="${escapeHtml(tableDataScriptUri)}"></script>
  ${model.erd ? `<script type="module" src="${escapeHtml(erdScriptUri)}"></script>` : ""}
</body>
</html>`;
}

export interface TableDetailsWebviewAssets {
  tableDataScriptUri: string;
  tableDataStyleUri: string;
  erdScriptUri?: string;
  erdStyleUri?: string;
}

function renderEmbeddedErd(model: TableDetailsPresentationModel): string {
  if (!model.erd) {
    return `<div class="placeholder-panel">ERD 미리보기는 아직 제공되지 않습니다.</div>`;
  }

  const erdModel = createErdPresentationModel(model.erd.graph, {
    depth: model.erd.depth,
    columnsByTableId: model.erd.columnsByTableId,
    keyColumnsByTableId: model.erd.keyColumnsByTableId,
    overlay: model.erd.overlay,
  });
  const viewState = {
    title: `ERD Around ${erdModel.centerTableName}`,
    depth: erdModel.depth,
    tableCountText: erdModel.tableCountText,
    relationshipCountText: erdModel.relationshipCountText,
    toolbarMode: "default",
  };

  return `<div id="erd-root" class="embedded-erd"><div id="root"></div></div>
  <script>
    window.__GPTDBA_ERD_MODEL__ = ${escapeScriptJson(erdModel)};
    window.__GPTDBA_ERD_VIEW__ = ${escapeScriptJson(viewState)};
  </script>`;
}

function renderPropertyTab(
  id: string,
  label: string,
  icon: string,
  color: string,
  selected = false,
): string {
  return `<button class="property-tab-button" type="button" role="tab" id="${id}-tab" aria-controls="${id}-panel" aria-selected="${selected ? "true" : "false"}" style="--property-tab-color: ${escapeHtml(color)}"><span class="property-tab-icon" aria-hidden="true">${escapeHtml(icon)}</span>${escapeHtml(label)}</button>`;
}

function renderFavoriteToggle(favorite: boolean): string {
  return `<button type="button" class="favorite-toggle" id="toggle-favorite" aria-label="${favorite ? "Remove favorite" : "Add favorite"}" aria-pressed="${favorite ? "true" : "false"}" title="${favorite ? "Remove favorite" : "Add favorite"}">${favorite ? "★" : "☆"}</button>`;
}

function renderIdentityItem(item: { label: string; value: string }): string {
  return `<div class="kv"><span class="label">${escapeHtml(item.label)}</span><span>${escapeHtml(item.value)}</span></div>`;
}

function renderUsageControl(value: string): string {
  return `<span class="usage-control">${renderUsageSelect(value)}</span>`;
}

function renderUsageSelect(value: string): string {
  const options = [
    ["", "미지정"],
    ["active", "사용"],
    ["inactive", "미사용"],
    ["temporary", "임시"],
  ];
  return `<select name="table-usage" data-original="${escapeHtml(value)}">${options.map(([optionValue, label]) =>
    `<option value="${escapeHtml(optionValue)}"${optionValue === value ? " selected" : ""}>${escapeHtml(label)}</option>`,
  ).join("")}</select>`;
}

function renderTagOptions(model: TableDetailsPresentationModel): string {
  if (model.tableMetadata.tagOptions.length === 0) {
    return "";
  }
  return `<datalist id="table-tag-options">${model.tableMetadata.tagOptions
    .map((option) => `<option value="${escapeHtml(option.label)}"></option>`)
    .join("")}</datalist>`;
}

function renderTagChips(model: TableDetailsPresentationModel): string {
  return renderTagChipList(model, "tag-chips");
}

function renderHeaderTagChips(model: TableDetailsPresentationModel): string {
  // 2026-06-20: sticky header에서도 object tags를 바로 확인할 수 있도록 제목 아래 chip 행을 추가함.
  return renderTagChipList(model, "tag-chips header-tag-chips");
}

function dataColumnCommentEntries(model: TableDetailsPresentationModel): Array<[string, string]> {
  return model.columns.flatMap((column) => {
    const comment = column.comment.trim();
    if (!comment) {
      return [];
    }

    const normalizedName = column.name.toLowerCase();
    return normalizedName === column.name
      ? [[column.name, comment]]
      : [[column.name, comment], [normalizedName, comment]];
  });
}

function dataColumnTypeEntries(model: TableDetailsPresentationModel): Array<[string, string]> {
  return model.columns.flatMap((column) => {
    const normalizedName = column.name.toLowerCase();
    return normalizedName === column.name
      ? [[column.name, column.dataType]]
      : [[column.name, column.dataType], [normalizedName, column.dataType]];
  });
}

function renderTagChipList(model: TableDetailsPresentationModel, className: string): string {
  if (model.tableMetadata.tagChips.length === 0) {
    return "";
  }
  return `<span class="${className}">${model.tableMetadata.tagChips
    .map((chip) => `<span class="tag-chip" style="${escapeHtml(chip.style)}">${escapeHtml(chip.label)}</span>`)
    .join("")}</span>`;
}

function renderTableTitleComment(model: TableDetailsPresentationModel): string {
  const databaseComment = model.identity.find((item) => item.label === "Database comment")?.value ?? "";
  const comment = databaseComment || model.tableMetadata.comment;
  return comment ? `<span class="table-title-comment">${escapeHtml(comment)}</span>` : "";
}

function renderColumns(model: TableDetailsPresentationModel): string {
  if (model.columns.length === 0) {
    return `<p class="muted">No indexed columns.</p>`;
  }

  return `<table class="metadata-table">
    <thead>
      <tr><th>#</th><th>Name</th><th>Type</th><th>Default</th><th>NN</th><th>Key</th><th>User Metadata</th></tr>
    </thead>
    <tbody>
      ${model.columns.map((column) => `<tr${isNotNullColumn(column) ? ` class="not-null-row"` : ""}>
        <td>${column.ordinal}</td>
        <td class="column-name-cell"><span class="column-name-wrap">${renderColumnKeyIcons(column)}<span>${escapeHtml(column.name)}</span></span>${renderColumnDbComment(column.comment)}</td>
        ${renderColumnTypeCell(column.dataType)}
        <td>${escapeHtml(column.defaultValue)}</td>
        <td>${escapeHtml(column.nullableText)}</td>
        <td>${escapeHtml(column.keyRole)}</td>
        <td data-column-id="${escapeHtml(column.id)}">
          <div class="column-metadata-editor">
            <div class="column-flags">
              <label title="Personal info"><input type="checkbox" name="column-personal-info" data-original="${column.personalInfo ? "true" : "false"}" aria-label="Personal info"${column.personalInfo ? " checked" : ""}><span class="flag-icon personal-info-icon" aria-hidden="true"></span></label>
              <label title="Encrypted"><input type="checkbox" name="column-encrypted" data-original="${column.encrypted ? "true" : "false"}" aria-label="Encrypted"${column.encrypted ? " checked" : ""}><span class="flag-icon encrypted-icon" aria-hidden="true"></span></label>
            </div>
            ${renderColumnMemo(column)}
          </div>
        </td>
      </tr>`).join("\n")}
    </tbody>
  </table>`;
}

function isNotNullColumn(column: TableDetailsPresentationModel["columns"][number]): boolean {
  const nullableText = column.nullableText.trim().toLowerCase();
  return nullableText === "nn" || nullableText === "not null";
}

function renderColumnTypeCell(dataType: string): string {
  const typeClass = columnDataTypeClass(dataType);
  const classAttribute = typeClass ? ` class="column-type-cell ${typeClass}"` : "";
  return `<td${classAttribute}>${escapeHtml(dataType)}</td>`;
}

function columnDataTypeClass(dataType: string): string {
  const normalized = dataType.trim().toLowerCase();
  if (isVarcharType(normalized)) {
    return "";
  }
  if (isNumberType(normalized)) {
    return "column-type-number";
  }
  if (isDateType(normalized)) {
    return "column-type-date";
  }
  if (isCharType(normalized)) {
    return "column-type-char";
  }
  return "";
}

function isVarcharType(normalizedDataType: string): boolean {
  return /\b(national\s+)?(var)?char(acter)?\s+varying\b/.test(normalizedDataType)
    || /\b(n)?varchar2?\b/.test(normalizedDataType);
}

function isNumberType(normalizedDataType: string): boolean {
  return /\b(number|numeric|decimal|dec|integer|int|bigint|smallint|float|double precision|real|binary_float|binary_double)\b/.test(normalizedDataType);
}

function isDateType(normalizedDataType: string): boolean {
  return /\b(date|datetime|timestamp|time)\b/.test(normalizedDataType);
}

function isCharType(normalizedDataType: string): boolean {
  return /\b(national\s+)?(n)?char(acter)?\b/.test(normalizedDataType);
}

function renderColumnKeyIcons(column: TableDetailsPresentationModel["columns"][number]): string {
  const roles = new Set(column.keyRole.split(/\s+/).map((role) => role.trim().toUpperCase()).filter(Boolean));
  const icons = [
    roles.has("PK") ? `<span class="column-key-icon column-key-icon-pk" aria-label="Primary key" title="Primary key">PK</span>` : "",
    roles.has("FK") ? `<span class="column-key-icon column-key-icon-fk" aria-label="Foreign key" title="Foreign key">FK</span>` : "",
  ].filter(Boolean);
  return icons.length > 0 ? `<span class="column-key-icons">${icons.join("")}</span>` : "";
}

function renderColumnMemo(column: TableDetailsPresentationModel["columns"][number]): string {
  const memo = formatMemo(column.userComment, column.userNote);
  const className = memo ? "compact-memo expanded-memo" : "compact-memo";
  return `<textarea name="column-memo" class="${className}" data-original="${escapeHtml(memo)}" aria-label="${escapeHtml(column.name)} memo">${escapeHtml(memo)}</textarea>`;
}

function renderColumnDbComment(comment: string): string {
  return comment ? `<div class="column-db-comment">${escapeHtml(comment)}</div>` : "";
}

function renderPrimaryKeys(model: TableDetailsPresentationModel): string {
  if (model.primaryKeys.length === 0) {
    return `<p class="muted">No primary key metadata.</p>`;
  }
  return `<ul>${model.primaryKeys.map((key) => `<li>${escapeHtml(key.name)}: ${escapeHtml(key.columnsText)}</li>`).join("")}</ul>`;
}

function renderRelationships(model: TableDetailsPresentationModel): string {
  if (model.relationships.length === 0) {
    return `<p class="muted">No indexed relationships.</p>`;
  }
  return `<ul>${model.relationships.map((relationship) =>
    `<li>${escapeHtml(relationship.name)} (${escapeHtml(relationship.direction)}): ${escapeHtml(relationship.summary)}</li>`,
  ).join("")}</ul>`;
}

function renderIndexes(model: TableDetailsPresentationModel): string {
  if (model.indexes.length === 0) {
    return `<p class="muted">No indexed indexes.</p>`;
  }
  return `<ul>${model.indexes.map((index) =>
    `<li>${escapeHtml(index.name)}${index.unique ? " unique" : ""}: ${escapeHtml(index.columnsText)}</li>`,
  ).join("")}</ul>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function formatMemo(comment: string, note: string): string {
  return [comment, note].filter(Boolean).join("\n");
}
