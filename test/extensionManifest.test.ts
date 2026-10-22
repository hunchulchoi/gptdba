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

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(join(__dirname, "..", path), "utf8"));
}

function collectNlsKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    const match = /^%(.+)%$/.exec(value);
    if (match) {
      keys.add(match[1]);
    }
    return keys;
  }

  if (Array.isArray(value)) {
    value.forEach((item) => collectNlsKeys(item, keys));
    return keys;
  }

  if (value && typeof value === "object") {
    Object.values(value).forEach((item) => collectNlsKeys(item, keys));
  }

  return keys;
}

describe("extension manifest", () => {
  it("packages VSIX artifacts into an ignored output directory", () => {
    const manifest = readManifest();
    const gitignore = readFileSync(join(__dirname, "..", ".gitignore"), "utf8");

    expect(manifest.scripts?.package).toContain("dist-vsix/");
    expect(gitignore).toContain("dist-vsix/");
    expect(gitignore).toContain("*.vsix");
  });

  it("declares every manifest localization key in English and Korean catalogs", () => {
    const manifest = readJsonFile("package.json");
    const english = readJsonFile("package.nls.json") as Record<string, string>;
    const korean = readJsonFile("package.nls.ko.json") as Record<string, string>;
    const keys = [...collectNlsKeys(manifest)].sort();

    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => !english[key])).toEqual([]);
    expect(keys.filter((key) => !korean[key])).toEqual([]);
  });

  it("contributes the metadata database command with activation and localized titles", () => {
    const raw = readJsonFile("package.json") as { activationEvents?: string[] };
    const manifest = readManifest();
    const english = readJsonFile("package.nls.json") as Record<string, string>;
    const korean = readJsonFile("package.nls.ko.json") as Record<string, string>;

    expect(raw.activationEvents).toContain("onCommand:gptdba.configureMetadataDatabase");
    expect(manifest.contributes?.commands ?? []).toContainEqual({
      command: "gptdba.configureMetadataDatabase",
      title: "%gptdba.commands.configureMetadataDatabase.title%",
    });
    expect(english["gptdba.commands.configureMetadataDatabase.title"]).toBe("GPTDBA: Configure Metadata Database");
    expect(korean["gptdba.commands.configureMetadataDatabase.title"]).toBe("GPTDBA: 메타데이터 DB 설정");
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
        name: "%gptdba.views.databaseProfiles.name%",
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
          title: "%gptdba.commands.searchTables.title%",
          icon: "$(search)",
        }),
        expect.objectContaining({
          command: "gptdba.refreshTables",
          title: "%gptdba.commands.refreshTables.title%",
          icon: "$(refresh)",
        }),
        expect.objectContaining({
          command: "gptdba.openErdFromTablesGroup",
          title: "%gptdba.commands.openErdFromTablesGroup.title%",
          icon: "$(type-hierarchy)",
        }),
        expect.objectContaining({
          command: "gptdba.showFavoriteTables",
          title: "%gptdba.commands.showFavoriteTables.title%",
          icon: "$(star)",
        }),
        expect.objectContaining({
          command: "gptdba.showAllTables",
          title: "%gptdba.commands.showAllTables.title%",
          icon: "$(star-full)",
        }),
        expect.objectContaining({
          command: "gptdba.hideUnusedTables",
          title: "%gptdba.commands.hideUnusedTables.title%",
          icon: "$(filter)",
        }),
        expect.objectContaining({
          command: "gptdba.showUnusedTables",
          title: "%gptdba.commands.showUnusedTables.title%",
          icon: "$(filter-filled)",
        }),
        expect.objectContaining({
          command: "gptdba.showTablesByTag",
          title: "%gptdba.commands.showTablesByTag.title%",
          icon: "$(tag)",
        }),
        expect.objectContaining({
          command: "gptdba.showTablesAsList",
          title: "%gptdba.commands.showTablesAsList.title%",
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
          title: "%gptdba.commands.indexDatabaseMetadata.title%",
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
        expect.objectContaining({
          command: "gptdba.openTableDetails",
          title: "%gptdba.commands.openTableDetails.title%",
        }),
        expect.objectContaining({
          command: "gptdba.editTableMetadata",
          title: "%gptdba.commands.editTableMetadata.title%",
        }),
        expect.objectContaining({
          command: "gptdba.editColumnMetadata",
          title: "%gptdba.commands.editColumnMetadata.title%",
        }),
        expect.objectContaining({
          command: "gptdba.addFavoriteTable",
          title: "%gptdba.commands.addFavoriteTable.title%",
        }),
        expect.objectContaining({
          command: "gptdba.removeFavoriteTable",
          title: "%gptdba.commands.removeFavoriteTable.title%",
        }),
        expect.objectContaining({
          command: "gptdba.openMetadataJsonl",
          title: "%gptdba.commands.openMetadataJsonl.title%",
        }),
      ]),
    );
  });
});
