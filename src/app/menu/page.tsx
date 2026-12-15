import type { Metadata } from "next";
import { Dosis } from "next/font/google";
import MenuView from "@/components/MenuView";

// Basılı menüdeki yuvarlak, dar harfli yazı karakterine en yakın font (Türkçe karakterler için latin-ext)
const dosis = Dosis({ subsets: ["latin", "latin-ext"], weight: ["400", "500", "600", "700"], display: "swap" });

export const metadata: Metadata = {
  title: "Yerinde | Menü",
  robots: { index: false, follow: false },
};

export default function MenuPage() {
  return (
    <div className={dosis.className}>
      <MenuView />
    </div>
  );
}
