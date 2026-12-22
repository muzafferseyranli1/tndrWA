"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import AppHeader from "@/components/AppHeader";
import ChatThread from "@/components/ChatThread";
import OrderEditor from "@/components/OrderEditor";
import SoldOutPanel from "@/components/SoldOutPanel";
import { api } from "@/lib/api";
import { useBrands } from "@/lib/brand";
import { isStandalone, readPref, useWakeLock, writePref } from "@/lib/pwa";
import type { OrderDto, OrderStatusDto, OrderStatusResultDto, ProductDto } from "@shared/types";

const label: Record<OrderStatusDto, { text: string; cls: string }> = {
  NEW: { text: "Yeni", cls: "bg-red-100 text-red-700" },
  PREPARING: { text: "Hazırlanıyor", cls: "bg-amber-100 text-amber-800" },
  ON_THE_WAY: { text: "Yolda", cls: "bg-blue-100 text-blue-800" },
  DELIVERED: { text: "Teslim edildi", cls: "bg-green-100 text-green-800" },
  CANCELLED: { text: "İptal", cls: "bg-slate-200 text-slate-600" },
};

const next: Partial<Record<OrderStatusDto, { to: OrderStatusDto; text: string }>> = {
  NEW: { to: "PREPARING", text: "Hazırlanıyor" },
  PREPARING: { to: "ON_THE_WAY", text: "Yola çıktı" },
  ON_THE_WAY: { to: "DELIVERED", text: "Teslim edildi" },
};

const POLL_MS = 4000;
const ALARM_MS = 7000;
// Bu cihazda hatırlanan tercihler (tablet yeniden açılınca ayarlar kaybolmasın)
const PREF_SOUND = "tndrwa_sound";
const PREF_AWAKE = "tndrwa_awake";
const PREF_OTHER = "tndrwa_alarm_other_brands";

const time = (iso: string) => new Date(iso).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const REPLY_TIMEOUT_MS = 5 * 60 * 1000;
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });

/** Müşteri WhatsApp adımlarını bitirmedi: ne bekleniyor, hatırlatma ve otomatik iptal ne zaman. */
function WaitingNote({ order }: { order: OrderDto }) {
  const what = order.stage === "AWAITING_MERGE" ? "\"Siparişime ekle / Ayrı sipariş\"" : order.stage === "AWAITING_NOTICE" ? "KVKK bilgilendirmesi (\"Okudum, devam\")" : order.stage === "AWAITING_OPTIONS" ? "seçenek" : order.stage === "AWAITING_PAYMENT" ? "ödeme şekli" : order.stage === "AWAITING_LOYALTY" ? "kupon/puan seçimi" : "adres";
  let plan = "";
  const loyalty = order.stage === "AWAITING_LOYALTY";
  if (loyalty) plan = order.promptedAt ? `Yanıt gelmezse ${hhmm(Date.parse(order.promptedAt) + REPLY_TIMEOUT_MS)}'de sipariş kupon/puan kullanılmadan otomatik tamamlanır (iptal edilmez).` : "";
  else if (order.reminderSentAt) plan = `Hatırlatma ${hhmm(Date.parse(order.reminderSentAt))}'de gitti; yanıt gelmezse ${hhmm(Date.parse(order.reminderSentAt) + REPLY_TIMEOUT_MS)}'de otomatik iptal edilir.`;
  else if (order.promptedAt) plan = `Yanıt gelmezse ${hhmm(Date.parse(order.promptedAt) + REPLY_TIMEOUT_MS)}'de soru tekrarlanır, 5 dk sonra sipariş otomatik iptal edilir.`;
  return (
    <p className="mt-2 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-600">
      Müşteriden {what} yanıtı bekleniyor. {plan} Bilgileri müşteri WhatsApp&apos;tan kendisi seçer; gerekirse &quot;Yazış&quot; ile yardımcı olun.
    </p>
  );
}

