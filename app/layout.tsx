import type { Metadata, Viewport } from 'next';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
import './globals.css';
import './operations.css';
import {Workspace} from '../components/ops/Workspace';
import { UserProvider } from '../components/UserProvider';
import { SignInGate } from '../components/SignInGate';
import { CommandPaletteProvider } from '../components/CommandPalette';
import { ShopifyIndexer } from '../components/ShopifyIndexer';
import { getCurrentUser } from '../lib/auth';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'LotLister',
  description: 'Manage Shopify, eBay and Etsy orders, plan production and list cards.',
};

export const viewport: Viewport = {
  themeColor: '#0a0c10',
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  let initialUsername: string | null = null;
  try {
    const user = await getCurrentUser();
    initialUsername = user?.username ?? null;
  } catch {
    initialUsername = null;
  }

  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>
        <ShopifyIndexer />
        <UserProvider initialUsername={initialUsername}>
          <SignInGate>
            <CommandPaletteProvider>
              <Workspace>{children}</Workspace>
            </CommandPaletteProvider>
          </SignInGate>
        </UserProvider>
      </body>
    </html>
  );
}
