import { redirect } from "next/navigation";

// Sayfanın adı "Giriş" oldu (/giris); basılı QR'lar eski adresi taşıdığı için yönlendirme kalır.
export default function OldSignupPage(): never {
  redirect("/giris");
}
