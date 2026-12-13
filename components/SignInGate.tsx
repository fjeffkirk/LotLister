'use client';

import { ReactNode, useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useUser } from './UserProvider';
import { LogoMark } from './ui/Logo';
import { AlertIcon, BoltIcon, ShieldIcon, TableIcon } from './ui/icons';

// eBay links to the privacy page from its consent screen, so it must stay public.
const PUBLIC_PATHS = ['/privacy'];

const FEATURES = [
  { icon: <BoltIcon size={16} />, title: 'Open orders', text: 'See what needs to ship across your stores.' },
  { icon: <ShieldIcon size={16} />, title: 'Production planning', text: 'Group variants by deadline and print a pick list.' },
  { icon: <TableIcon size={16} />, title: 'Card lots', text: 'Import photos or PSA certs and list cards in batches.' },
];

export function SignInGate({ children }: { children: ReactNode }) {
  const { username, isLoading } = useUser();
  const pathname = usePathname();
  const [error, setError] = useState<string | null>(null);
  const [redirecting, setRedirecting] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('signin') === 'error') {
      setError(params.get('message') || 'eBay sign-in failed.');
      window.history.replaceState({}, '', window.location.pathname);
    } else if (params.get('ebay') === 'declined') {
      setError('eBay sign-in was cancelled.');
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  if (PUBLIC_PATHS.includes(pathname)) return <>{children}</>;

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <LogoMark size={44} />
      </div>
    );
  }

  if (username) return <>{children}</>;

  return (
    <div className="min-h-screen grid lg:grid-cols-2">
      <div className="relative flex flex-col justify-between px-6 sm:px-12 lg:px-16 py-10">
        <div className="flex items-center gap-2.5">
          <LogoMark size={34} />
          <span className="text-lg font-semibold tracking-tight text-white">LotLister</span>
        </div>

        <div className="max-w-md py-12 animate-slide-up">
          <span className="chip chip-info mb-5">Shopify · eBay · Etsy</span>
          <h1 className="text-4xl sm:text-5xl font-semibold tracking-tight leading-[1.08] text-white">
            All your stores,{' '}
            <span className="bg-gradient-to-r from-primary-300 via-primary-400 to-accent-400 bg-clip-text text-transparent">one workspace.</span>
          </h1>
          <p className="mt-4 text-surface-400 leading-relaxed">
            Track orders, plan production and list cards. Sign in with your eBay seller account to open LotLister.
          </p>

          {error && (
            <div className="mt-6 flex items-start gap-2.5 p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-red-200 text-sm">
              <AlertIcon className="mt-0.5 flex-shrink-0" />
              {error}
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              setRedirecting(true);
              window.location.href = '/api/ebay/connect';
            }}
            disabled={redirecting}
            className="btn btn-primary w-full sm:w-auto mt-8 px-6 py-3 text-[15px]"
          >
            {redirecting ? <div className="spinner w-4 h-4 border-white/30 border-t-white" /> : null}
            Sign in with eBay
          </button>

          <ul className="mt-10 space-y-4">
            {FEATURES.map((feature) => (
              <li key={feature.title} className="flex gap-3">
                <span className="w-8 h-8 rounded-lg bg-white/[0.05] border border-white/[0.08] text-primary-300 flex items-center justify-center flex-shrink-0">
                  {feature.icon}
                </span>
                <span>
                  <span className="block text-sm font-medium text-surface-100">{feature.title}</span>
                  <span className="block text-sm text-surface-400">{feature.text}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <p className="text-xs text-surface-500">
          <a href="/privacy" className="hover:text-surface-300">Privacy policy</a>
        </p>
      </div>

      <div className="relative hidden lg:flex items-center justify-center overflow-hidden border-l border-white/[0.06] bg-[radial-gradient(700px_500px_at_50%_45%,rgba(74,118,251,0.22),transparent_70%),radial-gradient(500px_400px_at_75%_75%,rgba(154,102,255,0.18),transparent_70%)]">
        <div className="absolute inset-0 opacity-[0.07] bg-[linear-gradient(rgba(255,255,255,0.6)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.6)_1px,transparent_1px)] bg-[size:48px_48px] [mask-image:radial-gradient(circle_at_center,black,transparent_70%)]" />
        <div className="relative w-full h-full flex items-center justify-center">
          <div className="max-w-sm w-full mx-8 rounded-2xl border border-white/10 bg-surface-900 shadow-pop p-7">
            <div className="text-xs text-primary-300 uppercase tracking-widest mb-5">Production</div>
            <h2 className="text-2xl text-white font-semibold mb-6">From order to shipment</h2>
            {['Review open orders','Group by product and deadline','Print the work sheet','Pack and ship'].map((step,i)=><div key={step} className="flex gap-4 items-center border-t border-white/10 py-4 text-surface-200"><span className="text-primary-300 font-mono">0{i+1}</span>{step}</div>)}
          </div>
        </div>
      </div>
    </div>
  );
}
