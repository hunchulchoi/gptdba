export interface LogoProps {
  size?: number;
  showWordmark?: boolean;
  className?: string;
}

/**
 * Reusable GPTDBA logo symbol and wordmark component.
 */
export function Logo({ size = 24, showWordmark = false, className }: LogoProps) {
  const icon = (
    <svg
      viewBox="0 0 48 48"
      width={size}
      height={size}
      aria-hidden="true"
      className="logo-icon"
      fill="none"
    >
      <defs>
        <linearGradient id="logo-c1" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="60%" stopColor="#2563eb" />
          <stop offset="100%" stopColor="#1d4ed8" />
        </linearGradient>
        <linearGradient id="logo-c2" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#0284c7" />
          <stop offset="100%" stopColor="#1e40af" />
        </linearGradient>
        <linearGradient id="logo-t" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#7dd3fc" />
          <stop offset="100%" stopColor="#0284c7" />
        </linearGradient>
        <linearGradient id="logo-n" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#fbbf24" />
          <stop offset="100%" stopColor="#f97316" />
        </linearGradient>
        <filter id="logo-g" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="1.2" result="blur" />
          <feComposite in="SourceGraphic" in2="blur" operator="over" />
        </filter>
      </defs>

      {/* Bottom Cylinder */}
      <path
        d="M10 28.5 C10 32.5 16.2 35.5 24 35.5 C31.8 35.5 38 32.5 38 28.5 V32 C38 36 31.8 39 24 39 C16.2 39 10 36 10 32 Z"
        fill="url(#logo-c2)"
        opacity="0.9"
      />

      {/* Middle Cylinder */}
      <path
        d="M10 20 C10 24 16.2 27 24 27 C31.8 27 38 24 38 20 V23.5 C38 27.5 31.8 30.5 24 30.5 C16.2 30.5 10 27.5 10 23.5 Z"
        fill="url(#logo-c1)"
      />

      {/* Top Cylinder Body */}
      <path
        d="M10 11.5 C10 15.5 16.2 18.5 24 18.5 C31.8 18.5 38 15.5 38 11.5 V15 C38 19 31.8 22 24 22 C16.2 22 10 19 10 15 Z"
        fill="url(#logo-c1)"
      />

      {/* Top Disk Surface */}
      <ellipse cx="24" cy="11.5" rx="14" ry="5.5" fill="url(#logo-t)" />
      <ellipse cx="24" cy="11.5" rx="11" ry="4" fill="#0f172a" fillOpacity="0.2" />

      {/* Connecting Graph Network / Metadata Overlay */}
      <g filter="url(#logo-g)">
        <path
          d="M17 11.5 L24 9.5 L31 12"
          stroke="#ffffff"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <line
          x1="24"
          y1="9.5"
          x2="24"
          y2="20"
          stroke="#ffffff"
          strokeWidth="1.5"
          strokeDasharray="1.5 2"
          opacity="0.85"
        />

        <circle cx="17" cy="11.5" r="2.2" fill="#38bdf8" stroke="#ffffff" strokeWidth="1" />
        <circle cx="24" cy="9.5" r="2.8" fill="url(#logo-n)" stroke="#ffffff" strokeWidth="1.2" />
        <circle cx="31" cy="12" r="2.2" fill="#a78bfa" stroke="#ffffff" strokeWidth="1" />
        <circle cx="24" cy="20" r="1.8" fill="#38bdf8" stroke="#ffffff" strokeWidth="0.8" />
      </g>
    </svg>
  );

  if (!showWordmark) {
    return className ? <span className={className}>{icon}</span> : icon;
  }

  return (
    <span className={`logo-wrapper ${className ?? ""}`.trim()}>
      {icon}
      <span className="logo-wordmark">
        <span className="logo-text">GPTDBA</span>
        <span className="logo-tag">METADATA HUB</span>
      </span>
    </span>
  );
}
