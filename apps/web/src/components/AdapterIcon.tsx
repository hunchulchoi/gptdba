import { siMariadb, siPostgresql } from "simple-icons";
import { Database } from "lucide-react";

export interface AdapterIconProps {
  adapterId: string;
  size?: number;
}

/** Oracle's mark is a red rounded bar (simple-icons no longer ships it); the others use the simple-icons brand paths. */
const BRANDS: Record<string, { path: string; hex: string; title: string }> = {
  postgres: { path: siPostgresql.path, hex: siPostgresql.hex, title: "PostgreSQL" },
  mariadb: { path: siMariadb.path, hex: siMariadb.hex, title: "MariaDB" },
};

/** Decorative: the adapter name is always shown as text next to it. Unknown adapters get a generic database icon. */
export function AdapterIcon({ adapterId, size = 18 }: AdapterIconProps) {
  const common = { width: size, height: size, "aria-hidden": true, className: "adapter-icon", "data-adapter": adapterId } as const;
  if (adapterId === "oracle") {
    return (
      <svg {...common} viewBox="0 0 24 24">
        <rect x="1.5" y="6.5" width="21" height="11" rx="5.5" fill="none" stroke="#C74634" strokeWidth="3.2" />
      </svg>
    );
  }
  const brand = BRANDS[adapterId];
  if (brand) {
    return (
      <svg {...common} viewBox="0 0 24 24" fill={`#${brand.hex}`}>
        <path d={brand.path} />
      </svg>
    );
  }
  return <Database {...common} size={size} />;
}
