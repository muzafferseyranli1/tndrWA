"use client";

import { useCallback, useEffect, useState } from "react";
import AppHeader from "@/components/AppHeader";
import ConnectionTabs from "@/components/ConnectionTabs";
import { api } from "@/lib/api";
import { useBrands } from "@/lib/brand";

interface Issue {
  productId: number;
  product: string;
  kind: "noProduct" | "noVariant" | "requiredMissing" | "groupNotInPos" | "choiceNotInPos" | "tooManyChoices";
  detail: string;
  posGroup?: { name: string; min: number; max: number; choices: number };
}

interface PosStatus {
  report: { snapshotAt: string | null; cafeName: string; posProducts: number; checked: number; ok: number; issues: Issue[] };
  alerts?: Partial<Record<"ui" | "auto" | "api", { text: string; at: string }>>;
  writeMode?: "api" | "extension";
  testOrders?: boolean;
  suitable?: { configured: boolean; keyHint: string | null; priceMode: "platform" | "server" | "auto"; webhookSecretSet: boolean };
}

type Store = { id: string; name: string | null; brand: string | null; delivery: { open?: boolean; reason?: string | null } | null };

const KINDS: { kind: Issue["kind"]; title: string; hint: string; tone: string }[] = [
  { kind: "requiredMissing", title: "POS'ta zorunlu, WhatsApp'ta sorulmuyor", hint: "Bu ürünler POS'a eksik yazılır. \"WhatsApp'a ekle\" grubu POS'taki seçenekleriyle kurar ve ürüne bağlar.", tone: "border-red-200 bg-red-50" },
  { kind: "tooManyChoices", title: "WhatsApp listesine sığmayan gruplar", hint: "WhatsApp listesi en fazla 9 seçenek gösterebiliyor; bu gruplar için sayfalı liste gerekiyor.", tone: "border-red-200 bg-red-50" },
  { kind: "noProduct", title: "POS'ta bulunamayan ürünler", hint: "Adı POS'takiyle aynı olmayan ürünler. Bu ürünlü siparişi POS'a elle girmek gerekir.", tone: "border-amber-200 bg-amber-50" },
  { kind: "noVariant", title: "POS'ta bulunamayan porsiyonlar", hint: "Ürün var ama porsiyon adı eşleşmiyor.", tone: "border-amber-200 bg-amber-50" },
  { kind: "groupNotInPos", title: "WhatsApp'ta sorulan ama POS'ta olmayan seçenekler", hint: "Müşterinin cevabı POS'a ürün notu olarak yazılır.", tone: "border-slate-200 bg-slate-50" },
  { kind: "choiceNotInPos", title: "POS'ta bulunamayan seçimler", hint: "Bu seçimler POS'a ürün notu olarak yazılır.", tone: "border-slate-200 bg-slate-50" },
];

const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "-");
const small = "rounded border border-slate-300 bg-white px-3 py-1.5 text-xs hover:bg-slate-50 disabled:opacity-50";

