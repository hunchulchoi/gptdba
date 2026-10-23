import { ColumnMetadataOverlay, ColumnOverlayDto, ObjectOverlayDto, OverlayRelation, RelationDto, TableMetadataOverlay, VersionedOverlay } from "@gptdba/core";

export function toObjectOverlayDto(stored: VersionedOverlay<TableMetadataOverlay>): ObjectOverlayDto {
  const value = stored.value;
  return {
    version: stored.version,
    ...(value.usageStatus === undefined ? {} : { usageStatus: value.usageStatus }),
    ...(value.usageStatusSource === undefined ? {} : { usageStatusSource: value.usageStatusSource }),
    ...(value.comment === undefined ? {} : { comment: value.comment }),
    ...(value.note === undefined ? {} : { note: value.note }),
    tags: value.tags ?? [],
    updatedAt: value.updatedAt,
  };
}

export function toColumnOverlayDto(stored: VersionedOverlay<ColumnMetadataOverlay>): ColumnOverlayDto {
  return {
    version: stored.version,
    ...(stored.value.comment === undefined ? {} : { comment: stored.value.comment }),
    ...(stored.value.note === undefined ? {} : { note: stored.value.note }),
    personalInfo: stored.value.personalInfo ?? false,
    encrypted: stored.value.encrypted ?? false,
    ...(stored.value.sensitiveStatus === undefined || stored.value.sensitiveCategory === undefined
      ? {}
      : { sensitive: { status: stored.value.sensitiveStatus, category: stored.value.sensitiveCategory } }),
    updatedAt: stored.value.updatedAt,
  };
}

export function toRelationDto(stored: VersionedOverlay<OverlayRelation>): RelationDto {
  const value = stored.value;
  return {
    id: value.id,
    version: stored.version,
    relationType: value.relationType,
    sourceTableId: value.sourceTableId,
    ...(value.sourceColumnId === undefined ? {} : { sourceColumnId: value.sourceColumnId }),
    targetTableId: value.targetTableId,
    ...(value.targetColumnId === undefined ? {} : { targetColumnId: value.targetColumnId }),
    label: value.label,
    ...(value.note === undefined ? {} : { note: value.note }),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}
