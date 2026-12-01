"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import type { SignupDto, SignupSettings } from "@shared/types";

const field = "rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand-500";
const POS_LABEL: Record<string, string> = { PENDING: "POS'a yazılmayı bekliyor", SENT: "POS'a yazıldı", FAILED: "POS'a yazılamadı" };

/** Masadaki QR ile müşteri kaydı: aç/kapat, kaydı alan WhatsApp hattı, QR görseli ve son kayıtlar. */
export default function SignupCard() {
  const [data, setData] = useState<SignupDto | null>(null);
  const [draft, setDraft] = useState<SignupSettings | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const fill = (d: SignupDto) => {
    setData(d);
    setDraft(d.settings);
  };

  useEffect(() => {
    api<SignupDto>("/api/signup")
      .then(fill)
      .catch(() => undefined);
  }, []);

  if (!data || !draft) return null;

  async function save(next: SignupSettings) {
    setBusy(true);
    setMsg(null);
    try {
      fill(await api<SignupDto>("/api/signup", { method: "PUT", json: next }));
      setMsg({ ok: true, text: next.enabled ? "Kaydedildi: yeni kayıt açık." : "Kaydedildi: yeni kayıt kapalı." });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const c = data.counts;
  return (
    <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-medium">QR ile müşteri kaydı</h2>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={data.settings.enabled}
            disabled={busy}
            onChange={(e) => {
              if (e.target.checked && !window.confirm("Suitable anahtarında müşteri kaydı yetkisi (customers:write) açık değilse kayıtlar POS'a yazılmaz ve kasa müşteriyi bulamaz. Deneme kaydını yaptınız mı? Yine de açılsın mı?")) return;
              void save({ ...draft, enabled: e.target.checked });
            }}
          />
          {data.settings.enabled ? <span className="text-green-700">Açık</span> : <span className="text-slate-500">Kapalı</span>}
        </label>
      </div>
      <p className="mt-1 text-sm text-slate-600">
        Masadaki QR <code>{data.url}</code> sayfasını açar. Kayıt WhatsApp&apos;ta alınır: KVKK onayı, ad soyad, adres, mahalle ve ilçe, kampanya mesajı izni.
      </p>
      <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
        <b>Açmadan önce Suitable anahtarında &quot;müşteri kaydı&quot; yetkisi (customers:write) açık olmalı</b> ve bir deneme kaydı POS&apos;ta görünmeli. Yetki yoksa kayıtlar bekler ama POS&apos;ta görünmez, &quot;kasada telefonunuzu söylemeniz yeterli&quot; mesajı yanlış olur. KVKK ve kampanya izni Suitable&apos;ın müşteri kaydında saklanır.
      </p>

      <div className="mt-3 flex flex-wrap items-end gap-4">
        <label className="text-sm text-slate-600">
          <span className="mb-1 block">Kaydı alan WhatsApp hattı</span>
          <select className={field} value={draft.brandCode} onChange={(e) => setDraft({ ...draft, brandCode: e.target.value })}>
            {data.brands.map((b) => (
              <option key={b.code} value={b.code}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <a href="/api/signup/qr.png" target="_blank" rel="noreferrer" className="rounded-lg border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50">
          QR görselini aç / indir
        </a>
        <a href="/kayit" target="_blank" rel="noreferrer" className="rounded-lg border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50">
          Sayfayı gör
        </a>
      </div>

      <label className="mt-3 block text-sm text-slate-600">
        <span className="mb-1 block">Kayıt tamamlanınca giden mesaj</span>
        <textarea className={`${field} w-full`} rows={3} maxLength={700} value={draft.doneText} onChange={(e) => setDraft({ ...draft, doneText: e.target.value })} />
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button disabled={busy} onClick={() => void save({ ...draft, enabled: data.settings.enabled })} className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-40">
          Kaydet
        </button>
        <button type="button" onClick={() => setDraft({ ...draft, doneText: data.defaultDoneText })} className="rounded-lg border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50">
          Varsayılan mesaj
        </button>
        {msg && <span className={`text-sm ${msg.ok ? "text-green-700" : "text-red-600"}`}>{msg.text}</span>}
      </div>

      <p className="mt-4 text-sm text-slate-600">
        Tamamlanan: <b>{c.completed}</b> · Süren: <b>{c.inProgress}</b> · POS bekleyen: <b>{c.pendingPos}</b> · POS&apos;a yazılamayan: <b className={c.failedPos ? "text-red-600" : ""}>{c.failedPos}</b>
      </p>
      {data.recent.length > 0 && (
        <ul className="mt-2 divide-y divide-slate-100 text-sm">
          {data.recent.map((r) => (
            <li key={r.id} className="py-2">
              <p>
                <b>{r.name}</b> · {r.phone}
                <span className={`ml-2 rounded-full px-2 py-0.5 text-xs ${r.posStatus === "SENT" ? "bg-green-100 text-green-800" : r.posStatus === "FAILED" ? "bg-red-100 text-red-700" : "bg-slate-200 text-slate-700"}`}>{POS_LABEL[r.posStatus] ?? r.posStatus}</span>
              </p>
              <p className="text-slate-600">
                {r.address}
                {r.area && ` · ${r.area}`}
                {r.area && !r.areaVerified && <span className="text-amber-700"> (mahalle doğrulanmadı)</span>}
              </p>
              <p className="text-xs text-slate-500">
                {new Date(r.completedAt).toLocaleString("tr-TR")} · Kampanya izni: {r.marketing === true ? "var" : r.marketing === false ? "yok" : "yanıtlanmadı"}
                {r.posError && ` · ${r.posError}`}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
