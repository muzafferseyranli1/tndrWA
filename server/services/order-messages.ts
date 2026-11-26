import type { Brand, Customer, Order, PrismaClient } from "@prisma/client";
import { formatTRY } from "../../shared/money";
import type { OrderStatus } from "./orders";
import { recordOutbound } from "./outbound";
import { addrOf, type Messenger } from "./messenger";

export type MessageKey = OrderStatus | "WELCOME" | "ASK_ADDRESS" | "CONFIRM_ADDRESS" | "CHOOSE_ADDRESS" | "CONFIRMED" | "ORDER_UPDATED" | "CLOSED" | "PREORDER" | "MIN_BASKET" | "ORDER_REMINDER" | "ORDER_TIMEOUT" | "KVKK_NOTICE" | "MERGE_ASK" | "MERGE_DONE" | "MERGE_REMINDER" | "MERGE_TIMEOUT" | "CAMPAIGN_APPLIED";
export const MESSAGE_KEYS: MessageKey[] = ["WELCOME", "KVKK_NOTICE", "CLOSED", "PREORDER", "MIN_BASKET", "NEW", "ASK_ADDRESS", "CONFIRM_ADDRESS", "CHOOSE_ADDRESS", "CONFIRMED", "ORDER_REMINDER", "ORDER_TIMEOUT", "MERGE_ASK", "MERGE_DONE", "MERGE_REMINDER", "MERGE_TIMEOUT", "CAMPAIGN_APPLIED", "ORDER_UPDATED", "PREPARING", "ON_THE_WAY", "DELIVERED", "CANCELLED"];

