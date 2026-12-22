"use client";

import { Suspense, useEffect } from "react";
import { useParams, useSearchParams } from "next/navigation";
import OrderApp from "@/components/OrderApp";

/** WhatsApp web siparişi: bağlantıdaki imzalı anahtar (t) müşteriyi tanıtır */
function Page() {
  const { code } = useParams<{ code: string }>();
  const token = useSearchParams().get("t") ?? "";
  // Bağlantıdaki anahtar kişiye özeldir: arama motorları dizinlemesin, adres başka sitelere sızdırılmasın
  useEffect(() => {
    const add = (name: string, content: string) => {
      const m = document.createElement("meta");
      m.name = name;
      m.content = content;
      document.head.appendChild(m);
      return m;
    };
    const tags = [add("robots", "noindex,nofollow"), add("referrer", "no-referrer")];
    document.title = "Sipariş";
    return () => tags.forEach((t) => t.remove());
  }, []);
  return <OrderApp platform="web" brandCode={String(code ?? "").toLowerCase()} token={token} />;
}

export default function WebOrderPage() {
  return (
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  );
}
