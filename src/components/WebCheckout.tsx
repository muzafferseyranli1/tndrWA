"use client";

import { useEffect, useRef, useState } from "react";
import { formatTRY } from "@shared/money";

/* ---- Sunucu sözleşmesi (server/services/order-flow.ts WebCheckout / WebLoyalty) ---- */
export interface CheckoutInfo {
  orderId: number;
  totalKurus: number;
  notice: { url: string } | null;
  payments: { id: number; name: string; percent: number }[];
  addresses: { id: number; text: string }[];
}
interface Offer {
  coupons: { id: string; name: string; detail: string }[];
  points: { redeemable: number; pointValue: number } | null;
  gifts: { id: string; name: string }[];
}
interface Loyalty { offer: Offer; totalKurus: number; discountKurus: number; payableKurus: number }
interface Selection { couponIndex: number | null; usePoints: boolean; giftIndexes: number[] }

type Answer = { ok?: boolean; code?: string; error?: string; done?: boolean; loyalty?: Loyalty; payableKurus?: number; loyaltyKurus?: number; campaignKurus?: number; pointsUsed?: number };

const ACCENT = "#7c3aed";

/** Telegram içinde bağlantı Telegram'ın tarayıcısında açılır (Mini App kapanmaz); diğer yerlerde yeni sekme */
function openExternal(e: React.MouseEvent, url: string) {
  const tg = (window as unknown as { Telegram?: { WebApp?: { initData?: string; openLink?: (u: string) => void } } }).Telegram?.WebApp;
  if (tg?.initData && tg.openLink) {
    e.preventDefault();
    tg.openLink(url);
  }
}

/**
 * WhatsApp web siparişinin ödeme sayfası: KVKK onayı (ilk siparişte), ödeme şekli, adres; ardından (varsa) kupon/puan.
 * Fiyat ve indirimler sunucuda (POS kampanyalarıyla) hesaplanır; sayfa yalnız seçimi gönderir.
 */
