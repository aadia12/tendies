import { redirect } from "next/navigation";

/** Target of the ticker search form: /stock?t=aapl -> /stock/AAPL */
export default async function StockSearch({ searchParams }: { searchParams: Promise<{ t?: string | string[] }> }) {
  const { t } = await searchParams;
  const ticker = (Array.isArray(t) ? t[0] : t)?.trim().toUpperCase();
  redirect(ticker ? `/stock/${encodeURIComponent(ticker)}` : "/");
}
