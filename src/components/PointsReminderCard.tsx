"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import type { PointsReminderDto, PointsReminderSettings } from "@shared/types";

const field = "rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand-500";

/** Teslim sonrası puan hatırlatmasının aç/kapat ve ayarları (iki marka için ortak). */
export default function PointsReminderCard() {
  const [data, setData] = useState<PointsReminderDto | null>(null);
  const [draft, setDraft] = useState<{ enabled: boolean; hours: string; monthlyLimit: string; text: string } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const fill = (d: PointsReminderDto) => {
    setData(d);
    setDraft({ enabled: d.settings.enabled, hours: String(d.settings.hours).replace(".", ","), monthlyLimit: String(d.settings.monthlyLimit), text: d.settings.text });
  };

  useEffect(() => {
    api<PointsReminderDto>("/api/points-reminder")
      .then(fill)
      .catch(() => undefined);
  }, []);

  if (!data || !draft) return null;

  async function save(next: NonNullable<typeof draft>) {
    setBusy(true);
    setMsg(null);
    try {
      const body: PointsReminderSettings = { enabled: next.enabled, hours: Number(next.hours.replace(",", ".")), monthlyLimit: Number(next.monthlyLimit), text: next.text };
      fill(await api<PointsReminderDto>("/api/points-reminder", { method: "PUT", json: body }));
      setMsg({ ok: true, text: next.enabled ? "Kaydedildi: hatırlatma açık." : "Kaydedildi: hatırlatma kapalı." });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mb-8 rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-medium">
          Puan hatırlatması <span className="text-sm font-normal text-slate-500">· iki marka için ortak</span>
        </h2>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" className="h-4 w-4" checked={draft.enabled} disabled={busy} onChange={(e) => void save({ ...draft, enabled: e.target.checked })} />
          {data.settings.enabled ? <span className="text-green-700">Açık</span> : <span className="text-slate-500">Kapalı</span>}
        </label>
      </div>
      <p className="mt-1 text-sm text-slate-600">
        Siparişi <b>teslim edilen</b> ve kullanılabilir puanı olan müşteriye, <b>son mesajından</b> aşağıdaki saat kadar sonra gönderilir. 24 saat dolduysa hiç gönderilmez. Bu arada yeni sipariş verdiyse ya da &quot;istemiyorum&quot; dediyse gönderilmez.
      </p>
      {!data.apiMode && <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">Hatırlatma yalnız Suitable API yöntemi açıkken çalışır (puan bilgisi oradan alınır).</p>}
      <p className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
        Yeni siparişe teşvik eden mesaj Türkiye&apos;de ticari ileti sayılabilir; müşteri onayı ve İYS gerekip gerekmediğini teyit edin.
      </p>

      <div className="mt-3 flex flex-wrap gap-4">
        <label className="text-sm text-slate-600">
          <span className="mb-1 block">Son mesajdan kaç saat sonra (1 – 23,5)</span>
          <input className={`${field} w-28`} inputMode="decimal" value={draft.hours} onChange={(e) => setDraft({ ...draft, hours: e.target.value })} />
        </label>
        <label className="text-sm text-slate-600">
          <span className="mb-1 block">Aylık mesaj sınırı (marka numarası başına)</span>
          <input className={`${field} w-28`} inputMode="numeric" value={draft.monthlyLimit} onChange={(e) => setDraft({ ...draft, monthlyLimit: e.target.value })} />
        </label>
      </div>
      <p className="mt-1 text-xs text-slate-500">
        Numaranın o ay gönderdiği tüm WhatsApp mesajları bu sayıya ulaşınca yalnız hatırlatma durur (sipariş mesajları sürer). Bu ay giden: {data.usage.map((u) => `${u.brand} ${u.sentThisMonth}`).join(" · ")}. Panel kaydıdır, kesin ücretlendirme Meta&apos;dadır. Telegram&apos;da sınır uygulanmaz.
      </p>

      <label className="mt-3 block text-sm text-slate-600">
        <span className="mb-1 block">Mesaj metni</span>
        <textarea className={`${field} w-full`} rows={5} maxLength={900} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
      </label>
      <p className="mt-1 text-xs text-slate-500">
        <code>{"{ad}"}</code> müşterinin adı, <code>{"{puan}"}</code> kullanılabilir puan, <code>{"{tutar}"}</code> TL karşılığı. Metinde &quot;istemiyorum&quot; seçeneğini bırakmanız önerilir.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button disabled={busy} onClick={() => void save(draft)} className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-40">
          Kaydet
        </button>
        <button type="button" onClick={() => setDraft({ ...draft, text: data.defaultText })} className="rounded-lg border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50">
          Varsayılan metin
        </button>
        {msg && <span className={`text-sm ${msg.ok ? "text-green-700" : "text-red-600"}`}>{msg.text}</span>}
      </div>
    </section>
  );
}
