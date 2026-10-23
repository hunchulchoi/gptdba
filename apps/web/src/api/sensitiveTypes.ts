import type { ColumnDto, SensitiveCandidateDto, SensitiveCategory, SensitiveColumnsResponse as CoreSensitiveColumnsResponse } from "@gptdba/core";

// GPTWEB-29: the server adds these to the columns and search DTOs; read as optional so older servers keep working.
export type { SensitiveCategory, SensitiveCandidateDto };
export type SensitiveColumnsResponse = CoreSensitiveColumnsResponse;

export interface SensitiveMarkDto {
  status: "confirmed" | "dismissed";
  category: SensitiveCategory;
}

/** A column of `GET .../objects/:oid/columns` with the optional sensitive extensions. */
export type SensitiveAwareColumn = ColumnDto & { sensitive?: SensitiveMarkDto; candidate?: SensitiveCandidateDto };

