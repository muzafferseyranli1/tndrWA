"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatTRY } from "@shared/money";
import WebCheckout, { type CheckoutInfo } from "./WebCheckout";

/* ---- Sunucu sözleşmesi (server/services/telegram-app.ts AppMenu) ---- */
interface Choice { id: number; name: string; extraKurus: number }
interface Group { id: number; name: string; required: boolean; maxSelect: number; choices: Choice[] }
interface Variant { id: number; label: string | null; priceKurus: number; groupIds: number[] }
interface Product { key: string; name: string; description: string; image: string | null; variants: Variant[] }
interface Category { id: number; name: string; products: Product[] }
interface Menu {
  brand: { code: string; name: string };
  state: "open" | "pre" | "closed";
  stateText: string | null;
  minBasketKurus: number;
  discounts: { name: string; percent: number }[];
  groups: Record<number, Group>;
  categories: Category[];
  me: { needsPhone: boolean; name: string | null } | null;
  /** Yalnız WhatsApp web siparişinde: sohbete dönüş bağlantısı */
  waUrl?: string | null;
}

interface Line {
  id: string; // varyant + seçenekler
  productKey: string;
  productId: number;
  name: string;
  variantLabel: string | null;
  options: { groupId: number; choiceIds: number[] }[];
  optionText: string;
  unitKurus: number;
  qty: number;
}

interface TgWebApp {
  initData: string;
  ready(): void;
  expand(): void;
  close(): void;
  requestContact?(cb: (shared: boolean) => void): void;
  HapticFeedback?: { impactOccurred(s: string): void; notificationOccurred(s: string): void };
  MainButton?: unknown;
  disableVerticalSwipes?(): void;
  setHeaderColor?(c: string): void;
}
declare global {
  interface Window { Telegram?: { WebApp?: TgWebApp } }
}

const MAX_QTY = 20;
const FLY_COLOR = "#7c3aed"; // yemek fotoğraflarında bulunmayan canlı mor
const ORANGE = "#f97316"; // yüzen sepet ve vurgu rengi
const NAVY = "#0d1b3e"; // kart altlığı ve üst çubuk

/** Aramada Türkçe harf ve büyük/küçük harf farkını yok say */
const fold = (s: string) =>
  s.toLocaleLowerCase("tr").replace(/ı/g, "i").normalize("NFD").replace(/[\u0300-\u036f]/g, "");

const lineKey = (productId: number, options: { groupId: number; choiceIds: number[] }[]) =>
  `${productId}|${options.filter((o) => o.choiceIds.length).map((o) => `${o.groupId}:${[...o.choiceIds].sort((a, b) => a - b).join(",")}`).sort().join(";")}`;

const newRequestId = () => {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
};

function haptic(kind: "light" | "success" | "error") {
  try {
    const h = window.Telegram?.WebApp?.HapticFeedback;
    if (!h) return;
    if (kind === "light") h.impactOccurred("light");
    else h.notificationOccurred(kind);
  } catch { /* titreşim yoksa sorun değil */ }
}

/** Büyük başlayıp sepete doğru uçarken küçülen daire */
function fly(from: DOMRect, to: DOMRect | null, onDone: () => void) {
  if (!to || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    onDone();
    return;
  }
  const size = Math.max(40, Math.min(72, Math.min(from.width, from.height) || 56));
  const el = document.createElement("div");
  Object.assign(el.style, {
    position: "fixed", left: "0", top: "0", width: `${size}px`, height: `${size}px`, borderRadius: "50%",
    background: FLY_COLOR, border: "3px solid #fff", boxShadow: `0 4px 18px ${FLY_COLOR}99`, zIndex: "9999", pointerEvents: "none", willChange: "transform, opacity",
  });
  document.body.appendChild(el);
  const sx = from.left + from.width / 2 - size / 2;
  const sy = from.top + from.height / 2 - size / 2;
  const ex = to.left + to.width / 2 - size / 2;
  const ey = to.top + to.height / 2 - size / 2;
  const mx = sx + (ex - sx) * 0.55;
  const my = Math.min(sy, ey) - 50; // hafif yay
  const anim = el.animate(
    [
      { transform: `translate(${sx}px, ${sy}px) scale(1)`, opacity: 0.95 },
      { transform: `translate(${mx}px, ${my}px) scale(0.55)`, opacity: 1, offset: 0.5 },
      { transform: `translate(${ex}px, ${ey}px) scale(0.12)`, opacity: 0.9 },
    ],
    { duration: 650, easing: "cubic-bezier(.4,0,.2,1)", fill: "forwards" },
  );
  const end = () => { el.remove(); onDone(); };
  anim.onfinish = end;
  anim.oncancel = end;
}

/**
 * Sipariş sayfası: Telegram Mini App (platform="telegram", kimlik Telegram imzası) ve WhatsApp web siparişi
 * (platform="web", kimlik sohbette gönderilen imzalı bağlantı) aynı arayüzü kullanır.
 */
