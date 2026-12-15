"use client";

import { useEffect, useState } from "react";
import type { PublicSignupDto } from "@shared/types";
import { POINTS_TEXT } from "@shared/points";

const SIGNUP_TEXT = "Kayıt olmak istiyorum.";
const REVIEW_BRANDS = [
  { code: "tandir", label: "Yerinde Tandır'ı değerlendirin" },
  { code: "pide", label: "Yerinde Pide'yi değerlendirin" },
];

/** Masadaki QR'ın açtığı sayfa: yeni kayıt ve puan sorgulama; ikisi de WhatsApp'ı hazır mesajla açar (numara WhatsApp'ta doğrulanır). */
export default function SignupLanding() {
  const [data, setData] = useState<PublicSignupDto | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    fetch("/api/public/signup")
      .then(async (r) => (r.ok ? setData((await r.json()) as PublicSignupDto) : setFailed(true)))
      .catch(() => setFailed(true));
  }, []);

  const link = (text: string) => `${data?.whatsapp}?text=${encodeURIComponent(text)}`;
  const button = "flex min-h-[5.5rem] w-full flex-col items-center justify-center gap-1 rounded-2xl px-5 py-4 text-center shadow-md active:scale-[0.98]";

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-xl flex-col gap-4 px-4 py-8">
      <header className="mb-2 text-center">
        <h1 className="text-3xl font-bold tracking-tight text-brand-700">Yerinde</h1>
        <p className="mt-2 text-lg text-slate-600">Menüye göz atın, üye olun, alışverişlerinizde puan kazanın.</p>
      </header>

      {!data && !failed && <p className="text-center text-slate-500">Yükleniyor…</p>}
      {failed && <p className="text-center text-red-700">Sayfa şu anda yüklenemedi. Lütfen biraz sonra tekrar deneyin.</p>}
      {data && !data.whatsapp && <p className="text-center text-slate-600">Üyelik çok yakında burada olacak.</p>}

      {data?.whatsapp && (
        <>
          {data.enabled && (
            <a href={link(SIGNUP_TEXT)} className={`${button} bg-[#128C7E] text-white`}>
              <span className="text-xl font-semibold">📝 Yeni kayıt</span>
              <span className="text-sm font-medium opacity-90">WhatsApp açılır, &quot;Gönder&quot;e basın</span>
            </a>
          )}
          <a href={link(POINTS_TEXT)} className={`${button} border-2 border-[#128C7E] bg-white text-[#0f6f64]`}>
            <span className="text-xl font-semibold">⭐ Puanımı sorgula</span>
            <span className="text-sm font-medium text-slate-600">WhatsApp açılır, &quot;Gönder&quot;e basın</span>
          </a>
        </>
      )}

      <a href="/menu" className={`${button} border-2 border-[#1f4a3b] bg-[#1f4a3b] text-[#f4ecd8]`}>
        <span className="text-xl font-semibold">🍽️ Menü</span>
        <span className="text-sm font-medium opacity-90">Kategorilere göz atın, fiyatları görün</span>
      </a>

      <nav aria-label="Bizi değerlendirin" className="mt-4 flex flex-col gap-2 border-t border-slate-200 pt-4">
        {REVIEW_BRANDS.map((b) => (
          <a key={b.code} href={`/m/${b.code}/degerlendir`} className="flex min-h-12 w-full items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-3 text-center font-medium text-slate-700 active:scale-[0.98]">
            ⭐ {b.label}
          </a>
        ))}
      </nav>
    </main>
  );
}