export default function OrdersPage() {
  const { brands, brand, select } = useBrands();
  const brandId = brand?.id;
  const [tab, setTab] = useState<"active" | "history">("active");
  const [newestFirst, setNewestFirst] = useState<Record<"active" | "history", boolean>>({ active: false, history: true });
  const [orders, setOrders] = useState<OrderDto[] | null>(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [chatOrder, setChatOrder] = useState<OrderDto | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [notices, setNotices] = useState<Record<number, string>>({});
  // soundOn: tarayıcı gerçekten ses çalabiliyor; soundWanted: kullanıcı bu cihazda sesi açık bıraktı (yeniden açılışta ilk dokunuşta kendiliğinden başlar)
  const [soundOn, setSoundOn] = useState(false);
  const [soundWanted, setSoundWanted] = useState(false);
  const audio = useRef<AudioContext | null>(null);
  const soundBuffer = useRef<AudioBuffer | null>(null);
  const [soundUrl, setSoundUrl] = useState<string | null>(null);
  const [soundMsg, setSoundMsg] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const [keepAwake, setKeepAwake] = useState(false);
  const [alarmOtherBrands, setAlarmOtherBrands] = useState(true);
  const [newCounts, setNewCounts] = useState<{ brandId: number; count: number }[]>([]);
  const wake = useWakeLock(keepAwake);
  const [soldOutOpen, setSoldOutOpen] = useState(false);
  const [soldOutCount, setSoldOutCount] = useState(0);

  // Düğmedeki "tükenen ürün" sayısı: marka değişince ve tükendi penceresi kapanınca yenilenir
  useEffect(() => {
    if (brandId === undefined || soldOutOpen) return;
    api<ProductDto[]>(`/api/products?brandId=${brandId}`)
      .then((list) => setSoldOutCount(list.filter((p) => p.status === "ACTIVE" && p.availability === "OUT_OF_STOCK").length))
      .catch(() => undefined);
  }, [brandId, soldOutOpen]);

  useEffect(() => {
    api<{ url: string | null }>("/api/sound")
      .then((s) => setSoundUrl(s.url))
      .catch(() => undefined);
    setSoundWanted(readPref(PREF_SOUND, false));
    setKeepAwake(readPref(PREF_AWAKE, isStandalone()));
    setAlarmOtherBrands(readPref(PREF_OTHER, true));
  }, []);

  const load = useCallback(async () => {
    if (brandId === undefined) return;
    try {
      const [list, counts] = await Promise.all([api<OrderDto[]>(`/api/orders?brandId=${brandId}&scope=${tab}`), api<{ brandId: number; count: number }[]>("/api/orders/new-counts").catch(() => null)]);
      setOrders(list);
      if (counts) setNewCounts(counts);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, [brandId, tab]);

  useEffect(() => {
    setOrders(null);
    void load();
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (!chatOrder) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setChatOrder(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chatOrder]);

  const listNew = tab === "active" ? (orders ?? []).filter((o) => (o.status === "NEW" && o.stage === "READY") || o.addedPending).length : 0;
  const newCount = Math.max(listNew, newCounts.find((c) => c.brandId === brandId)?.count ?? 0);
  const otherNew = newCounts.filter((c) => c.brandId !== brandId && c.count > 0).map((c) => ({ ...c, brand: brands?.find((b) => b.id === c.brandId) }));
  const alarmCount = newCount + (alarmOtherBrands ? otherNew.reduce((n, c) => n + c.count, 0) : 0);

  // Özel ses dosyası da ses motoruyla çalınır: iPad/iPhone'da ilk dokunuştan sonra her uyarıda yeniden izin istemez
  useEffect(() => {
    soundBuffer.current = null;
    const ctx = audio.current;
    if (!soundUrl || !ctx || !soundOn) return;
    let cancelled = false;
    fetch(soundUrl)
      .then((r) => r.arrayBuffer())
      .then((b) => ctx.decodeAudioData(b))
      .then((buf) => {
        if (!cancelled) soundBuffer.current = buf;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [soundUrl, soundOn]);

  const beep = useCallback(() => {
    const ctx = audio.current;
    if (soundUrl) {
      if (ctx && soundBuffer.current) {
        const src = ctx.createBufferSource();
        src.buffer = soundBuffer.current;
        src.connect(ctx.destination);
        src.start();
      } else new Audio(soundUrl).play().catch(() => undefined);
      return;
    }
    if (!ctx) return;
    const now = ctx.currentTime;
    [880, 1175].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.25);
      gain.gain.exponentialRampToValueAtTime(0.4, now + i * 0.25 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.25 + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + i * 0.25);
      osc.stop(now + i * 0.25 + 0.25);
    });
  }, [soundUrl]);

  // Yeni (henüz işlenmemiş) sipariş varken ses tekrar tekrar çalar; sipariş işleme alınınca durur
  useEffect(() => {
    if (!soundOn || alarmCount === 0) return;
    beep();
    const t = setInterval(beep, ALARM_MS);
    return () => clearInterval(t);
  }, [soundOn, alarmCount, beep]);

  useEffect(() => {
    document.title = alarmCount > 0 ? `(${alarmCount}) Yeni sipariş · yrndWA` : "Siparişler · yrndWA";
  }, [alarmCount]);

  // Ses bu cihazda açık bırakıldıysa: kurulu uygulamada tarayıcı hemen izin verebilir, vermezse ekrana ilk dokunuşta başlar
  useEffect(() => {
    if (!soundWanted || soundOn) return;
    const tryStart = () => {
      try {
        audio.current ??= new AudioContext();
        const ctx = audio.current;
        if (ctx.state === "running") setSoundOn(true);
        else void ctx.resume().then(() => ctx.state === "running" && setSoundOn(true));
      } catch {
        /* tarayıcı ses motorunu açmadı; "Sesi aç" düğmesi duruyor */
      }
    };
    tryStart();
    window.addEventListener("pointerdown", tryStart);
    window.addEventListener("keydown", tryStart);
    return () => {
      window.removeEventListener("pointerdown", tryStart);
      window.removeEventListener("keydown", tryStart);
    };
  }, [soundWanted, soundOn]);

  function enableSound() {
    try {
      audio.current ??= new AudioContext();
      void audio.current.resume();
      setSoundOn(true);
      setSoundWanted(true);
      writePref(PREF_SOUND, true);
      beep();
    } catch {
      setError("Tarayıcı ses çalmaya izin vermedi.");
    }
  }

  function disableSound() {
    setSoundOn(false);
    setSoundWanted(false);
    writePref(PREF_SOUND, false);
  }

  function toggleKeepAwake() {
    writePref(PREF_AWAKE, !keepAwake);
    setKeepAwake(!keepAwake);
  }

  function toggleOtherBrands(on: boolean) {
    writePref(PREF_OTHER, on);
    setAlarmOtherBrands(on);
  }

  async function uploadSound(file: File | undefined) {
    if (!file) return;
    setSoundMsg("");
    try {
      const body = new FormData();
      body.append("sound", file);
      const res = await fetch("/api/sound", { method: "POST", body });
      const data = (await res.json().catch(() => ({}))) as { url?: string | null; error?: string };
      if (!res.ok) throw new Error(data.error ?? "Ses dosyası yüklenemedi.");
      setSoundUrl(data.url ?? null);
      setSoundMsg("Yeni ses kaydedildi.");
    } catch (e) {
      setSoundMsg((e as Error).message);
    } finally {
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function resetSound() {
    setSoundMsg("");
    try {
      await api("/api/sound", { method: "DELETE" });
      setSoundUrl(null);
      setSoundMsg("Varsayılan sese dönüldü.");
    } catch (e) {
      setSoundMsg((e as Error).message);
    }
  }

  async function sendUpdate(order: OrderDto) {
    setBusyId(order.id);
    setError("");
    try {
      const res = await api<{ order: OrderDto; notice: { sent: boolean; error?: string } }>(`/api/orders/${order.id}/notify-update`, { method: "POST", json: {} });
      setNotices((n) => ({ ...n, [order.id]: res.notice.sent ? "Güncel özet müşteriye gönderildi." : `Güncel özet GİTMEDİ: ${res.notice.error ?? "bilinmeyen sebep"}` }));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  async function posManual(order: OrderDto) {
    setBusyId(order.id);
    setError("");
    try {
      await api<OrderDto>(`/api/orders/${order.id}/pos-manual`, { method: "POST", json: {} });
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  async function ackAdded(order: OrderDto) {
    setBusyId(order.id);
    setError("");
    try {
      await api<OrderDto>(`/api/orders/${order.id}/ack-added`, { method: "POST", json: {} });
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  async function setStatus(order: OrderDto, status: OrderStatusDto) {
    if (status === "CANCELLED" && !window.confirm(`#${order.id} numaralı sipariş iptal edilsin ve müşteriye bildirilsin mi?`)) return;
    setBusyId(order.id);
    setError("");
    try {
      const res = await api<OrderStatusResultDto>(`/api/orders/${order.id}/status`, { method: "POST", json: { status } });
      setNotices((n) => ({ ...n, [order.id]: res.notice.sent ? "Müşteriye mesaj gönderildi." : `Müşteriye mesaj GİTMEDİ: ${res.notice.error ?? "bilinmeyen sebep"}` }));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl px-4 py-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">Siparişler{brand ? ` · ${brand.name}` : ""}</h1>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => setSoldOutOpen(true)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50" title="Biten ürünleri işaretle">
              🍽 Tükendi listesi{soldOutCount > 0 ? ` (${soldOutCount})` : ""}
            </button>
            {wake.supported && (
              <button
                onClick={toggleKeepAwake}
                title="Tablet ekranı kararıp kilitlenmesin (sayfa açıkken)"
                className={`rounded-lg border px-3 py-2 text-sm font-medium ${keepAwake ? "border-green-600 bg-green-50 text-green-800" : "border-slate-300 bg-white text-slate-700"}`}
              >
                {keepAwake ? (wake.active ? "☀️ Ekran açık kalıyor" : "☀️ Ekran açık tut") : "🌙 Ekran kapanabilir"}
              </button>
            )}
            <button
              onClick={soundOn ? disableSound : enableSound}
              className={`rounded-lg border px-3 py-2 text-sm font-medium ${soundOn ? "border-green-600 bg-green-50 text-green-800" : "border-amber-500 bg-amber-50 text-amber-800"}`}
            >
              {soundOn ? "🔔 Ses açık (kapat)" : "🔕 Sesi aç"}
            </button>
          </div>
        </div>
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm text-slate-600">
          <span>
            Uyarı sesi: <b>{soundUrl ? "özel dosya" : "varsayılan"}</b>
          </span>
          <input ref={fileInput} type="file" accept=".mp3,.wav,.ogg,.m4a,audio/*" className="hidden" onChange={(e) => void uploadSound(e.target.files?.[0])} />
          <button onClick={() => fileInput.current?.click()} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50">
            Ses dosyası seç
          </button>
          <button onClick={() => (audio.current ? beep() : enableSound())} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50">
            Dene
          </button>
          {soundUrl && (
            <button onClick={resetSound} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50">
              Varsayılana dön
            </button>
          )}
          <span className="text-xs text-slate-400">MP3, WAV, OGG veya M4A, en fazla 2 MB</span>
          {soundMsg && <span className="text-slate-700">{soundMsg}</span>}
          {brands && brands.length > 1 && (
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={alarmOtherBrands} onChange={(e) => toggleOtherBrands(e.target.checked)} />
              Diğer markanın yeni siparişinde de çal
            </label>
          )}
        </div>
        <details className="mb-4 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">
          <summary className="cursor-pointer font-medium">📱 Tablete kurulum</summary>
          <ol className="mt-2 list-decimal space-y-1 pl-5">
            <li>
              Tablette bu sayfayı açıp personel hesabıyla giriş yapın (Ayarlar → Personel). Oturum, kullanıldıkça açık kalır.
            </li>
            <li>
              <b>Android (Chrome):</b> üstteki &quot;📲 Uygulamayı yükle&quot; düğmesine ya da Chrome menüsü (⋮) → &quot;Uygulamayı yükle&quot;ye basın. <b>iPad (Safari):</b> Paylaş → &quot;Ana Ekrana Ekle&quot;.
            </li>
            <li>Ana ekrandaki &quot;Yerinde Panel&quot; simgesiyle açın: adres çubuğu olmadan doğrudan siparişler gelir, ekran açık kalır.</li>
            <li>&quot;Sesi aç&quot;a bir kez basın. Ses ve ekran tercihi bu cihazda hatırlanır; uygulama yeniden açılınca ekrana bir dokunuş sesi başlatır.</li>
            <li>Tablet ayarları: ses yüksek, &quot;Rahatsız etmeyin&quot; kapalı, şarja takılı; pil tasarrufu bu uygulama için kapalı. Uygulama önde açık durmalı (arka plana alınınca tarayıcı sesi durdurabilir).</li>
          </ol>
        </details>
        {!soundOn &&
          (soundWanted ? (
            <p className="mb-4 rounded-lg border border-amber-400 bg-amber-50 px-3 py-3 text-base font-medium text-amber-900">👆 Sesli uyarıyı başlatmak için ekrana bir kez dokunun.</p>
          ) : (
            <p className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">Yeni sipariş geldiğinde sesli uyarı için bu sayfayı açık tutun ve &quot;Sesi aç&quot;a bir kez basın (tarayıcı kuralı). Tercih bu cihazda hatırlanır.</p>
          ))}
        {otherNew.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
            {otherNew.map((c) => (
              <span key={c.brandId} className="flex items-center gap-2">
                🔔 <b>{c.brand?.name ?? "Diğer marka"}</b>: {c.count} yeni sipariş
                <button onClick={() => select(c.brandId)} className="rounded-md bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700">
                  Geç
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="mb-4 flex gap-2">
          {(["active", "history"] as const).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={`rounded-lg px-4 py-2 text-sm font-medium ${tab === t ? "bg-brand-500 text-white" : "border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"}`}>
              {t === "active" ? "Aktif" : "Geçmiş"}
            </button>
          ))}
          <button onClick={() => setNewestFirst((p) => ({ ...p, [tab]: !p[tab] }))} className="ml-auto rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">
            Sıralama: {newestFirst[tab] ? "Yeniden eskiye ↓" : "Eskiden yeniye ↑"}
          </button>
        </div>

        {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        {!orders && !error && <p className="text-slate-500">Yükleniyor…</p>}
        {orders && orders.length === 0 && <p className="text-slate-500">{tab === "active" ? "Bekleyen sipariş yok." : "Henüz tamamlanan sipariş yok."}</p>}

        <ul className="space-y-4">
          {(orders ? [...orders].sort((a, b) => (newestFirst[tab] ? b.id - a.id : a.id - b.id)) : []).map((o) => {
            const step = next[o.status];
            return (
              <li key={o.id} className={`rounded-xl border bg-white p-4 ${o.stage !== "READY" ? "border-slate-300 bg-slate-50" : o.status === "NEW" || o.addedPending ? "border-red-400 ring-2 ring-red-100" : "border-slate-200"}`}>
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-lg font-semibold">#{o.id}</span>
                  {o.stage === "READY" ? (
                    <span className={`rounded-full px-2 py-0.5 text-xs ${label[o.status].cls}`}>{label[o.status].text}</span>
                  ) : (
                    <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs text-slate-700">{o.stage === "AWAITING_MERGE" ? "Ekleme sorusu bekleniyor" : o.stage === "AWAITING_NOTICE" ? "KVKK onayı bekleniyor" : o.stage === "AWAITING_OPTIONS" ? "Seçenek bekleniyor" : o.stage === "AWAITING_PAYMENT" ? "Ödeme şekli bekleniyor" : o.stage === "AWAITING_LOYALTY" ? "Kupon/puan seçimi bekleniyor" : "Adres bekleniyor"}</span>
                  )}
                  <span className="text-sm text-slate-500">{time(o.createdAt)}</span>
                  {o.posRef ? (
                    <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800">{o.posRef === "elle" ? "POS'a elle girildi" : `POS ${o.posRef}`}</span>
                  ) : (
                    brand?.posLinked &&
                    o.stage === "READY" &&
                    (o.status === "NEW" || o.status === "PREPARING") &&
                    tab === "active" && (
                      <span className="flex items-center gap-1">
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">POS&apos;a yazılmadı</span>
                        <button disabled={busyId === o.id} onClick={() => posManual(o)} className="rounded-full border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50 disabled:opacity-50" title="Siparişi POS'a elle girdiyseniz işaretleyin">
                          Elle girdim
                        </button>
                      </span>
                    )
                  )}
                  <span className="ml-auto text-right">
                    <span className="block text-lg font-semibold tabular-nums">{o.discountText ? o.payableText : o.totalText}</span>
                    {o.discountText && (
                      <span className="block text-xs text-slate-500">
                        {o.totalText} {o.discountText} {o.discountText && !o.discountNote && o.discountPercent > 0 ? `(%${o.discountPercent})` : ""}
                      </span>
                    )}
                    {o.discountNote && <span className="mt-0.5 block rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-800">🎉 {o.discountNote}</span>}
                  </span>
                </div>
                {o.addedPending && tab === "active" && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
                    <span>➕ Müşteri WhatsApp&apos;tan bu siparişe ürün ekledi (aşağıda &quot;sonradan eklendi&quot;).</span>
                    <button disabled={busyId === o.id} onClick={() => ackAdded(o)} className="ml-auto rounded-lg bg-red-600 px-3 py-1.5 text-white hover:bg-red-700 disabled:opacity-50">
                      Gördüm
                    </button>
                  </div>
                )}
                <p className="mt-1 text-sm text-slate-700">
                  <b>{o.customer.name ?? "İsimsiz müşteri"}</b>
                  {o.customer.phone ? ` · +${o.customer.phone}` : " · telefon yok"}
                </p>
                {editingId === o.id && o.canEdit && tab === "active" && <OrderEditor order={o} onChanged={() => void load()} onClose={() => setEditingId(null)} />}
                {!(editingId === o.id && o.canEdit && tab === "active") && (
                <ul className="mt-3 divide-y divide-slate-100 text-sm">
                  {o.items.map((i) => (
                    <li key={i.id} className="flex items-center gap-3 py-1.5">
                      <span className="w-10 font-semibold tabular-nums">{i.quantity}×</span>
                      <span className="flex-1">
                        {i.name}
                        {i.added && <span className="ml-2 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">➕ sonradan eklendi</span>}
                        {i.options.length > 0 && <span className="block text-xs text-slate-500">{i.options.join(" · ")}</span>}
                      </span>
                      <span className="tabular-nums text-slate-500">{i.unitText}</span>
                      <span className="w-24 text-right tabular-nums">{i.lineText}</span>
                    </li>
                  ))}
                </ul>
                )}
                {(o.paymentLabel || o.address) && (
                  <div className="mt-2 space-y-1 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
                    {o.paymentLabel && <p>Ödeme: <b>{o.paymentLabel}</b></p>}
                    {o.address && (
                      <p>
                        Adres: <b>{o.address}</b>{" "}
                        {o.mapUrl && (
                          <a href={o.mapUrl} target="_blank" rel="noreferrer" className="text-brand-600 underline">
                            Haritada aç
                          </a>
                        )}
                      </p>
                    )}
                  </div>
                )}
                {o.stage === "READY" && !o.address && tab === "active" && (
                  <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-700">
                    Bu siparişte teslimat adresi yok. &quot;Düzenle&quot;den kayıtlı adreslerden seçin ya da yeni adres yazın.
                  </p>
                )}
                {o.stage !== "READY" && tab === "active" && <WaitingNote order={o} />}
                {o.note && <p className="mt-2 rounded-lg bg-yellow-50 px-3 py-2 text-sm text-yellow-900">Not: {o.note}</p>}
                {o.noticePending && tab === "active" && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                    <span>Siparişi değiştirdiniz, müşteri henüz bilgilendirilmedi.</span>
                    <button disabled={busyId === o.id} onClick={() => sendUpdate(o)} className="ml-auto rounded-lg bg-brand-500 px-3 py-1.5 font-medium text-white hover:bg-brand-600 disabled:opacity-50">
                      Müşteriye güncel özeti gönder
                    </button>
                  </div>
                )}
                {notices[o.id] && <p className={`mt-2 text-sm ${notices[o.id].includes("GİTMEDİ") ? "text-red-600" : "text-green-700"}`}>{notices[o.id]}</p>}
                {tab === "active" && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {o.stage === "READY" && step && (
                      <button disabled={busyId === o.id} onClick={() => setStatus(o, step.to)} className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50">
                        {step.text}
                      </button>
                    )}
                    {o.canEdit && (
                      <button onClick={() => setEditingId(editingId === o.id ? null : o.id)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50">
                        {editingId === o.id ? "Düzenlemeyi kapat" : "Düzenle"}
                      </button>
                    )}
                    <button onClick={() => setChatOrder(o)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50">
                      Yazış
                    </button>
                    <button disabled={busyId === o.id} onClick={() => setStatus(o, "CANCELLED")} className="rounded-lg border border-red-300 px-4 py-2 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50">
                      İptal et
                    </button>
                  </div>
                )}
                {tab === "history" && (
                  <div className="mt-3">
                    <button onClick={() => setChatOrder(o)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50">
                      Yazış
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {soldOutOpen && brand && <SoldOutPanel brandId={brand.id} brandName={brand.name} catalogLinked={!!brand.metaCatalogId} onClose={() => setSoldOutOpen(false)} />}
        {chatOrder && brandId !== undefined && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={`Sipariş #${chatOrder.id} yazışması`} onClick={() => setChatOrder(null)}>
            <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-xl sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center border-b border-slate-100 px-4 py-3">
                <b>Sipariş #{chatOrder.id} · yazışma</b>
                <button onClick={() => setChatOrder(null)} className="ml-auto rounded-lg border border-slate-300 px-3 py-1 text-sm hover:bg-slate-50">
                  Kapat
                </button>
              </div>
              <div className="overflow-y-auto">
                <ChatThread brandId={brandId} customerId={chatOrder.customerId} maxHeight="50vh" />
              </div>
            </div>
          </div>
        )}
      </main>
    </>
  );
}