/** Müşteriye giden varsayılan metinler. Ayarlar tablosunda marka başına `tpl.<marka>.<ANAHTAR>` ile değiştirilebilir. */
export const DEFAULT_TEMPLATES: Record<MessageKey, string> = {
  WELCOME: "Merhaba {ad}, hoş geldiniz! Menümüzü görmek için aşağıdaki düğmeye dokunabilirsiniz.\n\n{kvkk}",
  KVKK_NOTICE: "Merhaba {ad}, siparişinizi aldık (No: {no}). Kişisel verilerinizi korumayı önemsiyoruz: siparişinizi hazırlayıp teslim edebilmek için adınızı, telefonunuzu ve adresinizi KVKK kapsamında işliyoruz. Ayrıntılar aydınlatma metnimizde: {link}\n\nDevam etmek için \"Okudum, devam\" düğmesine basın.",
  CLOSED: "Merhaba {ad}, şu an kapalıyız. Çalışma saatlerimiz: {saatler}.\nBir sonraki açılış: {acilis}.\n\nSiparişleri açılıştan 1 saat önce almaya başlıyoruz, o saatten sonra tekrar yazabilirsiniz.",
  PREORDER: "Henüz açılmadık, {acilis} açılıyoruz. Siparişiniz kayıtlı; açılışla birlikte hazırlanmaya başlanır, teslimat açılıştan sonra yapılır.",
  MIN_BASKET: "Siparişiniz ({toplam}) minimum teslimat limitinin ({limit}) altında kalıyor. Siparişinizi getirebilmemiz için {eksik} değerinde daha ürün ekleyip sepeti yeniden göndermenizi rica ederiz.",
  NEW: "Merhaba {ad}, siparişinizi aldık (No: {no}). Sepet tutarı: {toplam}. Ödeme şeklinizi aşağıdan seçin. Nakit ve kapıda kredi kartı ödemelerinde %15 indirim uygulanır.\n\n{kvkk}",
  ASK_ADDRESS: "Teşekkürler. Teslimat adresinizi yazın ya da konumunuzu gönderin.",
  CONFIRM_ADDRESS: "Kayıtlı adresiniz:\n{adres}\n\nSiparişi bu adrese gönderelim mi?",
  CHOOSE_ADDRESS: "Siparişi hangi adrese gönderelim? Listeden seçebilir ya da yeni adres ekleyebilirsiniz.",
  CONFIRMED: "Siparişiniz onaylandı (No: {no}).\nÖdeme: {odeme}\nToplam: {toplam}\nİndirim: {indirim}\nÖdenecek tutar: {tutar}\nAdres: {adres}\n\nHazırlanmaya başlayınca haber vereceğiz.",
  ORDER_REMINDER: "⏳ Siparişinize (No: {no}) devam edebilmemiz için yukarıdaki soruyu yanıtlamanız gerekiyor. 5 dakika içinde yanıt alamazsak sipariş süreci duracaktır.",
  ORDER_TIMEOUT: "Yanıt alamadığımız için siparişiniz (No: {no}) sonlandırılmıştır. Yeniden sipariş vermek için aşağıdaki menüden sepetinizi gönderebilirsiniz.",
  MERGE_ASK: "Henüz yola çıkmamış bir siparişiniz var (No: {no}). Gönderdiğiniz ürünleri bu siparişe ekleyelim mi?\n\n{urunler}\n\nEklersek aynı adrese, aynı ödeme şekliyle birlikte getiririz.",
  MERGE_DONE: "Ürünleriniz siparişinize eklendi (No: {no}).\n\n{urunler}\n\nToplam: {toplam}\nİndirim: {indirim}\nÖdenecek tutar: {tutar}\nAdres: {adres}",
  MERGE_REMINDER: "⏳ Ürünleri siparişinize (No: {no}) ekleyebilmemiz için yukarıdaki soruyu yanıtlamanız gerekiyor. 5 dakika içinde yanıt alamazsak bu ürünler eklenmez; siparişiniz aynen devam eder.",
  MERGE_TIMEOUT: "Yanıt alamadığımız için gönderdiğiniz ürünler siparişinize eklenmedi. Siparişiniz (No: {no}) aynen devam ediyor. Yine de eklemek isterseniz aşağıdaki menüden sepetinizi yeniden gönderebilirsiniz.",
  ORDER_UPDATED: "Siparişiniz güncellendi (No: {no}).\n\n{urunler}\n\nToplam: {toplam}\nİndirim: {indirim}\nÖdenecek tutar: {tutar}\nAdres: {adres}",
  CAMPAIGN_APPLIED: "Siparişinize (No: {no}) kampanya uygulandı.\nİndirim: {indirim}\nÖdenecek tutar: {tutar}",
  PREPARING: "Siparişiniz alındı, hazırlanıyor (No: {no}).",
  ON_THE_WAY: "Siparişiniz yola çıktı (No: {no}). Afiyet olsun!",
  DELIVERED: "Siparişiniz teslim edildi (No: {no}). Afiyet olsun!\n\nBizi değerlendirirseniz çok seviniriz: {degerlendirme}\n\nAynı siparişi tekrar vermek için bize *1* yazmanız yeterli.",
  CANCELLED: "Siparişiniz (No: {no}) iptal edildi. Bilgi almak için bu hattan yazabilirsiniz.",
};

export type TemplateVars = { ad?: string | null; no?: number | null; toplam?: string; indirim?: string; tutar?: string; odeme?: string; adres?: string; degerlendirme?: string; urunler?: string; kvkk?: string; saatler?: string; acilis?: string; limit?: string; eksik?: string; link?: string };

