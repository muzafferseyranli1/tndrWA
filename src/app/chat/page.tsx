"use client";

import { useCallback, useEffect, useState } from "react";
import AppHeader from "@/components/AppHeader";
import ChatThread, { nameOf, when } from "@/components/ChatThread";
import { api } from "@/lib/api";
import type { ChatConversationDto } from "@shared/types";

const LIST_POLL_MS = 5000;

type Selected = { brandId: number; customerId: number; brandName: string };

const shortBrand = (name: string) => name.replace(/^Yerinde\s+/, "");

function BrandTag({ id, name }: { id: number; name: string }) {
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${id === 1 ? "bg-amber-100 text-amber-800" : "bg-sky-100 text-sky-800"}`}>{shortBrand(name)}</span>;
}

/** Tüm markaların yazışmaları tek listede. Telefonda önce liste, dokununca tam ekran konuşma. */
export default function ChatPage() {
  const [list, setList] = useState<ChatConversationDto[] | null>(null);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [error, setError] = useState("");

  const loadList = useCallback(async () => {
    try {
      setList(await api<ChatConversationDto[]>("/api/chat/conversations?brandId=all"));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadList();
    const t = setInterval(() => void loadList(), LIST_POLL_MS);
    return () => clearInterval(t);
  }, [loadList]);

  // Telefonun "geri" tuşu da konuşmadan listeye döndürsün
  useEffect(() => {
    const onPop = () => setSelected(null);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function open(c: ChatConversationDto) {
    if (!selected) window.history.pushState({ ...window.history.state, chat: true }, "");
    setSelected({ brandId: c.brandId, customerId: c.customerId, brandName: c.brandName });
  }

  const unreadTotal = (list ?? []).reduce((sum, c) => sum + c.unread, 0);
  useEffect(() => {
    document.title = unreadTotal > 0 ? `(${unreadTotal}) Yazışma · yrndWA` : "Yazışma · yrndWA";
  }, [unreadTotal]);

  const isOpen = (c: ChatConversationDto) => selected?.brandId === c.brandId && selected.customerId === c.customerId;

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl px-4 py-6">
        <h1 className="mb-4 text-2xl font-semibold">Yazışma</h1>
        {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="grid min-h-[28rem] items-start gap-4 md:grid-cols-[18rem_1fr] md:items-stretch">
          <aside className="min-w-0 rounded-xl border border-slate-200 bg-white md:max-h-[36rem] md:overflow-y-auto">
            {!list && !error && <p className="p-4 text-sm text-slate-500">Yükleniyor…</p>}
            {list && list.length === 0 && <p className="p-4 text-sm text-slate-500">Henüz yazışma yok. Müşteriler yazınca burada görünür.</p>}
            <ul className="divide-y divide-slate-100">
              {list?.map((c) => (
                <li key={`${c.brandId}-${c.customerId}`}>
                  <button onClick={() => open(c)} className={`block w-full px-4 py-3 text-left hover:bg-slate-50 ${isOpen(c) ? "bg-slate-50" : ""}`}>
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-medium">{nameOf(c)}</span>
                      <BrandTag id={c.brandId} name={c.brandName} />
                      {c.unread > 0 && <span className="rounded-full bg-red-500 px-2 py-0.5 text-xs font-medium text-white">{c.unread}</span>}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-slate-500">
                      <span className="min-w-0 flex-1 truncate">{c.lastDirection === "OUT" ? "Siz: " : ""}{c.lastBody}</span>
                      <span>{when(c.lastAt)}</span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </aside>

          <section
            className={`min-w-0 flex-col bg-white [--chat-max:none] md:static md:z-auto md:flex md:h-auto md:rounded-xl md:border md:border-slate-200 md:[--chat-max:28rem] ${
              selected ? "fixed inset-x-0 top-0 z-40 flex h-dvh" : "hidden"
            }`}
          >
            {!selected && <p className="p-6 text-sm text-slate-500">Soldan bir konuşma seçin.</p>}
            {selected && (
              <>
                <div className="flex items-center gap-3 border-b border-slate-200 px-3 py-2">
                  <button type="button" onClick={() => window.history.back()} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium md:hidden">
                    ← Geri
                  </button>
                  <BrandTag id={selected.brandId} name={selected.brandName} />
                  <span className="truncate text-xs text-slate-500">Yanıt {selected.brandName} adına gider</span>
                </div>
                <ChatThread key={`${selected.brandId}-${selected.customerId}`} brandId={selected.brandId} customerId={selected.customerId} maxHeight="var(--chat-max)" onChanged={() => void loadList()} />
              </>
            )}
          </section>
        </div>
      </main>
    </>
  );
}
