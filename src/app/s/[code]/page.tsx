"use client";

import { Suspense } from "react";
import { useParams, useSearchParams } from "next/navigation";
import OrderApp from "@/components/OrderApp";

/** WhatsApp web siparişi: bağlantıdaki imzalı anahtar (t) müşteriyi tanıtır */
function Page() {
  const { code } = useParams<{ code: string }>();
  const token = useSearchParams().get("t") ?? "";
  return <OrderApp platform="web" brandCode={String(code ?? "").toLowerCase()} token={token} />;
}

export default function WebOrderPage() {
  return (
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  );
}
