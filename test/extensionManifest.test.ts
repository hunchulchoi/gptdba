import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

type ExtensionManifest = {
  scripts?: Record<string, string>;
  contributes?: {
    viewsContainers?: {
      activitybar?: Array<{
        id?: string;
        title?: string;
        icon?: string;
      }>;
    };
    views?: Record<string, Array<{ id?: string; name?: string }>>;
    menus?: Record<string, Array<{ command?: string; when?: string; group?: string }>>;
    commands?: Array<{ command?: string; title?: string; icon?: string | { dark?: string; light?: string } }>;
  };
};

function readManifest(): ExtensionManifest {
  return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as ExtensionManifest;
}

describe("extension manifest", () => {
  it("packages VSIX artifacts into an ignored output directory", () => {
    const manifest = readManifest();
    const gitignore = readFileSync(join(__dirname, "..", ".gitignore"), "utf8");

    expect(manifest.scripts?.package).toContain("dist-vsix/");
    expect(gitignore).toContain("dist-vsix/");
    expect(gitignore).toContain("*.vsix");
  });

  it("contributes GPTDBA as its own activity bar container", () => {
    const manifest = readManifest();

    expect(manifest.contributes?.viewsContainers?.activitybar ?? []).toContainEqual({
      id: "gptdba",
      title: "GPTDBA",
      icon: "media/gptdba-activitybar.svg",
    });
    expect(manifest.contributes?.views?.gptdba ?? []).toContainEqual({
      id: "gptdba.databaseProfiles",
      name: "Database Profiles",
    });
    expect(manifest.contributes?.views?.explorer ?? []).not.toContainEqual(
      expect.objectContaining({ id: "gptdba.databaseProfiles" }),
    );
  });

  it("shows object-group inline actions and schema tag-view toggle actions", () => {
    const manifest = readManifest();

    expect(manifest.contributes?.menus?.["view/item/context"] ?? []).toEqual(
      expect.arrayContaining([
        {
          command: "gptdba.searchTables",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema",
          group: "inline@1",
        },
        {
          command: "gptdba.refreshTables",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema",
          group: "inline@2",
        },
        {
          command: "gptdba.openErdFromTablesGroup",
          when: "view == gptdba.databaseProfiles && viewItem == databaseTablesGroup",
          group: "inline@3",
        },
        {
          command: "gptdba.openErdFromTablesGroup",
          when: "view == gptdba.databaseProfiles && viewItem == databaseTablesTag",
          group: "inline@1",
        },
        {
          command: "gptdba.showFavoriteTables",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema && !gptdba.favoriteTableFilterActive",
          group: "inline@4",
        },
        {
          command: "gptdba.showAllTables",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema && gptdba.favoriteTableFilterActive",
          group: "inline@4",
        },
        {
          command: "gptdba.hideUnusedTables",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema && !gptdba.unusedTableFilterActive",
          group: "inline@5",
        },
        {
          command: "gptdba.showUnusedTables",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema && gptdba.unusedTableFilterActive",
          group: "inline@5",
        },
      ]),
    );
    expect(manifest.contributes?.menus?.["view/item/context"] ?? []).toEqual(
      expect.arrayContaining([
        {
          command: "gptdba.showTablesByTag",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema && !gptdba.tablesByTagViewActive",
          group: "inline@3",
        },
        {
          command: "gptdba.showTablesAsList",
          when: "view == gptdba.databaseProfiles && viewItem == databaseSchema && gptdba.tablesByTagViewActive",
          group: "inline@3",
        },
      ]),
    );
    expect(manifest.contributes?.commands ?? []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "gptdba.searchTables",
          title: "GPTDBA: Search Tables",
          icon: "$(search)",
        }),
        expect.objectContaining({
          command: "gptdba.refreshTables",
          title: "GPTDBA: Refresh Tables",
          icon: "$(refresh)",
        }),
        expect.objectContaining({
          command: "gptdba.openErdFromTablesGroup",
          title: "GPTDBA: Open Full ERD",
          icon: "$(type-hierarchy)",
        }),
        expect.objectContaining({
          command: "gptdba.showFavoriteTables",
          title: "GPTDBA: Show Favorite Tables",
          icon: "$(star)",
        }),
        expect.objectContaining({
          command: "gptdba.showAllTables",
          title: "GPTDBA: Show All Tables",
          icon: "$(star-full)",
        }),
        expect.objectContaining({
          command: "gptdba.hideUnusedTables",
          title: "GPTDBA: Hide Unused Tables",
          icon: "$(filter)",
        }),
        expect.objectContaining({
          command: "gptdba.showUnusedTables",
          title: "GPTDBA: Show Unused Tables",
          icon: "$(filter-filled)",
        }),
        expect.objectContaining({
          command: "gptdba.showTablesByTag",
          title: "GPTDBA: Show Tables by Tag",
          icon: "$(tag)",
        }),
        expect.objectContaining({
          command: "gptdba.showTablesAsList",
          title: "GPTDBA: Show Tables as List",
          icon: "$(list-tree)",
        }),
      ]),
    );
  });

  it("shows a refresh action for active database profiles", () => {
    const manifest = readManifest();

    expect(manifest.contributes?.menus?.["view/item/context"] ?? []).toEqual(
      expect.arrayContaining([
        {
          command: "gptdba.indexDatabaseMetadata",
          when: "view == gptdba.databaseProfiles && viewItem == databaseProfileActive",
          group: "inline@1",
        },
      ]),
    );
    expect(manifest.contributes?.commands ?? []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "gptdba.indexDatabaseMetadata",
          title: "GPTDBA: Index Database Metadata",
          icon: "$(refresh)",
        }),
      ]),
    );
  });

  it("contributes table metadata edit commands from tree context menus", () => {
    const manifest = readManifest();
    const treeContextMenus = manifest.contributes?.menus?.["view/item/context"] ?? [];

    expect(treeContextMenus).toEqual(
      expect.arrayContaining([
        {
          command: "gptdba.openTableDetails",
          when: "view == gptdba.databaseProfiles && viewItem =~ /^databaseTable( |$)/",
          group: "inline@1",
        },
        {
          command: "gptdba.editColumnMetadata",
          when: "view == gptdba.databaseProfiles && viewItem == databaseColumn",
          group: "inline@1",
        },
        {
          command: "gptdba.addFavoriteTable",
          when: "view == gptdba.databaseProfiles && viewItem == databaseTable",
          group: "2_favorite@1",
        },
        {
          command: "gptdba.removeFavoriteTable",
          when: "view == gptdba.databaseProfiles && viewItem =~ /databaseTableFavorite/",
          group: "2_favorite@2",
        },
        {
          command: "gptdba.openMetadataJsonl",
          when: "view == gptdba.databaseProfiles",
          group: "navigation@4",
        },
      ]),
    );
    expect(treeContextMenus).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "gptdba.openTableDetails",
          when: "view == gptdba.databaseProfiles && viewItem == databaseTablesGroup",
        }),
      ]),
    );
    expect(treeContextMenus).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "gptdba.editTableMetadata",
          when: "view == gptdba.databaseProfiles && viewItem =~ /^databaseTable( |$)/",
        }),
      ]),
    );
    expect(manifest.contributes?.commands ?? []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: "gptdba.openTableDetails", title: "GPTDBA: Open Table Details" }),
        expect.objectContaining({ command: "gptdba.editTableMetadata", title: "GPTDBA: Edit Table Metadata" }),
        expect.objectContaining({ command: "gptdba.editColumnMetadata", title: "GPTDBA: Edit Column Metadata" }),
        expect.objectContaining({ command: "gptdba.addFavoriteTable", title: "GPTDBA: Add Favorite" }),
        expect.objectContaining({ command: "gptdba.removeFavoriteTable", title: "GPTDBA: Remove Favorite" }),
        expect.objectContaining({ command: "gptdba.openMetadataJsonl", title: "GPTDBA: Open Metadata JSONL" }),
      ]),
    );
  });
});
