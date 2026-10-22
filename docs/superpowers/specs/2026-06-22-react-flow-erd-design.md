# React Flow ERD Design

## Goal

Move the ERD webview from hand-authored SVG interaction code to a React Flow renderer while keeping ELK as the automatic layout engine.

## Architecture

The domain graph and ELK layout stay in `src/core` and `src/services`. The VS Code extension continues to build an `ErdPresentationModel`, then the webview passes that model as JSON to a bundled React app. The React app converts presentation nodes and relationships into React Flow nodes and edges.

## Rendering

The React Flow renderer owns zoom, pan, fit view, and node dragging. A custom table node component renders the current ERD table card content: header, usage-muted state, tags, column list, key column section, comments, key icons, and security icons. ELK still calculates the initial node coordinates; user dragging only changes the client-side view for the current panel session.

## Build

Add an ERD webview bundle built with Vite. The package build runs the TypeScript extension compile and the ERD bundle build before packaging the VSIX. The extension webview resolves the generated JavaScript and CSS files through `webview.asWebviewUri`.

## Compatibility

The first React checkpoint should preserve the existing ERD behavior: depth switching, navigation to a table, table metadata actions, semantic relation actions, unused table muted styling, column collapse, zoom, and ELK layout. Existing SVG-specific tests will move toward webview contract tests and React mapper tests.

## Testing

Unit tests cover the view-model mapper from `ErdPresentationModel` to React Flow nodes and edges. Webview tests assert that the ERD panel loads the bundle, embeds escaped model JSON, and keeps VS Code message actions available. Existing ELK layout tests continue to verify layout generation.
