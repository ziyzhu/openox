import type { CSSProperties } from 'react';

const paths = {
  search: 'M9 15A6 6 0 1 0 9 3a6 6 0 0 0 0 12Zm5-1 4 4',
  chevronDown: 'm5 8 5 5 5-5',
  newChat: 'M4 3h12v10H9l-5 4V3Zm3 5h6m-3-3v6',
  history: 'M3 8a7 7 0 1 1 0 4M3 3v5h5m2-2v5l3 2',
  settings: 'M3 5h14M3 10h14M3 15h14M7 3v4m6 1v4m-6 1v4',
  arrow: 'M3 10h14m-5-5 5 5-5 5',
  check: 'm4 10 4 4 8-8',
} as const;

export function Icon({
  name,
  size = 18,
  style,
}: {
  name: keyof typeof paths;
  size?: number;
  style?: CSSProperties;
}) {
  return (
    <svg
      className="line-icon"
      data-icon={name}
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
    >
      <path d={paths[name]} />
    </svg>
  );
}
