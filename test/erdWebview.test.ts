import { describe, expect, it } from "vitest";
import { ErdGraph } from "../src/domain/types";
import { renderErdWebviewHtml } from "../src/views/erdWebview";

describe("renderErdWebviewHtml", () => {
  it("hosts the React Flow ERD bundle with escaped model data", () => {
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

    const html = renderErdWebviewHtml(
      graph,
      {
        depth: 2,
        displayTitle: "주문 ERD",
        overlay: {
          profileId: "profile-1",
          tableNotes: [],
          columnNotes: [],
          semanticRelations: [
            {
              id: "semantic:orders.customers",
              sourceTableId: "table:orders",
              targetTableId: "table:customers",
              label: "business customer",
              createdAt: "2026-06-22T00:00:00.000Z",
            },
          ],
          tableMetadata: [
            {
              tableId: "table:orders",
              usageStatus: "inactive",
              tags: ["기능:주문"],
              updatedAt: "2026-06-22T00:00:00.000Z",
            },
          ],
          columnMetadata: [],
          virtualForeignKeys: [],
        },
      },
      {
        scriptUri: "vscode-resource:/dist-webview/erd/erd.js",
        styleUri: "vscode-resource:/dist-webview/erd/erd.css",
      },
    );

    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain('href="vscode-resource:/dist-webview/erd/erd.css"');
    expect(html).toContain('type="module" src="vscode-resource:/dist-webview/erd/erd.js"');
    expect(html).toContain("window.__GPTDBA_ERD_MODEL__");
    expect(html).toContain("window.__GPTDBA_ERD_VIEW__");
    expect(html).toContain('"centerTableName":"orders"');
    expect(html).toContain('"tableCountText":"2 tables"');
    expect(html).toContain('"relationshipCountText":"1 relationship"');
    expect(html).toContain('"title":"주문 ERD"');
    expect(html).toContain('"toolbarMode":"default"');
    expect(html).toContain('"usageStatus":"inactive"');
    expect(html).toContain('"business customer"');
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("startNodeDrag");
  });

  it("escapes model JSON so table names cannot break out of the script", () => {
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

    expect(html).toContain("\\u003cscript>alert(1)\\u003c/script>");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain('src="erd.js"');
    expect(html).toContain('href="erd.css"');
  });

  it("marks tag ERDs with tag toolbar mode", () => {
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

    const html = renderErdWebviewHtml(graph, { depth: 2, displayTitle: "기능:주문", toolbarMode: "tag" });

    expect(html).toContain('"title":"기능:주문"');
    expect(html).toContain('"toolbarMode":"tag"');
  });
});
