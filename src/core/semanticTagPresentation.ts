import { TableMetadataOverlay } from "../domain/semanticOverlay";

export interface CategoryTagOption {
  category: string;
  tag: string;
  label: string;
}

export interface CategoryTagChip extends CategoryTagOption {
  hue: number;
  lightness: number;
  style: string;
}

export function parseCategoryTagText(value: string, fallbackCategory: string): { category: string; tags: string[] } {
  const fallback = fallbackCategory.trim();
  let category = fallback;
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
      if (tokenCategory && !category) {
        category = tokenCategory;
      }
      if (tokenCategory && category === fallback) {
        category = tokenCategory;
      }
      if (tag) {
        tags.push(tag);
      }
      continue;
    }

    tags.push(token);
  }

  return { category, tags: dedupe(tags) };
}

export function buildCategoryTagOptions(metadata: TableMetadataOverlay[]): CategoryTagOption[] {
  const byLabel = new Map<string, CategoryTagOption>();

  for (const record of metadata) {
    const category = record.category?.trim();
    if (!category) {
      continue;
    }
    for (const rawTag of record.tags ?? []) {
      const tag = rawTag.trim();
      if (!tag) {
        continue;
      }
      const label = formatCategoryTag(category, tag);
      byLabel.set(label, { category, tag, label });
    }
  }

  return [...byLabel.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function createCategoryTagChips(category: string, tags: string[]): CategoryTagChip[] {
  const trimmedCategory = category.trim();
  return dedupe(tags.map((tag) => tag.trim()).filter(Boolean)).map((tag) => {
    const hue = categoryHue(trimmedCategory);
    const lightness = tagLightness(tag);
    return {
      category: trimmedCategory,
      tag,
      label: formatCategoryTag(trimmedCategory, tag),
      hue,
      lightness,
      style: `--tag-hue: ${hue}; --tag-lightness: ${lightness}%;`,
    };
  });
}

export function formatCategoryTag(category: string, tag: string): string {
  const trimmedCategory = category.trim();
  return trimmedCategory ? `${trimmedCategory}:${tag.trim()}` : tag.trim();
}

export function formatCategoryTagText(category: string, tags: string[]): string {
  return dedupe(tags.map((tag) => tag.trim()).filter(Boolean))
    .map((tag) => formatCategoryTag(category, tag))
    .join(", ");
}

function categoryHue(category: string): number {
  return stableHash(category || "uncategorized") % 360;
}

function tagLightness(tag: string): number {
  return 38 + (stableHash(tag) % 20);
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