export default function OrderApp({ platform, brandCode, token }: { platform: "telegram" | "web"; brandCode: string; token?: string }) {
  const isWeb = platform === "web";

  const [menu, setMenu] = useState<Menu | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cart, setCart] = useState<Line[]>([]);
  const [sheet, setSheet] = useState<Product | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  /** Web siparişi: sepet gönderildi, ödeme/adres sayfasında; "chat": açık siparişe ekleme sorusu WhatsApp'ta sürüyor */
  const [checkout, setCheckout] = useState<CheckoutInfo | null>(null);
  const [doneVia, setDoneVia] = useState<"chat" | "web">("chat");
  const [bump, setBump] = useState(0);
  const [tgReady, setTgReady] = useState(false);
  const [cat, setCat] = useState<number | "all">("all");
  const [query, setQuery] = useState("");
  const [catSheet, setCatSheet] = useState(false);

  const cartTarget = useRef<HTMLButtonElement | null>(null);
  const requestId = useRef(newRequestId());
  const storageKey = `${isWeb ? "wo" : "tg"}-cart:${brandCode}`;

  /* Telegram betiği */
  useEffect(() => {
    if (isWeb) { setTgReady(true); return; }
    const init = () => {
      try { window.Telegram?.WebApp?.ready(); window.Telegram?.WebApp?.expand(); } catch { /* */ }
      // Yüzen sepeti sürüklerken Telegram penceresi aşağı kaydırılıp kapanmasın; üst çubuk lacivert
      try { window.Telegram?.WebApp?.disableVerticalSwipes?.(); } catch { /* eski sürüm */ }
      try { window.Telegram?.WebApp?.setHeaderColor?.(NAVY); } catch { /* eski sürüm */ }
      setTgReady(true);
    };
    if (window.Telegram?.WebApp) { init(); return; }
    const s = document.createElement("script");
    s.src = "https://telegram.org/js/telegram-web-app.js";
    s.onload = init;
    s.onerror = init;
    document.head.appendChild(s);
  }, [isWeb]);

  const loadMenu = useCallback(async () => {
    if (isWeb) {
      const res = await fetch(`/api/wo/menu?brand=${encodeURIComponent(brandCode)}`, { headers: { "x-order-token": token ?? "" }, cache: "no-store" });
      if (!res.ok) {
        const b = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(b.error ?? "Menü yüklenemedi.");
      }
      return (await res.json()) as Menu;
    }
    const initData = window.Telegram?.WebApp?.initData ?? "";
    const res = await fetch(`/api/tg/menu?brand=${encodeURIComponent(brandCode)}`, { headers: initData ? { "x-telegram-init-data": initData } : {}, cache: "no-store" });
    if (!res.ok) throw new Error(res.status === 404 ? "Bu marka için Telegram menüsü açık değil." : "Menü yüklenemedi.");
    return (await res.json()) as Menu;
  }, [brandCode, isWeb, token]);

  useEffect(() => {
    if (!tgReady) return;
    loadMenu().then(setMenu).catch((e: Error) => setLoadError(e.message));
  }, [tgReady, loadMenu]);

  /* Sepeti oturum boyunca sakla (Mini App kapanıp açılırsa kaybolmasın) */
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (raw) setCart(JSON.parse(raw) as Line[]);
    } catch { /* */ }
  }, [storageKey]);
  useEffect(() => {
    try { sessionStorage.setItem(storageKey, JSON.stringify(cart)); } catch { /* */ }
  }, [cart, storageKey]);

  /* Menü yenilenince menüde olmayan (kalkmış) satırları ayıkla */
  useEffect(() => {
    if (!menu) return;
    const ids = new Set(menu.categories.flatMap((c) => c.products.flatMap((p) => p.variants.map((v) => v.id))));
    setCart((c) => (c.every((l) => ids.has(l.productId)) ? c : c.filter((l) => ids.has(l.productId))));
  }, [menu]);

  const changeCart = (fn: (c: Line[]) => Line[]) => {
    setCart(fn);
    requestId.current = newRequestId(); // sepet değişti: yeni sipariş denemesi
    setError(null);
  };

  const totalQty = cart.reduce((n, l) => n + l.qty, 0);
  const totalKurus = cart.reduce((n, l) => n + l.qty * l.unitKurus, 0);
  const closed = menu?.state === "closed";

  const addLine = (line: Omit<Line, "qty">, qty: number, from: DOMRect | null) => {
    haptic("light");
    const apply = () => {
      changeCart((c) => {
        const i = c.findIndex((l) => l.id === line.id);
        if (i >= 0) return c.map((l, j) => (j === i ? { ...l, qty: Math.min(MAX_QTY, l.qty + qty) } : l));
        return [...c, { ...line, qty }];
      });
      setBump((b) => b + 1);
    };
    if (from) fly(from, cartTarget.current?.getBoundingClientRect() ?? null, apply);
    else apply();
  };

  const setQty = (id: string, qty: number) => changeCart((c) => (qty <= 0 ? c.filter((l) => l.id !== id) : c.map((l) => (l.id === id ? { ...l, qty: Math.min(MAX_QTY, qty) } : l))));

  const qtyOfProduct = (p: Product) => cart.filter((l) => l.productKey === p.key).reduce((n, l) => n + l.qty, 0);

  /* Tek porsiyon + seçeneksiz ürün: doğrudan ekle/çıkar */
  const simpleLine = (p: Product): Omit<Line, "qty"> | null => {
    const v = p.variants[0];
    if (p.variants.length !== 1 || v.groupIds.length) return null;
    return { id: lineKey(v.id, []), productKey: p.key, productId: v.id, name: p.name, variantLabel: v.label, options: [], optionText: "", unitKurus: v.priceKurus };
  };

  const submit = async () => {
    if (!menu || busy || !cart.length) return;
    setBusy(true);
    setError(null);
    const initData = window.Telegram?.WebApp?.initData ?? "";
    if (!isWeb && !initData) {
      setError("Sipariş vermek için bu sayfayı Telegram'daki botun menü düğmesinden açın.");
      setBusy(false);
      return;
    }
    const send = async () => {
      const res = await fetch(isWeb ? "/api/wo/order" : "/api/tg/order", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          brand: brandCode,
          ...(isWeb ? { token } : { initData }),
          requestId: requestId.current,
          note: note.trim() || undefined,
          items: cart.map((l) => ({ productId: l.productId, quantity: l.qty, options: l.options })),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string; error?: string; checkout?: CheckoutInfo; chat?: boolean };
      return { res, body };
    };
    try {
      let { res, body } = await send();
      if (!isWeb && res.status === 409 && body.code === "phone" && window.Telegram?.WebApp?.requestContact) {
        // Telefon yoksa Telegram'ın paylaşım penceresi açılır; numara bota gelince kayıt birleşir
        const shared = await new Promise<boolean>((resolve) => window.Telegram!.WebApp!.requestContact!((s) => resolve(!!s)));
        if (shared) {
          for (let i = 0; i < 10; i++) {
            await new Promise((r) => setTimeout(r, 1200));
            const m = await loadMenu().catch(() => null);
            if (m && m.me && !m.me.needsPhone) break;
          }
          ({ res, body } = await send());
        }
      }
      if (res.ok && body.ok && body.checkout) {
        setCheckout(body.checkout); // sepet korunur: müşteri geri dönüp değiştirebilir (yeni sepet eski taslağı iptal eder)
        setCartOpen(false);
        window.scrollTo(0, 0);
        return;
      }
      if (res.ok && body.ok) {
        haptic("success");
        setDoneVia("chat");
        setDone(true);
        setCart([]);
        try { sessionStorage.removeItem(storageKey); } catch { /* */ }
        if (!isWeb) setTimeout(() => { try { window.Telegram?.WebApp?.close(); } catch { /* */ } }, 1600);
        return;
      }
      haptic("error");
      if (body.code === "phone") setError("Siparişi alabilmemiz için sohbetteki düğmeyle telefon numaranızı paylaşın, sonra tekrar deneyin.");
      else if (body.code === "closed") setError("Şu an sipariş alınmıyor. Ayrıntı sohbete yazıldı.");
      else if (body.code === "minBasket") setError("Sepet tutarı minimum tutarın altında. Ayrıntı sohbete yazıldı.");
      else setError(body.error ?? "Sipariş gönderilemedi. Lütfen tekrar deneyin.");
    } catch {
      haptic("error");
      setError("Bağlantı kurulamadı. Lütfen tekrar deneyin.");
    } finally {
      setBusy(false);
    }
  };

  const chipRefs = useRef<Record<string, HTMLElement | null>>({});
  const pickCat = (c: number | "all") => {
    setCat(c);
    setCatSheet(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
    setTimeout(() => chipRefs.current[String(c)]?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" }), 50);
  };

  if (loadError) return <Shell><p className="p-6 text-center text-sm">{loadError}</p></Shell>;
  if (!menu) return <Shell><p className="p-6 text-center text-sm opacity-70">Menü yükleniyor…</p></Shell>;

  if (done)
    return (
      <Shell>
        <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-full text-3xl text-white" style={{ background: ORANGE }}>✓</div>
          <p className="text-lg font-semibold">{doneVia === "web" ? "Siparişiniz onaylandı" : "Siparişiniz alındı"}</p>
          <p className="text-sm opacity-70">{doneVia === "web" ? `Siparişinizin özetini ${isWeb ? "WhatsApp'tan" : "sohbete"} gönderdik. Hazırlanmaya başlayınca haber vereceğiz.` : "Ödeme ve adres adımlarına sohbetten devam edeceğiz."}</p>
          {isWeb ? (
            <a className="mt-2 rounded-xl px-5 py-2.5 text-sm font-medium" style={{ background: "var(--btn)", color: "var(--btn-text)" }} href={menu.waUrl ?? "https://wa.me/"}>WhatsApp&apos;a dön</a>
          ) : (
            <button className="mt-2 rounded-xl px-5 py-2.5 text-sm font-medium" style={{ background: "var(--btn)", color: "var(--btn-text)" }} onClick={() => window.Telegram?.WebApp?.close()}>Sohbete dön</button>
          )}
        </div>
      </Shell>
    );

  if (checkout)
    return (
      <Shell>
        <WebCheckout
          brandCode={brandCode}
          apiBase={isWeb ? "/api/wo" : "/api/tg"}
          auth={isWeb ? { token: token ?? "" } : { initData: window.Telegram?.WebApp?.initData ?? "" }}
          info={checkout}
          lines={cart.map((l) => ({ name: l.variantLabel ? `${l.name} (${l.variantLabel})` : l.name, qty: l.qty, totalKurus: l.qty * l.unitKurus }))}
          onBack={() => { setCheckout(null); requestId.current = newRequestId(); }}
          onDone={() => {
            setCheckout(null);
            setDoneVia("web");
            setDone(true);
            setCart([]);
            try { sessionStorage.removeItem(storageKey); } catch { /* */ }
            haptic("success");
            if (!isWeb) setTimeout(() => { try { window.Telegram?.WebApp?.close(); } catch { /* */ } }, 2200);
          }}
        />
      </Shell>
    );

  const q = fold(query.trim());
  const visible = menu.categories
    .filter((c) => q || cat === "all" || c.id === cat)
    .map((c) => ({ ...c, products: q ? c.products.filter((p) => fold(`${p.name} ${p.description}`).includes(q)) : c.products }))
    .filter((c) => c.products.length);
  const showHeads = !q && cat === "all";

  return (
    <Shell>
      <header className="px-4 pb-3 pt-3 text-white" style={{ background: NAVY }}>
        <h1 className="text-lg font-bold">{menu.brand.name} · Yeni Sipariş</h1>
      </header>
      {menu.state !== "open" && menu.stateText && (
        <p className={`mx-4 mt-3 rounded-xl px-3 py-2 text-sm ${menu.state === "closed" ? "bg-red-500/15 text-red-600" : "bg-amber-500/15 text-amber-700"}`}>{menu.stateText}</p>
      )}

      <div className="px-4 pt-3">
        <label className="flex items-center gap-2 rounded-2xl border px-3.5 py-2.5" style={{ borderColor: "var(--line)", background: "var(--bg)" }}>
          <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0 opacity-70" fill="currentColor" aria-hidden><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z" /></svg>
          <input
            className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:opacity-50"
            placeholder="Ürün ara"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            enterKeyHint="search"
          />
          {query && <button className="px-1 text-lg leading-none opacity-60" onClick={() => setQuery("")} aria-label="Aramayı temizle">×</button>}
        </label>
      </div>

      <nav className="sticky top-0 z-20 flex items-center gap-2 overflow-x-auto px-4 py-2.5 [scrollbar-width:none]" style={{ background: "var(--bg)" }}>
        <button className="flex h-10 w-10 shrink-0 items-center justify-center" onClick={() => setCatSheet(true)} aria-label="Kategoriler">
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="currentColor" aria-hidden><path d="M3 18h18v-2H3v2zm0-5h18v-2H3v2zm0-7v2h18V6H3z" /></svg>
        </button>
        {[{ id: "all" as const, name: "Tümü" }, ...menu.categories].map((c) => {
          const on = cat === c.id && !q;
          return (
            <button
              key={c.id}
              ref={(el) => { chipRefs.current[String(c.id)] = el; }}
              className="flex shrink-0 items-center gap-1.5 rounded-xl border px-3.5 py-2 text-sm font-semibold"
              style={on ? { background: "#fde8da", borderColor: "#fde8da", color: NAVY } : { borderColor: "var(--line)" }}
              onClick={() => { setQuery(""); pickCat(c.id); }}
            >
              {on && <span style={{ color: NAVY }}>✓</span>}
              {c.name}
            </button>
          );
        })}
      </nav>

      <main className="pb-28">
        {visible.length === 0 && <p className="px-6 py-12 text-center text-sm opacity-60">{q ? "Aramanıza uyan ürün yok." : "Bu kategoride ürün yok."}</p>}
        {visible.map((c) => (
          <section key={c.id} className="px-4 pt-2">
            {showHeads && <h2 className="mb-2 mt-2 text-base font-semibold">{c.name}</h2>}
            <div className="grid grid-cols-2 gap-3 pb-2">
              {c.products.map((p) => {
                const qty = qtyOfProduct(p);
                const simple = simpleLine(p);
                const min = Math.min(...p.variants.map((v) => v.priceKurus));
                const many = new Set(p.variants.map((v) => v.priceKurus)).size > 1;
                const tap = (e: React.MouseEvent<HTMLElement>) => {
                  if (closed) return;
                  if (simple) addLine(simple, 1, (e.currentTarget.closest("[data-card]") as HTMLElement | null)?.querySelector("[data-img]")?.getBoundingClientRect() ?? null);
                  else setSheet(p);
                };
                return (
                  <div key={p.key} data-card className={`relative flex flex-col overflow-hidden rounded-2xl shadow-sm ${closed ? "opacity-60" : ""}`} style={{ background: NAVY }}>
                    <button className="block text-left" onClick={tap} disabled={closed} aria-label={`${p.name} ekle`}>
                      <div className="relative aspect-square w-full bg-white" data-img>
                        {p.image ? <img src={p.image} alt="" loading="lazy" className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center text-4xl opacity-40">🍽</div>}
                      </div>
                      <div className="flex h-[78px] flex-col justify-center px-3 text-white">
                        <div className="line-clamp-2 text-[15px] font-medium leading-[1.15]">{p.name}</div>
                        <div className="mt-0.5 text-[15px] font-bold">{formatTRY(min).replace(",00 TL", " TL")}{many ? "’den" : ""}</div>
                      </div>
                    </button>
                    {/* Adet rozeti ile ekle işareti aynı yeri kaplar: kart kaymaz */}
                    {qty > 0 ? (
                      <span className="pointer-events-none absolute right-2 top-2 flex h-7 min-w-7 items-center justify-center rounded-full border-2 border-white px-1.5 text-xs font-bold text-white" style={{ background: ORANGE }}>{qty}</span>
                    ) : (
                      !closed && <span className="pointer-events-none absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full border-2 border-white text-lg font-bold leading-none text-white" style={{ background: ORANGE }}>+</span>
                    )}
                    {simple && qty > 0 && (
                      <button
                        className="absolute left-2 top-2 flex h-7 w-7 items-center justify-center rounded-full border-2 text-lg font-bold leading-none shadow"
                        style={{ background: "#fff", color: NAVY, borderColor: "#fff" }}
                        onClick={() => setQty(simple.id, qty - 1)}
                        aria-label="Bir azalt"
                      >−</button>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </main>

      {/* Yüzen sepet: sağ kenarda parmakla yukarı/aşağı sürüklenir, dokununca sepet açılır (uçan dairenin hedefi) */}
      {!cartOpen && !sheet && !catSheet && <FloatingCart count={totalQty} bump={bump} btnRef={cartTarget} onOpen={() => setCartOpen(true)} />}

      {catSheet && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/50" onClick={() => setCatSheet(false)}>
          <div className="fc-sheet max-h-[80vh] overflow-y-auto rounded-t-3xl pb-4" style={{ background: "var(--bg)" }} onClick={(e) => e.stopPropagation()}>
            <div className="mx-auto mb-2 mt-3 h-1.5 w-12 rounded-full bg-black/15" />
            <h2 className="px-5 pb-2 pt-2 text-lg font-bold">Kategoriler</h2>
            {[{ id: "all" as const, name: "Tümü", n: 0 }, ...menu.categories.map((c) => ({ id: c.id, name: c.name, n: c.products.length }))].map((c) => (
              <button key={c.id} className="flex w-full items-center gap-4 px-5 py-3.5 text-left" onClick={() => { setQuery(""); pickCat(c.id); }}>
                <span className="flex h-7 w-7 shrink-0 items-center justify-center">
                  {c.id === "all" ? (
                    <svg viewBox="0 0 24 24" className="h-6 w-6" fill="currentColor" aria-hidden><path d="M4 4h4v4H4zm6 0h4v4h-4zm6 0h4v4h-4zM4 10h4v4H4zm6 0h4v4h-4zm6 0h4v4h-4zM4 16h4v4H4zm6 0h4v4h-4zm6 0h4v4h-4z" /></svg>
                  ) : (
                    <svg viewBox="0 0 24 24" className="h-6 w-6" fill="currentColor" aria-hidden><path d="M8.1 13.34l2.83-2.83L3.91 3.5a4.008 4.008 0 0 0 0 5.66l4.19 4.18zm6.78-1.81c1.53.71 3.68.21 5.27-1.38 1.91-1.91 2.28-4.65.81-6.12-1.46-1.46-4.2-1.1-6.12.81-1.59 1.59-2.09 3.74-1.38 5.27L3.7 19.87l1.41 1.41L12 14.41l6.88 6.88 1.41-1.41L13.41 13l1.47-1.47z" /></svg>
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[16px]">{c.name}</span>
                  {c.id !== "all" && <span className="block text-sm opacity-60">{c.n} ürün</span>}
                </span>
                {cat === c.id && <span className="text-xl font-bold" style={{ color: ORANGE }}>✓</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {sheet && (
        <OptionSheet
          product={sheet}
          menu={menu}
          closed={closed}
          onClose={() => setSheet(null)}
          onAdd={(line, qty, from) => { setSheet(null); setTimeout(() => addLine(line, qty, from), 60); }}
        />
      )}

      {cartOpen && (
        <div className="fixed inset-0 z-40 flex flex-col" style={{ background: "var(--bg)" }}>
          <div className="flex items-center justify-between px-4 py-3">
            <h2 className="text-lg font-bold">Sepetiniz</h2>
            <button className="rounded-full px-3 py-1 text-sm" style={{ background: "var(--sec)" }} onClick={() => setCartOpen(false)}>Kapat</button>
          </div>
          <div className="flex-1 overflow-y-auto px-4">
            {cart.length === 0 && <p className="py-10 text-center text-sm opacity-60">Sepetiniz boş.</p>}
            {cart.map((l) => (
              <div key={l.id} className="flex items-center justify-between gap-3 border-b border-black/10 py-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium">{l.name}{l.variantLabel ? ` (${l.variantLabel})` : ""}</div>
                  {l.optionText && <div className="text-xs opacity-60">{l.optionText}</div>}
                  <div className="mt-0.5 text-sm font-semibold">{formatTRY(l.unitKurus * l.qty).replace(",00 TL", " TL")}</div>
                </div>
                <Stepper qty={l.qty} onChange={(q) => setQty(l.id, q)} />
              </div>
            ))}
            <label className="mt-4 block text-sm font-medium">Sipariş notu</label>
            <textarea
              className="mt-1 w-full rounded-xl p-3 text-sm outline-none"
              style={{ background: "var(--sec)" }}
              rows={2}
              maxLength={400}
              placeholder="Örn. acısız olsun"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            {menu.discounts.length > 0 && (
              <p className="mt-3 rounded-xl bg-emerald-500/15 px-3 py-2 text-xs text-emerald-700">
                {menu.discounts.map((d) => `${d.name} ile ödemede %${d.percent} indirim`).join(" · ")} (ödeme adımında uygulanır)
              </p>
            )}
            {menu.minBasketKurus > 0 && totalKurus < menu.minBasketKurus && (
              <p className="mt-3 rounded-xl bg-amber-500/15 px-3 py-2 text-xs text-amber-700">Minimum sepet tutarı {formatTRY(menu.minBasketKurus).replace(",00 TL", " TL")}.</p>
            )}
            {error && <p className="mt-3 rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-600">{error}</p>}
            <div className="h-28" />
          </div>
          <div className="p-3" style={{ background: "var(--bg)" }}>
            <button
              className="flex w-full items-center justify-between rounded-2xl px-4 py-3.5 font-semibold disabled:opacity-50"
              style={{ background: "var(--btn)", color: "var(--btn-text)" }}
              disabled={busy || !cart.length || closed}
              onClick={submit}
            >
              <span>{busy ? "Gönderiliyor…" : "Devam: adres ve ödeme"}</span>
              <span>{formatTRY(totalKurus).replace(",00 TL", " TL")}</span>
            </button>
          </div>
        </div>
      )}
    </Shell>
  );
}

/**
 * Yüzen turuncu sepet: sağ kenarda durur, parmakla yukarı/aşağı yumuşakça sürüklenir (konum oturum boyunca
 * hatırlanır), ara ara etrafından dalga yayar ve olduğu yerde hafifçe kıpırdar. Dokununca sepeti açar.
 */
function FloatingCart({ count, bump, btnRef, onOpen }: { count: number; bump: number; btnRef: React.MutableRefObject<HTMLButtonElement | null>; onOpen: () => void }) {
  const SIZE = 64;
  const KEY = "fc-top";
  const wrap = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  const pos = useRef({ cur: 0, target: 0, raf: 0 });
  const drag = useRef<{ id: number; y0: number; top0: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);

  const bounds = () => ({ min: 64, max: Math.max(64, window.innerHeight - SIZE - 24) });
  const clamp = (t: number) => { const b = bounds(); return Math.max(b.min, Math.min(b.max, t)); };
  const paint = (t: number) => { if (wrap.current) wrap.current.style.transform = `translate3d(0, ${t}px, 0)`; };

  /* Parmağı biraz geriden izleyen yumuşak hareket */
  const animate = () => {
    const p = pos.current;
    p.cur += (p.target - p.cur) * 0.35;
    if (Math.abs(p.target - p.cur) < 0.4) p.cur = p.target;
    paint(p.cur);
    p.raf = p.cur === p.target ? 0 : requestAnimationFrame(animate);
  };
  const moveTo = (t: number) => {
    pos.current.target = clamp(t);
    if (!pos.current.raf) pos.current.raf = requestAnimationFrame(animate);
  };

  useEffect(() => {
    let frac = NaN;
    try { frac = parseFloat(sessionStorage.getItem(KEY) ?? ""); } catch { /* */ }
    const start = clamp((Number.isFinite(frac) ? frac : 0.62) * window.innerHeight);
    pos.current.cur = pos.current.target = start;
    paint(start);
    setReady(true);
    const onResize = () => { pos.current.cur = pos.current.target = clamp(pos.current.target); paint(pos.current.cur); };
    window.addEventListener("resize", onResize);
    const p = pos.current;
    return () => { window.removeEventListener("resize", onResize); if (p.raf) cancelAnimationFrame(p.raf); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const end = () => {
    const d = drag.current;
    drag.current = null;
    wrap.current?.classList.remove("fc-dragging");
    if (d?.moved) {
      suppressClick.current = true;
      try { sessionStorage.setItem(KEY, String(pos.current.target / window.innerHeight)); } catch { /* */ }
    }
  };

  return (
    <div
      ref={wrap}
      className="fc-wrap fixed right-3 top-0 z-30"
      style={{ width: SIZE, height: SIZE, visibility: ready ? "visible" : "hidden" }}
    >
      <span className="fc-ring" />
      <span className="fc-ring fc-ring2" />
      <button
        ref={btnRef}
        className="fc-btn relative flex h-full w-full select-none items-center justify-center rounded-full text-white"
        style={{ background: ORANGE, touchAction: "none", boxShadow: "0 6px 20px rgba(249,115,22,.45), 0 2px 6px rgba(0,0,0,.25)" }}
        aria-label={count ? `Sepet, ${count} ürün` : "Sepet"}
        onPointerDown={(e) => {
          drag.current = { id: e.pointerId, y0: e.clientY, top0: pos.current.target, moved: false };
          try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* */ }
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || d.id !== e.pointerId) return;
          const dy = e.clientY - d.y0;
          if (!d.moved && Math.abs(dy) > 6) { d.moved = true; wrap.current?.classList.add("fc-dragging"); }
          if (d.moved) moveTo(d.top0 + dy);
        }}
        onPointerUp={end}
        onPointerCancel={end}
        onClick={() => {
          if (suppressClick.current) { suppressClick.current = false; return; }
          onOpen();
        }}
      >
        <span key={bump} className={bump ? "tg-bump flex" : "flex"}>
          <svg viewBox="0 0 24 24" className="h-8 w-8" fill="currentColor" aria-hidden>
            <path d="M7 18c-1.1 0-1.99.9-1.99 2S5.9 22 7 22s2-.9 2-2-.9-2-2-2zM1 2v2h2l3.6 7.59-1.35 2.45c-.16.28-.25.61-.25.96 0 1.1.9 2 2 2h12v-2H7.42c-.14 0-.25-.11-.25-.25l.03-.12.9-1.63h7.45c.75 0 1.41-.41 1.75-1.03l3.58-6.49A1.003 1.003 0 0 0 20 4H5.21l-.94-2H1zm16 16c-1.1 0-1.99.9-1.99 2s.89 2 1.99 2 2-.9 2-2-.9-2-2-2z" />
          </svg>
        </span>
        {count > 0 && (
          <span key={`b${bump}`} className="tg-bump absolute -right-1 -top-1 flex h-7 min-w-7 items-center justify-center rounded-full border-2 border-white bg-red-600 px-1.5 text-sm font-bold text-white">{count}</span>
        )}
      </button>
    </div>
  );
}

function Stepper({ qty, onChange }: { qty: number; onChange: (q: number) => void }) {
  return (
    <div className="flex h-9 w-[92px] shrink-0 items-center justify-between rounded-full px-1" style={{ background: "var(--sec)" }}>
      <button className="h-8 w-8 text-lg leading-none" onClick={() => onChange(qty - 1)} aria-label="Azalt">−</button>
      <span className="text-sm font-semibold">{qty}</span>
      <button className="h-8 w-8 text-lg leading-none" onClick={() => onChange(qty + 1)} aria-label="Artır">+</button>
    </div>
  );
}

function OptionSheet({
  product, menu, closed, onClose, onAdd,
}: {
  product: Product;
  menu: Menu;
  closed: boolean;
  onClose: () => void;
  onAdd: (line: Omit<Line, "qty">, qty: number, from: DOMRect | null) => void;
}) {
  const [variantId, setVariantId] = useState(product.variants[0].id);
  const [picked, setPicked] = useState<Record<number, number[]>>({});
  const [qty, setQty] = useState(1);
  const addBtn = useRef<HTMLButtonElement | null>(null);

  const variant = product.variants.find((v) => v.id === variantId) ?? product.variants[0];
  const groups = variant.groupIds.map((id) => menu.groups[id]).filter(Boolean);

  const toggle = (g: Group, c: Choice) =>
    setPicked((p) => {
      const cur = p[g.id] ?? [];
      if (cur.includes(c.id)) return { ...p, [g.id]: cur.filter((x) => x !== c.id) };
      if (g.maxSelect <= 1) return { ...p, [g.id]: [c.id] };
      if (cur.length >= g.maxSelect) return p;
      return { ...p, [g.id]: [...cur, c.id] };
    });

  const extra = groups.reduce((n, g) => n + (picked[g.id] ?? []).reduce((m, id) => m + (g.choices.find((c) => c.id === id)?.extraKurus ?? 0), 0), 0);
  const missing = groups.find((g) => g.required && !(picked[g.id]?.length));
  const unit = variant.priceKurus + extra;

  const add = () => {
    if (missing || closed) return;
    const options = groups.map((g) => ({ groupId: g.id, choiceIds: picked[g.id] ?? [] })).filter((o) => o.choiceIds.length);
    const optionText = groups
      .flatMap((g) => (picked[g.id] ?? []).map((id) => g.choices.find((c) => c.id === id)?.name))
      .filter(Boolean)
      .join(", ");
    onAdd(
      { id: lineKey(variant.id, options), productKey: product.key, productId: variant.id, name: product.name, variantLabel: variant.label, options, optionText, unitKurus: unit },
      qty,
      addBtn.current?.getBoundingClientRect() ?? null,
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/50" onClick={onClose}>
      <div className="flex max-h-[88vh] flex-col rounded-t-3xl" style={{ background: "var(--bg)" }} onClick={(e) => e.stopPropagation()}>
        <div className="overflow-y-auto px-4 pb-2 pt-4">
          {product.image && <img src={product.image} alt="" className="mb-3 h-40 w-full rounded-2xl object-cover" />}
          <h3 className="text-lg font-bold">{product.name}</h3>
          {product.description && <p className="mt-1 text-sm opacity-70">{product.description}</p>}

          {product.variants.length > 1 && (
            <div className="mt-4">
              <div className="mb-1.5 text-sm font-semibold">Porsiyon</div>
              <div className="space-y-2">
                {product.variants.map((v) => (
                  <Row key={v.id} checked={v.id === variantId} radio onClick={() => { setVariantId(v.id); setPicked({}); }} label={v.label ?? "Standart"} right={formatTRY(v.priceKurus).replace(",00 TL", " TL")} />
                ))}
              </div>
            </div>
          )}

          {groups.map((g) => (
            <div key={g.id} className="mt-4">
              <div className="mb-1.5 flex items-center justify-between text-sm font-semibold">
                <span>{g.name}</span>
                <span className="text-xs font-normal opacity-60">
                  {g.required ? "Zorunlu" : "İsteğe bağlı"}{g.maxSelect > 1 ? ` · en çok ${g.maxSelect}` : ""}
                </span>
              </div>
              <div className="space-y-2">
                {g.choices.map((c) => (
                  <Row
                    key={c.id}
                    checked={(picked[g.id] ?? []).includes(c.id)}
                    radio={g.maxSelect <= 1}
                    onClick={() => toggle(g, c)}
                    label={c.name}
                    right={c.extraKurus > 0 ? `+${formatTRY(c.extraKurus).replace(",00 TL", " TL")}` : ""}
                  />
                ))}
              </div>
            </div>
          ))}
          <div className="h-4" />
        </div>
        <div className="flex items-center gap-3 p-3">
          <Stepper qty={qty} onChange={(q) => setQty(Math.max(1, Math.min(MAX_QTY, q)))} />
          <button
            ref={addBtn}
            className="flex-1 rounded-2xl px-4 py-3.5 text-sm font-semibold disabled:opacity-50"
            style={{ background: "var(--btn)", color: "var(--btn-text)" }}
            disabled={!!missing || closed}
            onClick={add}
          >
            {missing ? `${missing.name} seçin` : `Sepete ekle · ${formatTRY(unit * qty).replace(",00 TL", " TL")}`}
          </button>
        </div>
      </div>
    </div>
  );
}

function Row({ checked, radio, onClick, label, right }: { checked: boolean; radio: boolean; onClick: () => void; label: string; right: string }) {
  return (
    <button className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-sm" style={{ background: "var(--sec)", outline: checked ? `2px solid ${ORANGE}` : "none" }} onClick={onClick}>
      <span className="flex items-center gap-2.5">
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center border-2 text-[11px] text-white ${radio ? "rounded-full" : "rounded-md"}`}
          style={{ borderColor: checked ? ORANGE : "#9ca3af", background: checked ? ORANGE : "transparent" }}
        >
          {checked ? "✓" : ""}
        </span>
        {label}
      </span>
      <span className="shrink-0 opacity-70">{right}</span>
    </button>
  );
}

/** Telegram tema renklerini (kullanıcının açık/koyu teması) CSS değişkenlerine bağlar */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="min-h-screen"
      style={{
        // @ts-expect-error özel CSS değişkenleri
        "--bg": "var(--tg-theme-bg-color, #ffffff)",
        "--sec": "var(--tg-theme-secondary-bg-color, #f1f5f9)",
        "--btn": "var(--tg-theme-button-color, #195a3b)",
        "--btn-text": "var(--tg-theme-button-text-color, #ffffff)",
        "--line": "color-mix(in srgb, var(--tg-theme-text-color, #0f172a) 14%, transparent)",
        background: "var(--bg)",
        color: "var(--tg-theme-text-color, #0f172a)",
      }}
    >
      <style>{`
        @keyframes tgbump { 0%{transform:scale(1)} 40%{transform:scale(1.04)} 100%{transform:scale(1)} }
        .tg-bump { animation: tgbump .32s ease-out; }
        /* Yüzen sepet: ara ara yayılan iki dalga ve yerinde hafif kıpırdama */
        .fc-wrap { will-change: transform; }
        .fc-ring { position:absolute; inset:0; border-radius:9999px; background:rgba(249,115,22,.28); border:2px solid rgba(249,115,22,.6); pointer-events:none; opacity:0; animation: fcring 3.8s ease-out infinite; }
        .fc-ring2 { animation-delay: .55s; }
        @keyframes fcring { 0%{transform:scale(1);opacity:.9} 40%{transform:scale(1.85);opacity:0} 100%{transform:scale(1.85);opacity:0} }
        .fc-btn { animation: fcidle 3.8s ease-in-out infinite; transition: transform .15s; }
        @keyframes fcidle { 0%,100%{transform:translateY(0) rotate(0)} 12%{transform:translateY(-3px) rotate(-7deg)} 24%{transform:translateY(0) rotate(6deg)} 34%{transform:translateY(-1px) rotate(-3deg)} 44%{transform:translateY(0) rotate(0)} }
        .fc-dragging .fc-btn { animation: none; transform: scale(1.1); }
        .fc-dragging .fc-ring { animation: none; opacity: 0; }
        .fc-sheet { animation: fcsheet .25s ease-out; }
        @keyframes fcsheet { from{transform:translateY(40%);opacity:.4} to{transform:none;opacity:1} }
        @media (prefers-reduced-motion: reduce) { .tg-bump, .fc-btn, .fc-ring, .fc-sheet { animation: none; } }
        body { background: var(--tg-theme-bg-color, #fff); }
      `}</style>
      {children}
    </div>
  );
}
