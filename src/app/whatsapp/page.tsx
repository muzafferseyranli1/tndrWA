"use client";

import { useCallback, useEffect, useState } from "react";
import AppHeader from "@/components/AppHeader";
import ConnectionTabs from "@/components/ConnectionTabs";
import { api } from "@/lib/api";
import { useBrands } from "@/lib/brand";

interface CloudStatus {
  webhookConfigured: boolean;
  tokenSet: boolean;
  phoneNumberId: string | null;
  webhookUrl: string | null;
  info: { displayPhoneNumber: string | null; verifiedName: string | null; qualityRating: string | null; platformType: string | null } | null;
  error: string | null;
}
interface EventRow {
  id: number;
  receivedAt: string;
  session: string;
  event: string;
  messageType: string | null;
}
interface EventDetail extends EventRow {
  body: unknown;
}

export default function WhatsappPage() {
  const { brand } = useBrands();
  const brandId = brand?.id;
  const [events, setEvents] = useState<EventRow[]>([]);
  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [error, setError] = useState("");
  const [cloud, setCloud] = useState<CloudStatus | null>(null);
  const [sendMsg, setSendMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [sending, setSending] = useState(false);

  const refresh = useCallback(async () => {
    if (brandId === undefined) return;
    try {
      setEvents(await api<EventRow[]>(`/api/whatsapp/events?brandId=${brandId}&limit=40`));
      setError("");
    } catch (err) {
      setError((err as Error).message);
    }
  }, [brandId]);

  // Cloud API durumu Meta ya sorgu atar: yalnizca acilista ve marka degisince (4 saniyelik donguye girmez)
  useEffect(() => {
    if (brandId === undefined) return;
    setCloud(null);
    api<CloudStatus>(`/api/whatsapp/cloud/status?brandId=${brandId}`)
      .then(setCloud)
      .catch((err: Error) => setError(err.message));
  }, [brandId]);

  useEffect(() => {
    setDetail(null);
    void refresh();
    const id = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(id);
  }, [refresh]);

  async function sendTest(event: React.FormEvent<HTMLFormElement>, catalog = false) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSending(true);
    setSendMsg(null);
    try {
      await api("/api/whatsapp/cloud/send", { method: "POST", json: { brandId, to: form.get("to"), text: form.get("text"), catalog } });
      setSendMsg({ ok: true, text: "Mesaj gönderildi." });
    } catch (err) {
      setSendMsg({ ok: false, text: (err as Error).message });
    } finally {
      setSending(false);
    }
  }

  async function open(id: number) {
    try {
      setDetail(await api<EventDetail>(`/api/whatsapp/events/${id}`));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl px-4 py-6">
        <ConnectionTabs />
        <h1 className="mb-1 text-2xl font-semibold">WhatsApp{brand ? ` · ${brand.name}` : ""}</h1>
        <p className="mb-4 text-sm text-slate-500">Bu markanın resmi WhatsApp hattının durumu ve deneme mesajı.</p>

        {error && <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        {cloud && (
          <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4 text-sm">
            <h2 className="mb-2 font-semibold">Resmi WhatsApp (Cloud API)</h2>
            <ul className="space-y-1 text-slate-700">
              <li>Webhook ayarı (uygulama sırrı + doğrulama anahtarı): <b className={cloud.webhookConfigured ? "text-green-700" : "text-red-600"}>{cloud.webhookConfigured ? "tamam" : "eksik"}</b></li>
              <li>Gönderim jetonu: <b className={cloud.tokenSet ? "text-green-700" : "text-amber-700"}>{cloud.tokenSet ? "tanımlı" : "yok (mesaj gönderilemez)"}</b></li>
              <li>Telefon numarası kimliği: <b>{cloud.phoneNumberId ?? "girilmemiş (Markalar sayfası)"}</b></li>
              {cloud.webhookUrl && <li>Meta&apos;ya girilecek webhook adresi: <code className="break-all">{cloud.webhookUrl}</code></li>}
              {cloud.info && <li>Numara: <b>{cloud.info.displayPhoneNumber}</b> · ad: {cloud.info.verifiedName ?? "-"} · kalite: {cloud.info.qualityRating ?? "-"}</li>}
              {cloud.error && <li className="text-red-600">Meta: {cloud.error}</li>}
            </ul>
            {cloud.tokenSet && cloud.phoneNumberId && (
              <form onSubmit={(e) => sendTest(e, (e.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "catalog")} className="mt-3 flex flex-wrap items-end gap-2">
                <label className="block">
                  <span className="mb-1 block text-xs text-slate-500">Alıcı (ülke koduyla)</span>
                  <input name="to" required placeholder="905551112233" className="rounded-lg border border-slate-300 px-3 py-2" />
                </label>
                <label className="block min-w-48 flex-1">
                  <span className="mb-1 block text-xs text-slate-500">Mesaj</span>
                  <input name="text" required defaultValue="Merhaba, bu bir deneme mesajıdır." className="w-full rounded-lg border border-slate-300 px-3 py-2" />
                </label>
                <button disabled={sending} className="rounded-lg bg-brand-500 px-3 py-2 font-medium text-white hover:bg-brand-600 disabled:opacity-50">{sending ? "Gönderiliyor…" : "Deneme mesajı gönder"}</button>
                <button name="catalog" disabled={sending} className="rounded-lg border border-brand-500 px-3 py-2 font-medium text-brand-600 hover:bg-slate-50 disabled:opacity-50">Katalog mesajı gönder</button>
                {sendMsg && <span className={sendMsg.ok ? "text-green-700" : "text-red-600"}>{sendMsg.text}</span>}
              </form>
            )}
          </section>
        )}

        <details>
          <summary className="mb-2 cursor-pointer text-sm text-slate-500">Son olaylar (teknik kayıt)</summary>
          {events.length === 0 ? (
            <p className="text-sm text-slate-500">Henüz olay yok. Bağlantı kurulunca mesajlar ve durum değişiklikleri burada görünür.</p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white text-sm">
              {events.map((e) => (
                <li key={e.id}>
                  <button onClick={() => open(e.id)} className="flex w-full flex-wrap items-center gap-3 px-4 py-2 text-left hover:bg-slate-50">
                    <span className="w-40 tabular-nums text-slate-500">{new Date(e.receivedAt).toLocaleString("tr-TR")}</span>
                    <span className="font-medium">{e.event}</span>
                    {e.messageType && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{e.messageType}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </details>

        {detail && (
          <section className="mt-4 rounded-xl border border-slate-200 bg-white p-4">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="font-medium">Olay #{detail.id}: {detail.event}</h3>
              <button onClick={() => setDetail(null)} className="text-sm text-slate-500 hover:underline">Kapat</button>
            </div>
            <pre className="max-h-96 overflow-auto rounded-lg bg-slate-50 p-3 text-xs">{JSON.stringify(detail.body, null, 2)}</pre>
          </section>
        )}
      </main>
    </>
  );
}
