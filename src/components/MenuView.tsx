"use client";

import { useEffect, useState } from "react";
import type { PublicMenuDto } from "@shared/types";

// Renkler basılı menüden: koyu yeşil zemin, altın/turuncu başlıklar, krem yazılar
const BG = "bg-[#1f4a3b]";
const CARD = "bg-[#285746]";
const GOLD = "text-[#eaa84f]";
const CREAM = "text-[#f4ecd8]";
const MUTED = "text-[#cfc6ad]";

const price = (kurus: number) => `${kurus % 100 === 0 ? String(kurus / 100) : (kurus / 100).toFixed(2).replace(".", ",")} ₺`;
// Kahvaltı gibi üst grubu olan kategorilerde başlığın üstüne grup adı yazılır
const groupOf = (c: PublicMenuDto["categories"][number]) => c.group;

interface BrandLite {
  code: string;
  name: string;
}

/** Herkese açık klasik menü: tek sütun, kategori başlığına tıklayınca açılan akordiyon. Veri POS menüsünden gelir. */
export default function MenuView() {
  const [brands, setBrands] = useState<BrandLite[]>([]);
  const [code, setCode] = useState<string | null>(null);
  const [menu, setMenu] = useState<PublicMenuDto | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    fetch("/api/public/brands")
      .then(async (r) => {
        if (!r.ok) throw new Error();
        const list = (await r.json()) as BrandLite[];
        setBrands(list);
        const wanted = new URLSearchParams(window.location.search).get("m");
        setCode(list.find((b) => b.code === wanted)?.code ?? list[0]?.code ?? null);
      })
      .catch(() => setState("failed"));
  }, []);

  useEffect(() => {
    if (!code) return;
    setState("loading");
    fetch(`/api/public/menu/${encodeURIComponent(code)}`)
      .then(async (r) => {
        if (!r.ok) throw new Error();
        const m = (await r.json()) as PublicMenuDto;
        setMenu(m);
        setOpen(new Set(m.categories.slice(0, 1).map((c) => c.name)));
        setState("ready");
      })
      .catch(() => setState("failed"));
  }, [code]);

  const pick = (c: string) => {
    setCode(c);
    window.history.replaceState(null, "", `/menu?m=${encodeURIComponent(c)}`);
  };
  const toggle = (name: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <main className={`min-h-screen ${BG} ${CREAM}`}>
      <div className="mx-auto flex w-full max-w-xl flex-col gap-4 px-4 pb-10 pt-5">
        <a href="/giris" className={`text-base ${MUTED} hover:text-[#f4ecd8]`}>
          ← Giriş
        </a>

        <header className="text-center">
          <h1 className="text-4xl font-bold tracking-wide">Yerinde</h1>
          <p className={`mt-1 text-xl font-semibold uppercase tracking-widest ${GOLD}`}>{menu?.name?.replace(/^Yerinde\s*/i, "") ?? ""}</p>
        </header>

        {brands.length > 1 && (
          <div className="grid grid-cols-2 gap-2" role="tablist" aria-label="Marka">
            {brands.map((b) => (
              <button
                key={b.code}
                role="tab"
                aria-selected={code === b.code}
                onClick={() => pick(b.code)}
                className={`rounded-full border-2 px-3 py-2 text-lg font-semibold ${code === b.code ? "border-[#eaa84f] bg-[#eaa84f] text-[#1f4a3b]" : "border-[#eaa84f]/60 text-[#eaa84f]"}`}
              >
                {b.name}
              </button>
            ))}
          </div>
        )}

        {state === "loading" && <p className={`text-center ${MUTED}`}>Yükleniyor…</p>}
        {state === "failed" && <p className="text-center text-red-200">Menü şu anda yüklenemedi. Lütfen biraz sonra tekrar deneyin.</p>}
        {state === "ready" && menu && menu.categories.length === 0 && <p className={`text-center ${MUTED}`}>Menü çok yakında burada olacak.</p>}

        {state === "ready" && menu && (
          <div className="flex flex-col gap-3">
            {menu.categories.length > 1 && (
              <button
                onClick={() => setOpen(open.size === menu.categories.length ? new Set() : new Set(menu.categories.map((c) => c.name)))}
                className={`self-end text-base underline underline-offset-4 ${MUTED}`}
              >
                {open.size === menu.categories.length ? "Hepsini kapat" : "Hepsini aç"}
              </button>
            )}
            {menu.categories.map((c) => {
              const isOpen = open.has(c.name);
              return (
                <section key={`${c.group ?? ""}${c.name}`} className={`overflow-hidden rounded-2xl border border-[#eaa84f]/30 ${CARD}`}>
                  <button
                    onClick={() => toggle(c.name)}
                    aria-expanded={isOpen}
                    className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-xl font-bold uppercase tracking-wide ${GOLD}`}
                  >
                    <span className="flex flex-col">
                      {groupOf(c) && <span className={`text-xs font-medium normal-case tracking-normal ${MUTED}`}>{groupOf(c)}</span>}
                      <span>{c.name}</span>
                    </span>
                    <span className="flex items-center gap-2">
                      <span className={`text-sm font-medium normal-case ${MUTED}`}>{c.items.length}</span>
                      <span aria-hidden="true" className={`text-lg transition-transform ${isOpen ? "rotate-180" : ""}`}>
                        ▾
                      </span>
                    </span>
                  </button>
                  {isOpen && (
                    <ul className="flex flex-col gap-3 border-t border-[#eaa84f]/20 px-4 py-3">
                      {c.items.map((i) => (
                        <li key={i.name + i.variants.map((v) => v.label).join()}>
                          {i.variants.length === 1 && !i.variants[0].label ? (
                            <div className="flex items-end gap-2">
                              <span className="text-lg font-medium leading-tight">
                                {i.name}
                                {i.badge && <span className="ml-1.5 text-sm font-semibold italic text-[#ff8a6b]">{i.badge}</span>}
                              </span>
                              <span aria-hidden="true" className="mb-1 flex-1 border-b border-[#f4ecd8]/35" />
                              <span className="text-lg font-semibold leading-tight">{price(i.variants[0].priceKurus)}</span>
                            </div>
                          ) : (
                            <>
                              <p className="text-lg font-medium leading-tight">
                                {i.name}
                                {i.badge && <span className="ml-1.5 text-sm font-semibold italic text-[#ff8a6b]">{i.badge}</span>}
                              </p>
                              {i.variants.map((v) => (
                                <div key={v.label ?? v.priceKurus} className="flex items-end gap-2 pl-3">
                                  <span className={`text-base ${MUTED}`}>{v.label}</span>
                                  <span aria-hidden="true" className="mb-1 flex-1 border-b border-[#f4ecd8]/35" />
                                  <span className="text-base font-semibold">{price(v.priceKurus)}</span>
                                </div>
                              ))}
                            </>
                          )}
                          {i.description && <p className={`mt-0.5 text-[0.8rem] italic leading-snug ${MUTED}`}>({i.description})</p>}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
            {menu.notes.map((n) => (
              <p key={n} className={`text-center text-[0.8rem] italic leading-snug ${MUTED}`}>
                {n}
              </p>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
