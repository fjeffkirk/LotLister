import { EbayOverview } from '@/components/dashboard/EbayOverview';
export default function Page() {
  return (
    <main className="max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <h1 className="text-2xl sm:text-3xl mb-6 font-semibold tracking-tight text-white">Ad spend</h1>
      <EbayOverview adsOnly />
    </main>
  );
}
