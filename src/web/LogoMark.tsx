// Keep the geometry in sync with design/logo/mark.svg.
export function LogoMark({ size = 16 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 16h5m12 0L28 4m-7 12 7 12M9 16l6 7 6-7-6-7-6 7Z" />
      <g fill="currentColor" stroke="none">
        <circle cx="4" cy="16" r="3" />
        <circle cx="28" cy="4" r="3" />
        <circle cx="28" cy="28" r="3" />
      </g>
    </svg>
  );
}
