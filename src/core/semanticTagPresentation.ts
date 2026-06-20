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

  return { category, tags: dedupe(tags) };
}

export function buildCategoryTagOptions(metadata: TableMetadataOverlay[]): CategoryTagOption[] {
  const byLabel = new Map<string, CategoryTagOption>();

  for (const record of metadata) {
    for (const rawTag of record.tags ?? []) {
      const option = parseCategoryTag(rawTag, record.category ?? "");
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
    const hue = categoryHue(parsed.category);
    const lightness = tagLightness(parsed.tag);
    return {
      ...parsed,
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