/** Yer tutucuları doldurur; ad yoksa "Merhaba {ad}," gibi kalıplar düzgün kalsın diye boşluk ve virgül toparlanır. */
export function renderTemplate(template: string, vars: TemplateVars): string {
  const values: Record<string, string> = {
    ad: vars.ad?.trim() ?? "",
    no: vars.no == null ? "" : String(vars.no),
    toplam: vars.toplam ?? "",
    indirim: vars.indirim ?? "",
    tutar: vars.tutar ?? "",
    odeme: vars.odeme ?? "",
    adres: vars.adres ?? "",
    degerlendirme: vars.degerlendirme ?? "",
    urunler: vars.urunler ?? "",
    kvkk: vars.kvkk ?? "",
    saatler: vars.saatler ?? "",
    acilis: vars.acilis ?? "",
    limit: vars.limit ?? "",
    eksik: vars.eksik ?? "",
    link: vars.link ?? "",
  };
  // "Adres: {adres}" gibi tek değişkenli etiket satırında değer boşsa satırı hiç gösterme ("Adres:" boş kalmasın)
  const lines = template.split("\n").filter((line) => {
    const m = line.match(/^[^{}]*:\s*\{(\w+)\}\s*$/);
    return !(m && m[1] in values && values[m[1]] === "");
  });
  let out = lines.join("\n");
  for (const [key, value] of Object.entries(values)) out = out.replaceAll(`{${key}}`, value);
  return out
    .replace(/[ \t]+,/g, ",")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export interface NotifyResult {
  sent: boolean;
  /** Gönderilemediyse sebebi (panelde personele gösterilir) */
  error?: string;
}

export const templateKey = (brandCode: string, key: MessageKey) => `tpl.${brandCode}.${key}`;

export async function templateFor(db: PrismaClient, brandCode: string, key: MessageKey): Promise<string> {
  const row = await db.setting.findUnique({ where: { key: templateKey(brandCode, key) } });
  return row?.value?.trim() ? row.value : DEFAULT_TEMPLATES[key];
}

/** Siparişin tutarlarını yer tutucu değerlerine çevirir. */
export function orderVars(order: Order, customer: Pick<Customer, "name">, ratingUrl = ""): TemplateVars {
  const payable = order.totalKurus - order.discountKurus;
  return {
    ad: customer.name,
    no: order.id,
    toplam: formatTRY(order.totalKurus),
    indirim: order.discountKurus > 0 ? `-${formatTRY(order.discountKurus)} (${order.discountNote || `%${order.discountPercent}`})` : "yok",
    tutar: formatTRY(payable),
    odeme: order.paymentLabel,
    adres: order.address,
    degerlendirme: ratingUrl,
  };
}

/** Teslim sonrası müşteriye giden değerlendirme bağlantısı (sipariş başına tek kullanımlık anahtar içerir). */
export function ratingUrlFor(publicBaseUrl: string | null, brandCode: string, token: string | null): string {
  return publicBaseUrl && token ? `${publicBaseUrl}/m/${brandCode}/degerlendir?t=${token}` : "";
}

/** Teslim mesajına eklenecek puan satırı (Suitable: siparişin kazandırdığı puan ve güncel bakiye); boş dönerse eklenmez. */
let deliveryPointsProvider: ((orderId: number) => Promise<string>) | null = null;
export function setDeliveryPointsProvider(fn: ((orderId: number) => Promise<string>) | null): void {
  deliveryPointsProvider = fn;
}

/** Siparişin yeni durumunu müşteriye WhatsApp'tan bildirir. Hata fırlatmaz; sonucu döndürür (sipariş durumu yine de değişir). */
export async function notifyOrderStatus(
  db: PrismaClient,
  cloud: Messenger | null,
  order: Order & { brand: Brand; customer: Customer },
  status: OrderStatus | "CAMPAIGN_APPLIED",
  publicBaseUrl: string | null = null,
): Promise<NotifyResult> {
  if (!cloud) return { sent: false, error: "Mesaj gönderim kanalı tanımlı değil." };
  const a = addrOf(order.brand, order.customer, order.channel);
  if (!a) return { sent: false, error: order.channel === "telegram" ? "Müşterinin Telegram sohbeti yok." : !order.brand.waPhoneNumberId ? "Markanın Cloud API numara kimliği girilmemiş." : "Müşterinin telefon numarası yok (yalnızca Meta kullanıcı kimliği var)." };
  if (!(cloud.can?.(a[0]) ?? true)) return { sent: false, error: order.channel === "telegram" ? "Bu marka için Telegram botu tanımlı değil." : "WhatsApp gönderim jetonu tanımlı değil." };
  try {
    let text = renderTemplate(await templateFor(db, order.brand.code, status), orderVars(order, order.customer, ratingUrlFor(publicBaseUrl, order.brand.code, order.ratingToken)));
    if (status === "DELIVERED" && deliveryPointsProvider) {
      const points = await deliveryPointsProvider(order.id).catch(() => "");
      if (points) text = `${text}\n\n${points}`;
    }
    const id = await cloud.sendText(...a, text);
    await recordOutbound(db, { brandId: order.brandId, customerId: order.customerId, type: "text", body: text, waMessageId: id, orderId: order.id, channel: order.channel });
    return { sent: true };
  } catch (err) {
    return { sent: false, error: (err as Error).message };
  }
}
