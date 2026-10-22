import React from "react";
import { createRoot } from "react-dom/client";
import { ErdApp } from "./ErdApp";
import "@xyflow/react/dist/style.css";
import "./erd.css";

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void };
    __GPTDBA_ERD_MODEL__: unknown;
    __GPTDBA_ERD_VIEW__: {
      title: string;
      depth: 1 | 2;
      tableCountText: string;
      relationshipCountText: string;
    };
  }
}

const root = document.getElementById("root");

if (root) {
  createRoot(root).render(
    <ErdApp
      model={window.__GPTDBA_ERD_MODEL__}
      view={window.__GPTDBA_ERD_VIEW__}
      vscode={window.acquireVsCodeApi?.()}
    />,
  );
}
