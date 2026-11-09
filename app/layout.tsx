import type { Metadata } from "next";
import Link from "next/link";
import { TickerSearch } from "@/components/ticker-search";
import "./globals.css";

export const metadata: Metadata = {
  title: "Tendies",
  description: "Clean research pages for U.S.-listed stocks.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className="flex min-h-screen flex-col font-sans antialiased">
        <div className="border-b border-line print:hidden">
          <nav className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
            <Link href="/" className="text-sm font-semibold tracking-tight text-ink">
              Tendies
            </Link>
            <div className="w-full max-w-xs">
              <TickerSearch />
            </div>
          </nav>
        </div>
        <div className="flex-1">{children}</div>
        <footer className="border-t border-line">
          <div className="mx-auto max-w-6xl space-y-1 px-4 py-6 text-xs text-muted sm:px-6">
            <p className="font-medium text-body">For research purposes only. Not investment advice.</p>
            <p>Financials and filings: SEC EDGAR. End-of-day prices: Marketstack. Charts: TradingView Lightweight Charts.</p>
          </div>
        </footer>
      </body>
    </html>
  );
}
