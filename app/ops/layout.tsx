import { Suspense, type ReactNode } from 'react';

export default function StoreLayout({ children }: { children: ReactNode }) {
  return <Suspense fallback={<p className="p-6 text-surface-400">Loading store view…</p>}>{children}</Suspense>;
}
