import React from "react";
import { createRoot } from "react-dom/client";
import { TableDataGridApp } from "./TableDataGridApp";
import "@glideapps/glide-data-grid/dist/index.css";
import "./tableDataGrid.css";

declare global {
  interface Window {
    __GPTDBA_TABLE_DATA_METADATA__: {
      comments: Array<[string, string]>;
      types: Array<[string, string]>;
    };
  }
}

const root = document.getElementById("table-data-grid-root");

if (root) {
  createRoot(root).render(<TableDataGridApp metadata={window.__GPTDBA_TABLE_DATA_METADATA__} />);
}
