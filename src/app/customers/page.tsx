"use client";

import { useCallback, useEffect, useState } from "react";
import AppHeader from "@/components/AppHeader";
import SignupCard from "@/components/SignupCard";
import { api } from "@/lib/api";
import type { CustomerDto } from "@shared/types";

const PAGE = 50;

export default function CustomersPage() {
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{ total: number; items: CustomerDto[] } | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setData(await api<{ total: number; items: CustomerDto[] }>(`/api/customers?q=${encodeURIComponent(q)}&limit=${PAGE}&offset=${offset}`));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, [q, offset]);

  useEffect(() => {
    const t = setTimeout(() => void load(), q ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-4xl px-4 py-6">
        <h1 className="mb-1 text-2xl font-semibold">Müşteriler</h1>
        <p className="mb-6 text-sm text-slate-500">
          Müşteriler telefon numarasına göre kayıtlıdır ve tüm markalarda ortaktır. Kayıtlı adresi olan müşteriye sipariş sırasında adresi sorulur.
        </p>
        {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        <SignupCard />

        <input
          value={q}
          onChange={(e) => {
            setOffset(0);
            setQ(e.target.value);
          }}
          placeholder="Ad ya da telefon ara…"
          className="mb-3 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 outline-none focus:border-brand-500"
        />
        {!data && !error && <p className="text-slate-500">Yükleniyor…</p>}
        {data && (
          <>
            <p className="mb-2 text-sm text-slate-500">{data.total} müşteri</p>
            <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
              {data.items.map((c) => (
                <li key={c.id} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-medium">{c.name ?? "İsimsiz"}</span>
                    {c.phone && <span className="text-sm text-slate-600">+{c.phone}</span>}
                    <span className="ml-auto text-xs text-slate-500">
                      {c.orderCount} sipariş · {c.addressCount} adres
                    </span>
                  </div>
                  {c.lastAddress && <p className="mt-1 truncate text-sm text-slate-500">{c.lastAddress}</p>}
                </li>
              ))}
              {data.items.length === 0 && <li className="px-4 py-6 text-center text-sm text-slate-500">Kayıt bulunamadı.</li>}
            </ul>
            <div className="mt-3 flex items-center justify-between">
              <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} className="rounded-lg border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50 disabled:opacity-40">← Önceki</button>
              <span className="text-sm text-slate-500">
                {data.total === 0 ? 0 : offset + 1}-{Math.min(offset + PAGE, data.total)}
              </span>
              <button disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50 disabled:opacity-40">Sonraki →</button>
            </div>
          </>
        )}
      </main>
    </>
  );
}
