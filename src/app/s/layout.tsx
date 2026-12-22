import type { Metadata } from "next";

// Bağlantıdaki anahtar kişiye özeldir: arama motorları dizinlemesin, adres başka sitelere sızdırılmasın
export const metadata: Metadata = { title: "Sipariş", robots: { index: false, follow: false }, referrer: "no-referrer" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
