"use client";

import { useParams } from "next/navigation";
import OrderApp from "@/components/OrderApp";

export default function MiniAppPage() {
  const { code } = useParams<{ code: string }>();
  return <OrderApp platform="telegram" brandCode={String(code ?? "").toLowerCase()} />;
}
