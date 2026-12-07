"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const ITEMS = [
  { href: "/pos", label: "POS" },
  { href: "/whatsapp", label: "WhatsApp" },
  { href: "/brands", label: "Markalar" },
];

/** "Bağlantılar" bölümünün üç sayfası arasında geçiş. */
export default function ConnectionTabs() {
  const path = usePathname();
  return (
    <nav aria-label="Bağlantılar" className="mb-4 inline-flex rounded-lg border border-slate-200 bg-white p-1">
      {ITEMS.map((i) => (
        <Link key={i.href} href={i.href} aria-current={path === i.href ? "page" : undefined} className={`rounded-md px-3 py-1 text-sm ${path === i.href ? "bg-brand-500 font-medium text-white" : "text-slate-600 hover:bg-slate-50"}`}>
          {i.label}
        </Link>
      ))}
    </nav>
  );
}
