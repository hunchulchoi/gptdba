import { TableMetadataOverlay } from "../domain/semanticOverlay";

export interface CategoryTagOption {
  category: string;
  tag: string;
  label: string;
}

export interface CategoryTagChip extends CategoryTagOption {
  hue: number;
  lightness: number;
  textColor: string;
  backgroundColor: string;
  borderColor: string;
  style: string;
}

interface CategoryTagPalette {
  hue: number;
  lightness: number;
  textColor: string;
  backgroundColor: string;
  borderColor: string;
}

const CATEGORY_TAG_PALETTES: Record<string, CategoryTagPalette> = {
  // 2026-06-20: 기능/역할 chip 색상이 비슷하고 글씨 대비가 약해 보여 카테고리별 고정 팔레트로 분리함.
  "대표분류": {
    hue: 216,
    lightness: 62,
    textColor: "#dbeafe",
    backgroundColor: "rgba(37, 99, 235, 0.26)",
    borderColor: "rgba(96, 165, 250, 0.72)",
  },
  "기능": {
    hue: 188,
    lightness: 58,
    textColor: "#cffafe",
    backgroundColor: "rgba(8, 145, 178, 0.28)",
    borderColor: "rgba(34, 211, 238, 0.76)",
  },
  "역할": {
    hue: 38,
    lightness: 60,
    textColor: "#ffedd5",
    backgroundColor: "rgba(217, 119, 6, 0.30)",
    borderColor: "rgba(251, 191, 36, 0.80)",
  },
  "역활": {
    hue: 38,
    lightness: 60,
    textColor: "#ffedd5",
    backgroundColor: "rgba(217, 119, 6, 0.30)",
    borderColor: "rgba(251, 191, 36, 0.80)",
  },
  "업무": {
    hue: 152,
    lightness: 56,
    textColor: "#dcfce7",
    backgroundColor: "rgba(22, 163, 74, 0.27)",
    borderColor: "rgba(74, 222, 128, 0.74)",
  },
  "상태": {
    hue: 328,
    lightness: 64,
    textColor: "#fce7f3",
    backgroundColor: "rgba(219, 39, 119, 0.27)",
    borderColor: "rgba(244, 114, 182, 0.76)",
  },
};

export function parseCategoryTagText(value: string, fallbackCategory = ""): { tags: string[] } {
  const category = fallbackCategory.trim();
  const tags: string[] = [];

  for (const rawToken of value.split(",")) {
    const token = rawToken.trim();
    if (!token) {
      continue;
    }

    const separatorIndex = token.indexOf(":");
    if (separatorIndex >= 0) {
      const tokenCategory = token.slice(0, separatorIndex).trim();
      const tag = token.slice(separatorIndex + 1).trim();
      if (tag) {
        tags.push(formatCategoryTag(tokenCategory, tag));
      }
      continue;
    }

    tags.push(formatCategoryTag(category, token));
  }

  return { tags: dedupe(tags) };
}

export function buildCategoryTagOptions(metadata: TableMetadataOverlay[]): CategoryTagOption[] {
  const byLabel = new Map<string, CategoryTagOption>();

  for (const record of metadata) {
    for (const rawTag of record.tags ?? []) {
      const option = parseCategoryTag(rawTag, "");
      if (!option) {
        continue;
      }
      byLabel.set(option.label, option);
    }
  }

  return [...byLabel.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function createCategoryTagChips(category: string, tags: string[]): CategoryTagChip[] {
  return dedupe(tags.map((tag) => tag.trim()).filter(Boolean)).flatMap((rawTag) => {
    const parsed = parseCategoryTag(rawTag, category);
    if (!parsed) {
      return [];
    }
    const palette = categoryPalette(parsed.category, parsed.tag);
    return {
      ...parsed,
      hue: palette.hue,
      lightness: palette.lightness,
      textColor: palette.textColor,
      backgroundColor: palette.backgroundColor,
      borderColor: palette.borderColor,
      style: [
        `--tag-hue: ${palette.hue}`,
        `--tag-lightness: ${palette.lightness}%`,
        `--tag-fg: ${palette.textColor}`,
        `--tag-bg: ${palette.backgroundColor}`,
        `--tag-border: ${palette.borderColor}`,
      ].join("; ") + ";",
    };
  });
}

export function formatCategoryTag(category: string, tag: string): string {
  const trimmedCategory = category.trim();
  return trimmedCategory ? `${trimmedCategory}:${tag.trim()}` : tag.trim();
}

export function formatCategoryTagText(category: string, tags: string[]): string {
  return dedupe(tags.map((tag) => tag.trim()).filter(Boolean))
    .map((tag) => parseCategoryTag(tag, category)?.label ?? "")
    .filter(Boolean)
    .join(", ");
}

function parseCategoryTag(value: string, fallbackCategory: string): CategoryTagOption | undefined {
  const token = value.trim();
  if (!token) {
    return undefined;
  }

  const separatorIndex = token.indexOf(":");
  if (separatorIndex < 0) {
    const tag = token.trim();
    const category = fallbackCategory.trim();
    return { category, tag, label: formatCategoryTag(category, tag) };
  }

  const category = token.slice(0, separatorIndex).trim() || fallbackCategory.trim();
  const tag = token.slice(separatorIndex + 1).trim();
  if (!tag) {
    return undefined;
  }

  return { category, tag, label: formatCategoryTag(category, tag) };
}

function categoryPalette(category: string, tag: string): CategoryTagPalette {
  const fixedPalette = CATEGORY_TAG_PALETTES[category.trim()];
  if (fixedPalette) {
    return fixedPalette;
  }

  const hue = stableHash(category || "uncategorized") % 360;
  const lightness = 58 + (stableHash(tag) % 10);
  return {
    hue,
    lightness,
    textColor: `hsl(${hue} 92% 88%)`,
    backgroundColor: `hsl(${hue} 72% 34% / 0.28)`,
    borderColor: `hsl(${hue} 78% 64% / 0.72)`,
  };
}

function stableHash(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}
