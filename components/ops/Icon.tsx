const icons = {
  printer: (
    <>
      <path d="M6 9V3h12v6M6 18H3V9h18v9h-3M6 14h12v7H6zM17 11.5h1" />
    </>
  ),
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <path d="M7 3v4m10-4v4M3 10h18M8 14h.2M12 14h.2M16 14h.2M8 17h.2M12 17h.2" />
    </>
  ),
  search: (
    <>
      <circle cx="10" cy="10" r="7" />
      <path d="m15 15 6 6" />
    </>
  ),
  close: (
    <>
      <path d="m6 6 12 12M18 6 6 18" />
    </>
  ),
  bag: (
    <>
      <path d="M4 7h16l1 14H3L4 7Zm4 2V6a4 4 0 0 1 8 0v3" />
    </>
  ),
  box: (
    <>
      <path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5" />
    </>
  ),
  layers: (
    <>
      <path d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5" />
    </>
  ),
  shelf: (
    <>
      <path d="M3 4h18v16H3zM3 11h18M9 4v7m6-7v7M7 15h10" />
    </>
  ),
  detail: (
    <>
      <path d="m9 6 6 6-6 6" />
    </>
  ),
  home: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.4" />
      <rect x="14" y="3" width="7" height="7" rx="1.4" />
      <rect x="3" y="14" width="7" height="7" rx="1.4" />
      <rect x="14" y="14" width="7" height="7" rx="1.4" />
    </>
  ),
  orders: (
    <>
      <path d="M6 5h12a2 2 0 0 1 2 2v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a2 2 0 0 1 2-2Z" />
      <rect x="8" y="3" width="8" height="4" rx="1.5" fill="#151923" />
      <path d="M8 12h8M8 16h5" />
    </>
  ),
  production: (
    <>
      <path d="M3 20V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v15M2 21h20M3 8h18M9 8v3l3 3 3-3V8M7 18h10" />
    </>
  ),
  inventory: (
    <>
      <path d="M3 21V3m18 18V3M3 11h18M3 20h18M6 11V5h5v6m2 0V5h5v6m-10 9v-6h8v6" />
    </>
  ),
  reports: (
    <>
      <path d="M4 4v16h17M8 16v-4m5 4V5m5 11V9" />
    </>
  ),
  lots: (
    <>
      <rect x="8" y="4" width="12" height="17" rx="2" />
      <path d="m7.5 18-2-.4a2 2 0 0 1-1.6-2.25L6 3.4A2 2 0 0 1 8.5 2L17 4m-6 13h6" />
    </>
  ),
  youtube: (
    <>
      <rect x="2.2" y="5" width="19.6" height="14" rx="4" />
      <path d="m10 9 5 3-5 3z" />
    </>
  ),
  ads: (
    <>
      <path d="M3 10v4a2 2 0 0 0 2 2h4l10 4V4L9 8H5a2 2 0 0 0-2 2zM8 16l2 5h3l-2-4m-2-9v8M21 10v4" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M9 4 10 2h4l1 2 2 1 2.5-.2 2 3.4L20 11v2l1.5 2.8-2 3.4L17 19l-2 1-1 2h-4l-1-2-2-1-2.5.2-2-3.4L4 13v-2L2.5 8.2l2-3.4L7 5z" />
    </>
  ),
  notes: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <path d="M9 8h6m-6 4h6m-6 4h3" />
    </>
  ),
  shop: (
    <>
      <path d="M3 10l2-7h14l2 7M4 13v8h16v-8M9 21v-6h6v6M3 10c0 3 6 3 6 0 0 3 6 3 6 0 0 3 6 3 6 0M9 10l1-7m5 7-1-7" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14M5 12h14" />
    </>
  ),
  menu: (
    <>
      <path d="M3 6h18M3 12h18M3 18h18" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  warn: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v6M12 16.5v.1" />
    </>
  ),
  bolt: (
    <>
      <path d="M14 2 4 14h7l-1 8 10-12h-7z" />
    </>
  ),
  tag: (
    <>
      <path d="M3 3h8l10 10-8 8L3 11Z" />
      <circle cx="7.5" cy="7.5" r="1" />
    </>
  ),
  check: (
    <>
      <path d="m4 12 5 5L20 6" />
    </>
  ),
  close2: (
    <>
      <path d="M4 12h16" />
    </>
  ),
};
export function Icon({ name, size = 17 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {icons[name]}
    </svg>
  );
}
