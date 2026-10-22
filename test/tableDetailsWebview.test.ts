import { describe, expect, it } from "vitest";
import { highlightSqlForWebview, renderTableDetailsWebviewHtml } from "../src/views/tableDetailsWebview";
import { TableDetailsPresentationModel } from "../src/core/tableDetailsPresentationModel";

describe("renderTableDetailsWebviewHtml", () => {
  it("renders table properties sections with editable overlay fields and an on-demand statistics button", () => {
    const model: TableDetailsPresentationModel = {
      title: "orders",
      identity: [
        { label: "Schema", value: "public" },
        { label: "Database comment", value: "Order <header>" },
      ],
      tableMetadata: {
        usageStatus: "active",
        comment: "Order header",
        note: "Used by checkout",
        tagsText: "기능:sales, 상태:core",
        tagOptions: [
          { category: "기능", tag: "sales", label: "기능:sales" },
          { category: "상태", tag: "core", label: "상태:core" },
          { category: "catalog", tag: "display", label: "catalog:display" },
        ],
        tagChips: [
          {
            category: "기능",
            tag: "sales",
            label: "기능:sales",
            hue: 210,
            lightness: 58,
            textColor: "#cffafe",
            backgroundColor: "rgba(8, 145, 178, 0.28)",
            borderColor: "rgba(34, 211, 238, 0.76)",
            style: "--tag-hue: 210; --tag-lightness: 58%; --tag-fg: #cffafe; --tag-bg: rgba(8, 145, 178, 0.28); --tag-border: rgba(34, 211, 238, 0.76);",
          },
          {
            category: "상태",
            tag: "core",
            label: "상태:core",
            hue: 328,
            lightness: 64,
            textColor: "#fce7f3",
            backgroundColor: "rgba(219, 39, 119, 0.27)",
            borderColor: "rgba(244, 114, 182, 0.76)",
            style: "--tag-hue: 328; --tag-lightness: 64%; --tag-fg: #fce7f3; --tag-bg: rgba(219, 39, 119, 0.27); --tag-border: rgba(244, 114, 182, 0.76);",
          },
        ],
        favorite: true,
      },
      columns: [
        {
          id: "column:orders.id",
          name: "id",
          ordinal: 1,
          dataType: "integer",
          defaultValue: "nextval('orders_id_seq'::regclass)",
          nullableText: "not null",
          keyRole: "PK",
          comment: "Order id",
          userComment: "",
          userNote: "",
          personalInfo: false,
          encrypted: false,
        },
        {
          id: "column:orders.customer_id",
          name: "customer_id",
          ordinal: 2,
          dataType: "integer",
          defaultValue: "",
          nullableText: "not null",
          keyRole: "FK",
          comment: "Customer reference",
          userComment: "Buyer",
          userNote: "References customers",
          personalInfo: false,
          encrypted: false,
        },
        {
          id: "column:orders.total_amount",
          name: "total_amount",
          ordinal: 3,
          dataType: "numeric",
          defaultValue: "0",
          nullableText: "not null",
          keyRole: "",
          comment: "",
          userComment: "",
          userNote: "",
          personalInfo: false,
          encrypted: false,
        },
        {
          id: "column:orders.created_at",
          name: "created_at",
          ordinal: 4,
          dataType: "DATE",
          defaultValue: "sysdate",
          nullableText: "",
          keyRole: "",
          comment: "",
          userComment: "",
          userNote: "",
          personalInfo: false,
          encrypted: false,
        },
        {
          id: "column:orders.status",
          name: "status",
          ordinal: 5,
          dataType: "CHAR(1)",
          defaultValue: "'N'",
          nullableText: "",
          keyRole: "",
          comment: "",
          userComment: "",
          userNote: "",
          personalInfo: false,
          encrypted: false,
        },
        {
          id: "column:orders.description",
          name: "description",
          ordinal: 6,
          dataType: "VARCHAR2(200)",
          defaultValue: "'<draft>'",
          nullableText: "",
          keyRole: "",
          comment: "",
          userComment: "",
          userNote: "",
          personalInfo: false,
          encrypted: false,
        },
      ],
      primaryKeys: [{ name: "orders_pkey", columnsText: "id" }],
      relationships: [
        { name: "orders_customer_id_fkey", direction: "outgoing", summary: "orders.customer_id -> customers.id" },
        { name: "Virtual FK: amount maps to product", direction: "outgoing", summary: "orders.total_amount -> products.id" },
      ],
      indexes: [{ name: "orders_customer_id_idx", unique: false, columnsText: "customer_id" }],
      statistics: {
        available: false,
        message: "Statistics are loaded on demand in a future adapter-backed checkpoint.",
      },
    erd: {
      graph: {
        centerTableId: "table:orders",
        nodes: [
          {
            id: "table:orders",
            schemaId: "schema:public",
            name: "orders",
            kind: "table",
            searchText: "orders",
          },
          {
            id: "table:customers",
            schemaId: "schema:public",
            name: "customers",
            kind: "table",
            searchText: "customers",
          },
        ],
        edges: [
          {
            id: "fk:orders.customer_id",
            name: "orders_customer_id_fkey",
            sourceTableId: "table:orders",
            sourceColumnIds: ["column:orders.customer_id"],
            targetTableId: "table:customers",
            targetColumnIds: ["column:customers.id"],
          },
        ],
      },
      depth: 1,
    },
  };

  const html = renderTableDetailsWebviewHtml(model, "vscode-resource:", {
    tableDataScriptUri: "vscode-resource:/dist-webview/table-data/table-data.js",
    tableDataStyleUri: "vscode-resource:/dist-webview/table-data/table-data.css",
    erdScriptUri: "vscode-resource:/dist-webview/erd/erd.js",
    erdStyleUri: "vscode-resource:/dist-webview/erd/erd.css",
  });

    expect(html).toContain("<title>GPTDBA Table: orders</title>");
    expect(html).toContain('class="table-details-header"');
    expect(html).toContain('class="title-row"');
    expect(html).toContain('class="table-title-icon"');
    expect(html).toContain("align-content: start");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="table-title-comment"');
    expect(html).toContain(".table-details-header");
    expect(html).toContain("position: sticky");
    expect(html).toContain("justify-content: space-between");
    expect(html).toContain("Order &lt;header&gt;");
    expect(html).toContain('name="table-memo"');
    expect(html).toContain('list="table-tag-options"');
    expect(html).toContain('<datalist id="table-tag-options">');
    expect(html).toContain('<option value="기능:sales"></option>');
    expect(html).toContain('<option value="catalog:display"></option>');
    expect(html).toContain('class="tag-chip"');
    expect(html).toContain('class="tag-chips header-tag-chips"');
    expect(html).toContain('style="--tag-hue: 210; --tag-lightness: 58%; --tag-fg: #cffafe; --tag-bg: rgba(8, 145, 178, 0.28); --tag-border: rgba(34, 211, 238, 0.76);"');
    expect(html).toContain("기능:sales");
    expect(html).toContain("상태:core");
    expect(html).toContain("confirmNewCategoryTags");
    expect(html).toContain("새 태그를 추가할까요?");
    expect(html).toContain("Order header");
    expect(html).toContain("Used by checkout");
    expect(html).toContain('option value="active" selected');
    expect(html).toContain('class="user-metadata-grid"');
    expect(html).toContain("grid-template-columns: minmax(96px, max-content) minmax(220px, 1fr)");
    expect(html).toContain("align-items: start");
    expect(html).not.toContain("align-items: end");
    expect(html).toContain('class="usage-control"');
    expect(html).toContain(".usage-control select");
    expect(html).not.toContain('name="table-category"');
    expect(html).not.toContain("<span class=\"label\">Category</span>");
    expect(html).not.toContain('class="usage-current"');
    expect(html).not.toContain("현재:");
    expect(html).toContain('data-column-id="column:orders.customer_id"');
    expect(html).toContain('class="column-db-comment"');
    expect(html).toContain("Customer reference");
    expect(html).not.toContain("<th>DB Comment</th>");
    expect(html).toContain("<th>NN</th>");
    expect(html).toContain("<th>Default</th>");
    expect(html).toContain("nextval(&#39;orders_id_seq&#39;::regclass)");
    expect(html).toContain("&lt;draft&gt;");
    expect(html).not.toContain("<th>Null</th>");
    expect(html).toContain('class="not-null-row"');
    expect(html).toContain('class="column-key-icons"');
    expect(html).toContain('class="column-key-icon column-key-icon-pk"');
    expect(html).toContain('class="column-key-icon column-key-icon-fk"');
    expect(html.indexOf('aria-label="Primary key"')).toBeLessThan(html.indexOf(">id<"));
    expect(html.indexOf('aria-label="Foreign key"')).toBeLessThan(html.indexOf(">customer_id<"));
    expect(html).toContain('class="column-flags"');
    expect(html).toContain(".metadata-table tbody tr:nth-child(even)");
    expect(html).toContain(".metadata-table tbody tr:hover");
    expect(html).toContain('class="flag-icon personal-info-icon"');
    expect(html).toContain('class="flag-icon encrypted-icon"');
    expect(html).toContain('aria-label="Personal info"');
    expect(html).toContain('aria-label="Encrypted"');
    expect(html).not.toContain("> Personal info</label>");
    expect(html).not.toContain("> Encrypted</label>");
    expect(html.indexOf('class="column-flags"')).toBeLessThan(html.indexOf('name="column-memo"'));
    expect(html).toContain("orders_customer_id_idx");
    expect(html).toContain("orders.customer_id -&gt; customers.id");
    expect(html).toContain("Virtual FK: amount maps to product");
    expect(html).toContain("orders.total_amount -&gt; products.id");
    expect(html).toContain("Load statistics");
    expect(html).toContain('role="tablist"');
    expect(html).toContain('class="sticky-detail-nav"');
    expect(html).toContain("position: sticky");
    expect(html).toContain("top: 0");
    expect(html).toContain("border: 1px solid var(--border)");
    expect(html).toContain("border-bottom-color: var(--surface)");
    expect(html).toContain('id="details-tab"');
    expect(html).toContain('id="details-tab" aria-controls="details-panel" aria-selected="true">속성</button>');
    expect(html).toContain('id="data-tab"');
    expect(html).toContain('id="data-tab" aria-controls="data-panel" aria-selected="false">데이터</button>');
    expect(html).toContain('id="erd-tab" aria-controls="erd-panel" aria-selected="false">ERD</button>');
    expect(html).toContain('id="history-tab" aria-controls="history-panel" aria-selected="false">History</button>');
    expect(html).toContain('id="data-panel"');
    expect(html).toContain('id="erd-panel"');
    expect(html).toContain('<div id="erd-root"');
    expect(html).toContain("height: calc(100vh - 154px)");
    expect(html).toContain("min-height: 720px");
    expect(html).toContain("window.__GPTDBA_ERD_MODEL__");
    expect(html).toContain('"centerTableId":"table:orders"');
    expect(html).toContain('type="module" src="vscode-resource:/dist-webview/erd/erd.js"');
    expect(html).toContain('href="vscode-resource:/dist-webview/erd/erd.css"');
    expect(html).toContain('id="history-panel"');
    expect(html).toContain('class="property-tabs"');
    expect(html).toContain('aria-label="속성 탭"');
    expect(html).toContain('id="property-ddl-tab"');
    expect(html).toContain('id="property-ddl-tab" aria-controls="property-ddl-panel" aria-selected="false"');
    expect(html).toContain('id="property-columns-tab" aria-controls="property-columns-panel" aria-selected="true"');
    expect(html).toContain('id="property-ddl-panel" role="tabpanel" aria-labelledby="property-ddl-tab" hidden');
    expect(html).toContain('id="property-columns-panel" role="tabpanel" aria-labelledby="property-columns-tab">');
    expect(html).toContain('id="table-ddl-status"');
    expect(html).toContain('class="ddl-source hljs language-sql" id="table-ddl-source"');
    expect(html).toContain("white-space: pre-wrap");
    expect(html).toContain("overflow-wrap: anywhere");
    expect(html).toContain(".hljs-keyword");
    expect(html).toContain(".hljs-string");
    expect(html).toContain("highlightedSource");
    expect(html).toContain('type: "loadTableDdl"');
    expect(html).toContain('message.type === "tableDdlResult"');
    expect(html).toContain('id="property-foreign-keys-tab"');
    expect(html).toContain('id="property-indexes-tab"');
    expect(html).toContain('id="property-triggers-tab"');
    expect(html).toContain('id="property-checks-tab"');
    expect(html).toContain('id="property-columns-panel"');
    expect(html).toContain('id="property-foreign-keys-panel"');
    expect(html).toContain('id="property-indexes-panel"');
    expect(html).toContain("selectPropertyTab");
    expect(html).toContain('class="data-panel-header"');
    expect(html).toContain(".data-panel-header");
    expect(html).toContain("align-items: flex-start");
    expect(html.indexOf('id="statistics-panel"')).toBeGreaterThan(html.indexOf('id="details-panel"'));
    expect(html.indexOf('id="statistics-panel"')).toBeLessThan(html.indexOf('id="data-panel"'));
    expect(html).toContain('id="load-table-data"');
    expect(html).toContain("loadTableData");
    expect(html).toContain("tableDataResult");
    expect(html).toContain('window.dispatchEvent(new Event("resize"))');
    expect(html).toContain('id="table-data-body"');
    expect(html).toContain('id="table-data-grid-root"');
    expect(html).toContain("window.__GPTDBA_TABLE_DATA_METADATA__");
    expect(html).toContain('type="module" src="vscode-resource:/dist-webview/table-data/table-data.js"');
    expect(html).toContain('href="vscode-resource:/dist-webview/table-data/table-data.css"');
    expect(html).toContain("dataColumnComments");
    expect(html).toContain('class="data-column-name"');
    expect(html).toContain('class="data-column-comment"');
    expect(html).toContain('["id","Order id"]');
    expect(html).toContain("dataColumnTypes");
    expect(html).toContain('["description","VARCHAR2(200)"]');
    expect(html).toContain("isNumericDataColumn");
    expect(html).toContain("isDateDataColumn");
    expect(html).toContain("formatDateDataCellValue");
    expect(html).toContain("formatDataCellValue");
    expect(html).toContain("data-cell-number");
    expect(html).toContain("data-cell-date");
    expect(html).toContain("Intl.NumberFormat");
    expect(html).toContain("statisticsUnavailable");
    expect(html).toContain("Save changes");
    expect(html).toContain('id="toggle-favorite"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('title="Remove favorite"');
    expect(html).toContain("toggleTableFavorite");
    expect(html).toContain('id="save-changes"');
    expect(html).toContain("disabled");
    expect(html).toContain("syncSaveButtonState");
    expect(html).toContain("saveTableDetailsMetadata");
    expect(html).toContain("tableDetailsDirtyState");
    expect(html).toContain("beforeunload");
    expect(html).toContain("Unsaved changes");
    expect(html).toContain("markDirty");
    expect(html).toContain("syncMemoHeight");
    expect(html).toContain('class="compact-memo expanded-memo"');
    expect(html).toContain('class="compact-memo"');
    expect(html).toContain('aria-label="total_amount memo"');
    expect(html).toContain('<td class="column-type-cell column-type-number">numeric</td>');
    expect(html).toContain('<td class="column-type-cell column-type-date">DATE</td>');
    expect(html).toContain('<td class="column-type-cell column-type-char">CHAR(1)</td>');
    expect(html).toContain("<td>VARCHAR2(200)</td>");
    expect(html).toContain(".compact-memo");
    expect(html).toContain(".compact-memo:focus");
    expect(html).toContain(".dirty");
    expect(html).not.toContain("saveTableMetadata");
    expect(html).not.toContain("saveColumnMetadata");
  });

  it("renders parseable inline script for tab interactions", () => {
    const model: TableDetailsPresentationModel = {
      title: "orders",
      identity: [],
      tableMetadata: {
        usageStatus: "",
        comment: "",
        note: "",
        tagsText: "",
        tagOptions: [],
        tagChips: [],
        favorite: false,
      },
      columns: [],
      primaryKeys: [],
      relationships: [],
      indexes: [],
      statistics: {
        available: false,
        message: "No statistics.",
      },
    };
    const html = renderTableDetailsWebviewHtml(model, "vscode-resource:");
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];

    expect(inlineScript).toBeDefined();
    expect(() => new Function(inlineScript ?? "")).not.toThrow();
  });

  it("highlights SQL DDL tokens", () => {
    const html = highlightSqlForWebview('CREATE TABLE "APP"."COA101T" ("ID" NUMBER(3,0) NOT NULL, "NAME" VARCHAR2(10));');

    expect(html).toContain('<span class="hljs-keyword">CREATE TABLE</span>');
    expect(html).toContain('<span class="hljs-number">3</span>');
    expect(html).toContain('<span class="hljs-number">0</span>');
  });

  it("highlights DDL result messages in the rendered webview script", () => {
    const model: TableDetailsPresentationModel = {
      title: "orders",
      identity: [],
      tableMetadata: {
        usageStatus: "",
        comment: "",
        note: "",
        tagsText: "",
        tagOptions: [],
        tagChips: [],
        favorite: false,
      },
      columns: [],
      primaryKeys: [],
      relationships: [],
      indexes: [],
      statistics: {
        available: false,
        message: "No statistics.",
      },
    };
    const html = renderTableDetailsWebviewHtml(model, "vscode-resource:");
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    const elements = new Map<string, any>();
    const element = (id: string) => {
      if (!elements.has(id)) {
        elements.set(id, {
          id,
          dataset: {},
          classList: { contains: () => false, toggle: () => undefined },
          addEventListener: () => undefined,
          setAttribute: () => undefined,
          getAttribute: () => undefined,
          querySelector: () => ({ value: "", checked: false }),
          querySelectorAll: () => [],
          textContent: "",
          innerHTML: "",
          hidden: false,
        });
      }
      return elements.get(id);
    };
    let onMessage: ((event: { data: unknown }) => void) | undefined;
    const documentStub = {
      getElementById: element,
      querySelectorAll: () => [],
      activeElement: undefined,
    };
    const windowStub = {
      addEventListener(type: string, listener: (event: { data: unknown }) => void) {
        if (type === "message") {
          onMessage = listener;
        }
      },
      dispatchEvent: () => undefined,
    };

    new Function("document", "window", "acquireVsCodeApi", "FormData", "requestAnimationFrame", "Event", inlineScript)(
      documentStub,
      windowStub,
      () => ({ postMessage: () => undefined }),
      class {},
      (callback: () => void) => callback(),
      class {},
    );
    onMessage?.({
      data: {
        type: "tableDdlResult",
        source: 'CREATE TABLE "APP"."COA101T" ("ID" NUMBER(3,0));',
        highlightedSource: '<span class="hljs-keyword">CREATE TABLE</span> &quot;APP&quot;.&quot;COA101T&quot;',
      },
    });

    expect(element("table-ddl-source").innerHTML).toContain('<span class="hljs-keyword">CREATE TABLE</span>');
  });
});