export default function WebCheckout({ brandCode, apiBase, auth, info, lines, onBack, onDone }: {
  brandCode: string;
  /** "/api/wo" (WhatsApp web sayfası) ya da "/api/tg" (Telegram Mini App) */
  apiBase: string;
  /** Kimlik: { token } ya da { initData } */
  auth: Record<string, string>;
  info: CheckoutInfo;
  lines: { name: string; qty: number; totalKurus: number }[];
  onBack: () => void;
  onDone: () => void;
}) {
  const [ack, setAck] = useState(false);
  const [paymentId, setPaymentId] = useState<number | null>(info.payments.length === 1 ? info.payments[0].id : null);
  const [addressId, setAddressId] = useState<number | "new" | null>(info.addresses[0]?.id ?? "new");
  const [newAddress, setNewAddress] = useState("");
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loyalty, setLoyalty] = useState<Loyalty | null>(null);
  const [sel, setSel] = useState<Selection>({ couponIndex: null, usePoints: false, giftIndexes: [] });
  const [preview, setPreview] = useState<{ payableKurus: number; loyaltyKurus: number; pointsUsed: number } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewSeq = useRef(0);

  const post = async (path: string, body: object): Promise<Answer> => {
    const res = await fetch(`${apiBase}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ brand: brandCode, ...auth, orderId: info.orderId, ...body }) });
    const j = (await res.json().catch(() => ({}))) as Answer;
    if (!res.ok && !j.error) j.error = "İşlem tamamlanamadı. Lütfen tekrar deneyin.";
    return j;
  };

  const locate = () => {
    if (!navigator.geolocation) return setError("Bu cihazda konum alınamıyor; adresi yazmanız yeterli.");
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (p) => { setCoords({ lat: p.coords.latitude, lng: p.coords.longitude }); setLocating(false); },
      () => { setLocating(false); setError("Konum alınamadı; adresi yazmanız yeterli."); },
      { enableHighAccuracy: true, timeout: 15000 },
    );
  };

  const submitDetails = async () => {
    setError(null);
    if (info.notice && !ack) return setError("Devam etmek için aydınlatma metnini okuduğunuzu onaylayın.");
    if (info.payments.length && paymentId === null) return setError("Ödeme şeklini seçin.");
    if (addressId === null || (addressId === "new" && newAddress.trim().length < 8)) return setError("Teslimat adresini seçin ya da yazın.");
    setBusy(true);
    try {
      const r = await post("checkout", {
        noticeAck: ack,
        paymentTypeId: paymentId,
        address: addressId === "new" ? { text: newAddress, lat: coords?.lat ?? null, lng: coords?.lng ?? null } : { savedId: addressId },
      });
      if (!r.ok) return setError(r.error ?? "İşlem tamamlanamadı.");
      if (r.done) return onDone();
      if (r.loyalty) {
        setLoyalty(r.loyalty);
        setPreview({ payableKurus: r.loyalty.payableKurus, loyaltyKurus: 0, pointsUsed: 0 });
      }
    } catch {
      setError("Bağlantı kurulamadı. Lütfen tekrar deneyin.");
    } finally {
      setBusy(false);
    }
  };

  /* Kupon/puan seçimi değişince indirim sunucudan yeniden hesaplanır */
  useEffect(() => {
    if (!loyalty) return;
    const seq = ++previewSeq.current;
    setPreviewError(null);
    post("loyalty/preview", { selection: sel })
      .then((r) => {
        if (seq !== previewSeq.current) return;
        if (r.ok) setPreview({ payableKurus: r.payableKurus ?? 0, loyaltyKurus: r.loyaltyKurus ?? 0, pointsUsed: r.pointsUsed ?? 0 });
        else setPreviewError(r.error ?? "Bu seçim uygulanamadı.");
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, loyalty]);

  const confirm = async (useSelection: boolean) => {
    setError(null);
    setBusy(true);
    try {
      const r = await post("loyalty/confirm", { selection: useSelection ? sel : {} });
      if (!r.ok) return setError(r.error ?? "İşlem tamamlanamadı.");
      onDone();
    } catch {
      setError("Bağlantı kurulamadı. Lütfen tekrar deneyin.");
    } finally {
      setBusy(false);
    }
  };

  const card = "rounded-2xl p-4";
  const cardStyle = { background: "var(--sec)" };
  const btn = { background: "var(--btn)", color: "var(--btn-text)" };
  const anySelection = sel.couponIndex !== null || sel.usePoints || sel.giftIndexes.length > 0;

  return (
    <div className="mx-auto max-w-xl space-y-4 p-4 pb-28">
      <div className="flex items-center gap-2">
        <button className="rounded-lg px-2 py-1 text-sm opacity-70" onClick={onBack} disabled={busy}>← Sepete dön</button>
        <h1 className="text-lg font-bold">{loyalty ? "Kupon ve puan" : "Teslimat ve ödeme"}</h1>
      </div>

      <section className={card} style={cardStyle}>
        <p className="mb-2 text-sm font-semibold">Sepetiniz</p>
        <ul className="space-y-1 text-sm">
          {lines.map((l, i) => (
            <li key={i} className="flex justify-between gap-3"><span>{l.qty}× {l.name}</span><span className="shrink-0 opacity-70">{formatTRY(l.totalKurus)}</span></li>
          ))}
        </ul>
        <p className="mt-2 flex justify-between border-t pt-2 text-sm font-semibold" style={{ borderColor: "rgba(127,127,127,.25)" }}><span>Toplam</span><span>{formatTRY(info.totalKurus)}</span></p>
      </section>

      {!loyalty && (
        <>
          {info.notice && (
            <label className={`${card} flex cursor-pointer items-start gap-3 text-sm`} style={cardStyle}>
              <input type="checkbox" className="mt-1 h-4 w-4" checked={ack} onChange={(e) => setAck(e.target.checked)} style={{ accentColor: ACCENT }} />
              <span>
                <a href={info.notice.url} target="_blank" rel="noreferrer" className="underline" onClick={(e) => openExternal(e, info.notice!.url)}>Aydınlatma metnini</a> okudum; siparişim için bilgilerimin işlenmesini anladım.
              </span>
            </label>
          )}

          {info.payments.length > 0 && (
            <section className={card} style={cardStyle}>
              <p className="mb-2 text-sm font-semibold">Ödeme şekli</p>
              <div className="space-y-2">
                {info.payments.map((p) => (
                  <label key={p.id} className="flex cursor-pointer items-center gap-3 text-sm">
                    <input type="radio" name="pay" className="h-4 w-4" checked={paymentId === p.id} onChange={() => setPaymentId(p.id)} style={{ accentColor: ACCENT }} />
                    <span>{p.name}{p.percent > 0 ? <span className="opacity-60"> (%{p.percent} indirim)</span> : null}</span>
                  </label>
                ))}
              </div>
              <p className="mt-2 text-xs opacity-60">Ödeme kapıda yapılır. Geçerli kampanya indirimi bir sonraki adımda ve onay mesajında görünür.</p>
            </section>
          )}

          <section className={card} style={cardStyle}>
            <p className="mb-2 text-sm font-semibold">Teslimat adresi</p>
            <div className="space-y-2">
              {info.addresses.map((a) => (
                <label key={a.id} className="flex cursor-pointer items-start gap-3 text-sm">
                  <input type="radio" name="addr" className="mt-0.5 h-4 w-4" checked={addressId === a.id} onChange={() => setAddressId(a.id)} style={{ accentColor: ACCENT }} />
                  <span>{a.text}</span>
                </label>
              ))}
              <label className="flex cursor-pointer items-center gap-3 text-sm">
                <input type="radio" name="addr" className="h-4 w-4" checked={addressId === "new"} onChange={() => setAddressId("new")} style={{ accentColor: ACCENT }} />
                <span>{info.addresses.length ? "Yeni adres" : "Adres"}</span>
              </label>
              {addressId === "new" && (
                <div className="space-y-2 pl-7">
                  <textarea
                    className="w-full rounded-xl border p-2 text-sm"
                    style={{ background: "var(--bg)", borderColor: "rgba(127,127,127,.35)" }}
                    rows={3}
                    maxLength={300}
                    placeholder="Mahalle, sokak, bina no, daire, kat; varsa tarif"
                    value={newAddress}
                    onChange={(e) => setNewAddress(e.target.value)}
                  />
                  <button type="button" className="rounded-lg border px-3 py-1.5 text-xs" style={{ borderColor: "rgba(127,127,127,.35)" }} onClick={locate} disabled={locating}>
                    {coords ? "✓ Konum eklendi" : locating ? "Konum alınıyor…" : "📍 Konumumu ekle (isteğe bağlı)"}
                  </button>
                </div>
              )}
            </div>
          </section>
        </>
      )}

      {loyalty && (
        <section className={card} style={cardStyle}>
          <p className="mb-1 text-sm font-semibold">Kullanabileceğiniz haklar</p>
          <p className="mb-3 text-xs opacity-60">İsterseniz seçin; tutar hemen güncellenir.</p>
          <div className="space-y-2 text-sm">
            {loyalty.offer.coupons.length > 0 && (
              <>
                {loyalty.offer.coupons.map((c, i) => (
                  <label key={c.id} className="flex cursor-pointer items-start gap-3">
                    <input type="radio" name="coupon" className="mt-0.5 h-4 w-4" checked={sel.couponIndex === i} onChange={() => setSel((s) => ({ ...s, couponIndex: i }))} style={{ accentColor: ACCENT }} />
                    <span>🎟️ {c.name} <span className="opacity-60">({c.detail})</span></span>
                  </label>
                ))}
                {sel.couponIndex !== null && (
                  <button className="pl-7 text-xs underline opacity-70" onClick={() => setSel((s) => ({ ...s, couponIndex: null }))}>Kuponu kaldır</button>
                )}
              </>
            )}
            {loyalty.offer.points && (
              <label className="flex cursor-pointer items-start gap-3">
                <input type="checkbox" className="mt-0.5 h-4 w-4" checked={sel.usePoints} onChange={(e) => setSel((s) => ({ ...s, usePoints: e.target.checked }))} style={{ accentColor: ACCENT }} />
                <span>⭐ Puanımı kullan <span className="opacity-60">({loyalty.offer.points.redeemable} puan ≈ {formatTRY(Math.round(loyalty.offer.points.redeemable * loyalty.offer.points.pointValue * 100))})</span></span>
              </label>
            )}
            {loyalty.offer.gifts.map((g, i) => (
              <label key={g.id} className="flex cursor-pointer items-start gap-3">
                <input type="checkbox" className="mt-0.5 h-4 w-4" checked={sel.giftIndexes.includes(i)} onChange={(e) => setSel((s) => ({ ...s, giftIndexes: e.target.checked ? [...s.giftIndexes, i] : s.giftIndexes.filter((x) => x !== i) }))} style={{ accentColor: ACCENT }} />
                <span>🎁 {g.name}</span>
              </label>
            ))}
          </div>
          <div className="mt-3 space-y-1 border-t pt-2 text-sm" style={{ borderColor: "rgba(127,127,127,.25)" }}>
            {loyalty.discountKurus > 0 && <p className="flex justify-between"><span>Kampanya indirimi</span><span>-{formatTRY(loyalty.discountKurus)}</span></p>}
            {preview && preview.loyaltyKurus > 0 && <p className="flex justify-between"><span>Kupon / puan{preview.pointsUsed ? ` (${preview.pointsUsed} puan)` : ""}</span><span>-{formatTRY(preview.loyaltyKurus)}</span></p>}
            <p className="flex justify-between font-semibold"><span>Ödenecek tutar</span><span>{formatTRY(preview?.payableKurus ?? loyalty.payableKurus)}</span></p>
            {previewError && <p className="text-xs text-red-600">{previewError}</p>}
          </div>
        </section>
      )}

      {error && <p className="rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-600">{error}</p>}

      <div className="fixed inset-x-0 bottom-0 z-30 p-3" style={{ background: "linear-gradient(transparent, var(--bg) 40%)" }}>
        <div className="mx-auto max-w-xl space-y-2">
          {!loyalty ? (
            <button className="w-full rounded-2xl py-3.5 text-base font-semibold disabled:opacity-60" style={btn} onClick={submitDetails} disabled={busy}>
              {busy ? "Gönderiliyor…" : "Devam"}
            </button>
          ) : (
            <>
              <button className="w-full rounded-2xl py-3.5 text-base font-semibold disabled:opacity-60" style={btn} onClick={() => confirm(true)} disabled={busy || (anySelection && !!previewError)}>
                {busy ? "Gönderiliyor…" : "Siparişi onayla"}
              </button>
              {anySelection && (
                <button className="w-full rounded-2xl py-2.5 text-sm opacity-80" onClick={() => confirm(false)} disabled={busy}>Hak kullanmadan onayla</button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