export default function PosPage() {
  const { brand } = useBrands();
  const brandId = brand?.id;
  const [status, setStatus] = useState<PosStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [info, setInfo] = useState("");
  const [cfgKey, setCfgKey] = useState("");
  const [stores, setStores] = useState<Store[] | null>(null);

  const load = useCallback(async () => {
    if (brandId === undefined) return;
    try {
      setStatus(await api<PosStatus>(`/api/pos?brandId=${brandId}`));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, [brandId]);

  useEffect(() => {
    setStatus(null);
    void load();
  }, [load]);

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError("");
    setInfo("");
    try {
      await action();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  const syncMenu = () =>
    run("sync", async () => {
      const r = await api<{ changed: number }>("/api/pos/suitable-sync", { method: "POST", json: {} });
      setInfo(r.changed ? `POS menüsünden ${r.changed} fiyat güncellendi.` : "Menü ve fiyatlar zaten POS ile aynı.");
    });

  const checkStores = () =>
    run("stores", async () => {
      setStores((await api<{ stores: Store[] }>("/api/pos/suitable-status")).stores);
    });

  const saveKey = () =>
    run("key", async () => {
      await api("/api/pos/suitable-config", { method: "PUT", json: { apiKey: cfgKey } });
      setCfgKey("");
      setInfo("Anahtar kaydedildi.");
    });

  const setupWebhook = () =>
    run("hook", async () => {
      await api("/api/pos/suitable-webhook", { method: "POST", json: { action: "setup" } });
      setInfo("Durum bildirimi kuruldu.");
    });

  /** Ayar olması gerekenden farklıysa tek düğmeyle düzeltilir (normalde hiç görünmez). */
  const fix = status?.suitable?.configured
    ? status.writeMode !== "api"
      ? { text: "Siparişler POS'a otomatik yazılmıyor.", button: "Otomatik yazmayı aç", action: () => api("/api/pos/mode", { method: "PUT", json: { mode: "api" } }) }
      : status.suitable.priceMode !== "platform"
        ? { text: "Fiyat ayarı değişmiş: kupon, puan ve kampanya doğru çalışmaz.", button: "Düzelt", action: () => api("/api/pos/suitable-config", { method: "PUT", json: { priceMode: "platform" } }) }
        : status.testOrders
          ? { text: "Siparişler POS'a TEST olarak gidiyor (fiş basılmaz, puan işlenmez).", button: "Test modunu kapat", action: () => api("/api/pos/suitable-test", { method: "PUT", json: { enabled: false } }) }
          : null
    : null;

  async function dismissAlert(kind: "ui" | "auto" | "api") {
    await run("alert", async () => void (await api(`/api/pos/alerts/${kind}`, { method: "DELETE" })));
  }

  async function applyGroup(issue: Issue) {
    if (!issue.posGroup) return;
    setBusy(`${issue.productId}:${issue.posGroup.name}`);
    setMsg("");
    try {
      const out = await api<{ created: boolean; linked: number; report: PosStatus["report"] }>("/api/pos/apply-group", { method: "POST", json: { brandId, productId: issue.productId, posGroup: issue.posGroup.name } });
      setStatus((s) => (s ? { ...s, report: out.report } : s));
      setMsg(`"${issue.posGroup.name}" ${out.created ? "oluşturuldu ve" : ""} ${out.linked} ürüne bağlandı. Seçenekler sayfasından metinleri düzenleyebilirsiniz.`);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  const r = status?.report;
  const configured = !!status?.suitable?.configured;
  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-4xl px-4 py-6">
        <ConnectionTabs />
        <h1 className="mb-1 text-2xl font-semibold">POS bağlantısı{brand ? ` · ${brand.name}` : ""}</h1>
        <p className="mb-6 text-sm text-slate-500">Siparişler Suitable POS&apos;a kendiliğinden yazılır; durumlar, fiyatlar, tükenen ürünler ve müşteri bilgisi oradan gelir.</p>
        {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        {!status && !error && <p className="text-slate-500">Yükleniyor…</p>}
        {(["api", "ui", "auto"] as const).map((k) => {
          const a = status?.alerts?.[k];
          return a ? (
            <div key={k} role="alert" className="mb-4 flex flex-wrap items-start justify-between gap-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
              <p className="min-w-0 flex-1">
                <b>{k === "api" ? "Sipariş Suitable'a yazılamadı." : "POS uyarısı."}</b> {a.text} <span className="text-red-600">({when(a.at)})</span>
              </p>
              <button onClick={() => void dismissAlert(k)} className="rounded border border-red-300 bg-white px-2 py-1 text-xs hover:bg-red-100">
                Tamam, ilgilendim
              </button>
            </div>
          ) : null;
        })}
        {fix && (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <b>{fix.text}</b>
            <button disabled={busy === "fix"} onClick={() => void run("fix", async () => void (await fix.action()))} className="rounded border border-amber-400 bg-white px-3 py-1 text-xs hover:bg-amber-100 disabled:opacity-50">
              {fix.button}
            </button>
          </div>
        )}
        {status && (
          <div className="space-y-6">
            <section className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
              <h2 className="font-medium">
                Suitable: {configured ? <span className="text-green-700">bağlı</span> : <span className="text-red-700">anahtar girilmemiş</span>}
              </h2>
              {r?.snapshotAt && <p className="mt-1 text-slate-600">Son menü eşitlemesi {when(r.snapshotAt)} (10 dakikada bir kendiliğinden).</p>}
              {configured && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button disabled={busy === "sync"} onClick={() => void syncMenu()} className={small}>
                    Menü ve fiyatları şimdi eşitle
                  </button>
                  <button disabled={busy === "stores"} onClick={() => void checkStores()} className={small}>
                    POS şu an sipariş alıyor mu?
                  </button>
                  {!status.suitable!.webhookSecretSet && (
                    <button disabled={busy === "hook"} onClick={() => void setupWebhook()} className={small}>
                      Durum bildirimini kur
                    </button>
                  )}
                </div>
              )}
              {stores && (
                <ul className="mt-2 space-y-1 text-xs">
                  {stores.map((s) => (
                    <li key={s.id}>
                      <b>{s.brand ?? s.name ?? s.id}</b>: teslimat {s.delivery?.open ? <span className="text-green-700">açık</span> : <span className="text-red-700">kapalı{s.delivery?.reason ? ` (${s.delivery.reason})` : ""}</span>}
                    </li>
                  ))}
                  {!stores.length && <li className="text-slate-500">Anahtara tanımlı işletme yok.</li>}
                </ul>
              )}
              {info && <p className="mt-2 text-xs text-slate-700">{info}</p>}
              <details className="mt-3 border-t border-slate-100 pt-3">
                <summary className="cursor-pointer text-xs text-slate-500">API anahtarını değiştir{status.suitable?.keyHint ? ` (şimdiki: ${status.suitable.keyHint})` : ""}</summary>
                <p className="mt-2 text-xs text-slate-500">
                  Anahtar POS&apos;ta <b>Ayarlar &rsaquo; Entegrasyonlar &rsaquo; Dış Kaynak API</b> bölümünden üretilir. Burada girilen anahtar yalnız sunucuda saklanır, bir daha gösterilmez.
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <input type="password" autoComplete="off" value={cfgKey} onChange={(e) => setCfgKey(e.target.value)} placeholder="Yeni anahtar (swk_...)" className="min-w-60 flex-1 rounded border border-slate-300 px-2 py-1.5 text-xs" />
                  <button disabled={busy === "key" || !cfgKey} onClick={() => void saveKey()} className="rounded bg-brand-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-600 disabled:opacity-50">
                    Kaydet
                  </button>
                </div>
              </details>
            </section>

            {r?.snapshotAt && (
              <section className="rounded-xl border border-slate-200 bg-white p-4">
                <h2 className="font-medium">Eşleşme raporu</h2>
                <p className="mb-3 text-sm text-slate-500">
                  WhatsApp&apos;taki {r.checked} aktif ürünün {r.ok} tanesi POS&apos;a sorunsuz yazılabilir.
                </p>
                {msg && <p className="mb-3 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700">{msg}</p>}
                <div className="space-y-4">
                  {KINDS.map((k) => {
                    const items = r.issues.filter((i) => i.kind === k.kind);
                    if (!items.length) return null;
                    return (
                      <div key={k.kind} className={`rounded-lg border p-3 ${k.tone}`}>
                        <h3 className="text-sm font-medium">
                          {k.title} ({items.length})
                        </h3>
                        <p className="mb-2 text-xs text-slate-600">{k.hint}</p>
                        <ul className="space-y-1 text-sm">
                          {items.map((i, n) => (
                            <li key={`${i.productId}-${n}`} className="flex flex-wrap items-center gap-2">
                              <b>{i.product}</b>
                              <span className="text-slate-600">{i.detail}</span>
                              {i.kind === "requiredMissing" && i.posGroup && (
                                <button
                                  disabled={busy === `${i.productId}:${i.posGroup.name}`}
                                  onClick={() => applyGroup(i)}
                                  className="ml-auto rounded-lg bg-brand-500 px-3 py-1 text-xs font-medium text-white hover:bg-brand-600 disabled:opacity-50"
                                >
                                  WhatsApp&apos;a ekle
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}
      </main>
    </>
  );
}
