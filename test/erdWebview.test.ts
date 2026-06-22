import { describe, expect, it } from "vitest";
import { ErdGraph } from "../src/domain/types";
import { renderErdWebviewHtml } from "../src/views/erdWebview";

describe("renderErdWebviewHtml", () => {
  it("renders a table-centered ERD as SVG", () => {
    const graph: ErdGraph = {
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
    };

    const html = renderErdWebviewHtml(graph, {
      depth: 2,
      overlay: {
        profileId: "profile-1",
        tableNotes: [
          {
            tableId: "table:orders",
            note: "Order header used by finance reconciliation",
            updatedAt: "2026-05-30T00:00:00.000Z",
          },
        ],
        columnNotes: [],
        semanticRelations: [
          {
            id: "semantic:orders.customers",
            sourceTableId: "table:orders",
            targetTableId: "table:customers",
            label: "business customer",
            note: "Meaningful join only",
            createdAt: "2026-05-30T00:00:00.000Z",
          },
        ],
        tableMetadata: [
          {
            tableId: "table:orders",
            usageStatus: "inactive",
            comment: "Legacy order table",
            note: "Order header used by finance reconciliation",
            tags: ["기능:회원", "상태:결제"],
            updatedAt: "2026-06-19T00:00:00.000Z",
          },
        ],
        columnMetadata: [
          {
            columnId: "column:orders.total_amount",
            comment: "Sensitive billing amount",
            personalInfo: true,
            encrypted: true,
            updatedAt: "2026-06-19T00:00:00.000Z",
          },
        ],
        virtualForeignKeys: [],
      },
      columnsByTableId: {
        "table:orders": [
          {
            id: "column:orders.id",
            tableId: "table:orders",
            name: "id",
            ordinal: 1,
            dataType: "integer",
            nullable: false,
            comment: "Order id",
            searchText: "orders id",
          },
          {
            id: "column:orders.total_amount",
            tableId: "table:orders",
            name: "total_amount",
            ordinal: 2,
            dataType: "numeric",
            nullable: false,
            searchText: "orders total amount",
          },
        ],
      },
    });

    expect(html).toContain("<svg");
    expect(html).toContain("erd-node-table");
    expect(html).toContain("erd-node-header");
    expect(html).toContain('data-node-drag-handle');
    expect(html).toContain('data-node-x="');
    expect(html).toContain('data-node-y="');
    expect(html).toContain("erd-column-icon");
    expect(html).toContain("erd-column-comment");
    expect(html).toContain("erd-column-type");
    expect(html).toContain(".erd-column-comment {\n      fill: var(--vscode-descriptionForeground);\n      font-size: 11px;\n      font-weight: 500;\n      opacity: 0.72;\n    }");
    expect(html).toContain("text-anchor=\"end\"");
    expect(html).toContain("orders");
    expect(html).toContain("customers");
    expect(html).toContain("orders_customer_id_fkey");
    expect(html).toContain('data-edge-source-table-id="table:orders"');
    expect(html).toContain('data-edge-target-table-id="table:customers"');
    expect(html).toContain("2 tables");
    expect(html).toContain("1 relationship");
    expect(html).toContain("data-table-id=\"table:customers\"");
    expect(html).toContain("navigateToTable");
    expect(html).toContain("data-depth=\"1\"");
    expect(html).toContain("data-depth=\"2\"");
    expect(html).toContain("changeDepth");
    expect(html).toContain("2-hop");
    expect(html).toContain("data-zoom-action=\"out\"");
    expect(html).toContain("data-zoom-action=\"reset\"");
    expect(html).toContain("data-zoom-action=\"in\"");
    expect(html).toContain("data-zoom-value");
    expect(html).toContain("erd-zoom-layer");
    expect(html).toContain("applyZoom");
    expect(html).toContain("startNodeDrag");
    expect(html).toContain("updateConnectedEdges");
    expect(html).toContain("suppressNavigate");
    expect(html).toContain("id");
    expect(html).toContain('class="erd-column-comment" x="44"');
    expect(html).toContain(">Order id<");
    expect(html).not.toContain("/* Order id */");
    expect(html).toContain("integer");
    expect(html).toContain("total_amount");
    expect(html).toContain("numeric");
    expect(html).toContain("erd-pii-icon");
    expect(html).toContain("erd-encrypted-icon");
    expect(html).not.toContain(">PII encrypted<");
    expect(html).toContain("Order header used by finance ...");
    expect(html).toContain("미사용");
    expect(html).toContain('class="node center node-muted"');
    expect(html).toContain(".node-muted .erd-node-table");
    expect(html).toContain("erd-table-icon-inactive");
    expect(html).toContain("Inactive table");
    expect(html).toContain("Legacy order table");
    expect(html).toContain("기능:회원");
    expect(html).toContain("상태:결제");
    expect(html).toContain('<text class="tags" x="56" y="42">');
    expect(html).toContain('fill="#cffafe"');
    expect(html).toContain('font-weight="650"');
    expect(html).toContain("business customer");
    expect(html).toContain("semantic-edge");
    expect(html).toContain("addTableNote");
    expect(html).toContain("editTableMetadata");
    expect(html).toContain("addSemanticRelation");
    expect(html).not.toContain("+1 more");
  });

  it("escapes table and relationship labels", () => {
    const graph: ErdGraph = {
      centerTableId: "table:danger",
      nodes: [
        {
          id: "table:danger",
          schemaId: "schema:public",
          name: "<script>alert(1)</script>",
          kind: "table",
          searchText: "danger",
        },
      ],
      edges: [],
    };

    const html = renderErdWebviewHtml(graph);

    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  it("wraps long table tag lists onto multiple lines before columns", () => {
    const graph: ErdGraph = {
      centerTableId: "table:orders",
      nodes: [
        {
          id: "table:orders",
          schemaId: "schema:public",
          name: "orders",
          kind: "table",
          searchText: "orders",
        },
      ],
      edges: [],
    };

    const html = renderErdWebviewHtml(graph, {
      depth: 1,
      overlay: {
        profileId: "profile-1",
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: [
          {
            tableId: "table:orders",
            tags: ["기능:공통", "기능:내콘텐츠", "기능:스코어", "기능:앱", "기능:예약", "기능:운영관리"],
            updatedAt: "2026-06-21T00:00:00.000Z",
          },
        ],
        columnMetadata: [],
        virtualForeignKeys: [],
      },
      columnsByTableId: {
        "table:orders": [
          {
            id: "column:orders.id",
            tableId: "table:orders",
            name: "id",
            ordinal: 1,
            dataType: "integer",
            nullable: false,
          },
        ],
      },
    });

    expect(html).toContain('<tspan x="56" dy="14"');
    expect(html).toContain('<text class="columns" x="44" y="90">');
  });

  it("renders table security tags as icons", () => {
    const graph: ErdGraph = {
      centerTableId: "table:customers",
      nodes: [
        {
          id: "table:customers",
          schemaId: "schema:public",
          name: "customers",
          kind: "table",
          searchText: "customers",
        },
      ],
      edges: [],
    };

    const html = renderErdWebviewHtml(graph, {
      depth: 1,
      overlay: {
        profileId: "profile-1",
        tableNotes: [],
        columnNotes: [],
        semanticRelations: [],
        tableMetadata: [
          {
            tableId: "table:customers",
            tags: ["보안:개인정보", "보안:암호화", "기능:회원"],
            updatedAt: "2026-06-21T00:00:00.000Z",
          },
        ],
        columnMetadata: [],
        virtualForeignKeys: [],
      },
    });

    expect(html).toContain("erd-table-tags");
    expect(html).toContain("erd-pii-icon");
    expect(html).toContain("erd-encrypted-icon");
    expect(html).toContain('x="96" y="42"');
    expect(html).toContain("기능:회원");
    expect(html).not.toContain("보안:개인정보");
    expect(html).not.toContain("보안:암호화");
  });

  it("uses an explicit display title for tag and schema ERDs", () => {
    const graph: ErdGraph = {
      centerTableId: "table:APP_USER.WEB_BOARD",
      nodes: [
        {
          id: "table:APP_USER.WEB_BOARD",
          schemaId: "schema:APP_USER",
          name: "WEB_BOARD",
          kind: "table",
          searchText: "WEB_BOARD",
        },
      ],
      edges: [],
    };

    const html = renderErdWebviewHtml(graph, {
      depth: 2,
      displayTitle: "기능:앱",
    });

    expect(html).toContain("<h1>기능:앱</h1>");
    expect(html).not.toContain("<h1>ERD Around WEB_BOARD</h1>");
  });

  it("renders key columns in a separate section below regular columns", () => {
    const graph: ErdGraph = {
      centerTableId: "table:orders",
      nodes: [
        {
          id: "table:orders",
          schemaId: "schema:public",
          name: "orders",
          kind: "table",
          searchText: "orders",
        },
      ],
      edges: [],
    };

    const html = renderErdWebviewHtml(graph, {
      depth: 1,
      columnsByTableId: {
        "table:orders": [
          {
            id: "column:orders.id",
            tableId: "table:orders",
            name: "id",
            ordinal: 1,
            dataType: "integer",
            nullable: false,
          },
          {
            id: "column:orders.customer_id",
            tableId: "table:orders",
            name: "customer_id",
            ordinal: 2,
            dataType: "integer",
            nullable: false,
          },
          {
            id: "column:orders.total_amount",
            tableId: "table:orders",
            name: "total_amount",
            ordinal: 3,
            dataType: "numeric",
            nullable: false,
          },
        ],
      },
      keyColumnsByTableId: {
        "table:orders": {
          primaryKeyColumnIds: ["column:orders.id"],
          foreignKeyColumnIds: ["column:orders.customer_id"],
        },
      },
    });

    expect(html).toContain("Key columns");
    expect(html).toContain("erd-key-icon");
    expect(html).toContain("stroke-width: 1.35;");
    expect(html).toContain('<circle cx="5.5" cy="7" r="3" />');
    expect(html).toContain('<line x1="8.5" y1="7" x2="16" y2="7" />');
    expect(html).toContain('<tspan class="column-badge"> PK</tspan>');
    expect(html).toContain('<tspan class="column-badge"> FK</tspan>');
    expect(html.indexOf(">total_amount<")).toBeLessThan(html.indexOf("Key columns"));
    expect(html.indexOf("Key columns")).toBeLessThan(html.indexOf(">id<"));
    expect(html.indexOf("Key columns")).toBeLessThan(html.indexOf(">customer_id<"));
  });

  it("renders overflow columns behind a collapse toggle", () => {
    const graph: ErdGraph = {
      centerTableId: "table:wide_orders",
      nodes: [
        {
          id: "table:wide_orders",
          schemaId: "schema:public",
          name: "wide_orders",
          kind: "table",
          searchText: "wide_orders",
        },
      ],
      edges: [],
    };
    const columns = Array.from({ length: 28 }, (_, index) => ({
      id: `column:wide_orders.col_${index + 1}`,
      tableId: "table:wide_orders",
      name: `col_${index + 1}`,
      ordinal: index + 1,
      dataType: "varchar",
      nullable: true,
    }));

    const html = renderErdWebviewHtml(graph, {
      depth: 1,
      columnsByTableId: {
        "table:wide_orders": columns,
      },
    });

    expect(html).toContain('class="erd-column-collapse-toggle"');
    expect(html).toContain('role="button"');
    expect(html).toContain('data-column-toggle');
    expect(html).toContain("Show 2 more");
    expect(html).toContain("Collapse");
    expect(html).toContain('data-overflow-row');
    expect(html).toContain('class="erd-column-row erd-overflow-column-row is-hidden"');
    expect(html).toContain(">col_28<");
    expect(html).not.toContain("+2 more");
    expect(html).toContain("toggleOverflowColumns");
  });
});
