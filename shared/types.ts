import type { Availability, ProductStatus } from "./availability";

export interface BrandDto {
  id: number;
  code: string;
  name: string;
  metaCatalogId: string | null;
  waSession: string | null;
  waPhoneNumberId: string | null;
  productCount: number;
  /** Suitable POS şubesine bağlı mı (eklenti siparişleri POS'a yazar) */
  posLinked: boolean;
}

export interface CategoryDto {
  id: number;
  name: string;
}

export interface ProductDto {
  id: number;
  brandId: number;
  /** Aynı yemeğin porsiyonlarını birleştirir (porsiyonsuzda null) */
  groupKey: string | null;
  /** "Yarım", "1,5 Pors."... (porsiyonsuzda null) */
  variantLabel: string | null;
  retailerId: string;
  name: string;
  description: string;
  priceKurus: number;
  priceText: string;
  categoryId: number;
  categoryName: string;
  imageUrl: string | null;
  status: ProductStatus;
  soldOutUntil: string | null;
  availability: Availability;
  sortOrder: number;
  onMeta: boolean;
  metaSyncState: "PENDING" | "SYNCED" | "ERROR";
  metaError: string | null;
  metaSyncedAt: string | null;
}

export interface MetaStatusDto {
  configured: boolean;
  publicBaseUrl: string | null;
  autoSync: boolean;
  counts: { pending: number; synced: number; error: number };
  /** Eşitlemeyi engelleyen eksikler (boşsa eşitleme yapılabilir). */
  blockers: string[];
}

export interface SyncSummaryDto {
  sent: number;
  synced: number;
  failed: number;
  skipped: number;
  errors: { retailerId: string; message: string }[];
}

export type OrderStatusDto = "NEW" | "PREPARING" | "ON_THE_WAY" | "DELIVERED" | "CANCELLED";

export interface OrderDto {
  id: number;
  brandId: number;
  status: OrderStatusDto;
  note: string;
  /** Liste fiyatı toplamı (indirim öncesi) */
  totalKurus: number;
  totalText: string;
  /** AWAITING_PAYMENT | AWAITING_ADDRESS: müşteriden bilgi bekleniyor; READY: personel işleyebilir */
  stage: "AWAITING_MERGE" | "AWAITING_NOTICE" | "AWAITING_OPTIONS" | "AWAITING_PAYMENT" | "AWAITING_ADDRESS" | "AWAITING_LOYALTY" | "READY";
  paymentLabel: string;
  discountPercent: number;
  discountText: string;
  /** Kampanya uygulandıysa açıklaması (boşsa yalnızca ödeme şekli indirimi) */
  discountNote: string;
  payableText: string;
  address: string;
  mapUrl: string | null;
  createdAt: string;
  paymentTypeId: number | null;
  customerId: number;
  /** Yalnızca Yeni ve Hazırlanıyor aşamasında personel siparişi düzenleyebilir */
  canEdit: boolean;
  /** Personel düzenledi ama müşteriye güncel özet henüz gönderilmedi */
  noticePending: boolean;
  /** Müşteri WhatsApp'tan bu siparişe ürün ekledi, personel henüz "Gördüm" demedi (uyarı + ses) */
  addedPending: boolean;
  /** POS'a yazıldıysa POS sipariş numarası ("#001") ya da personel elle girdiyse "elle" */
  posRef: string | null;
  /** Müşteriye son soru ne zaman gitti (yanıt bekleniyorsa) */
  promptedAt: string | null;
  /** Yanıt gelmediği için hatırlatma ne zaman gitti (5 dk sonra hâlâ yanıt yoksa otomatik iptal) */
  reminderSentAt: string | null;
  /** Personelin yaptığı değişiklikler, en yeni başta */
  changes: { text: string; createdAt: string }[];
  customer: { name: string | null; phone: string | null };
  items: { id: number; name: string; quantity: number; unitText: string; lineText: string; /** Müşterinin seçtiği seçenekler (ekstra ücretli olanlar fiyatıyla) */ options: string[]; /** Müşteri sonradan (yeni sepetle) ekledi */ added: boolean }[];
}

export interface OrderStatusResultDto {
  order: OrderDto;
  /** Müşteriye bildirim gitti mi; gitmediyse sebebi */
  notice: { sent: boolean; error?: string };
}

export interface MessageTemplateDto {
  key: string;
  label: string;
  hint: string;
  text: string;
  defaultText: string;
  isDefault: boolean;
}

export interface ChatConversationDto {
  brandId: number;
  brandName: string;
  customerId: number;
  name: string | null;
  phone: string | null;
  lastBody: string;
  lastType: string;
  lastDirection: "IN" | "OUT";
  lastAt: string;
  unread: number;
  /** Müşterinin son mesajından beri 24 saat geçmediyse serbest mesaj gönderilebilir (Telegram'da pencere yoktur, hep açık) */
  windowOpen: boolean;
  /** Müşteriye yanıtın gideceği kanal: son gelen mesajın kanalı */
  channel: "whatsapp" | "telegram";
}

export interface ChatMessageDto {
  id: number;
  channel: "whatsapp" | "telegram";
  direction: "IN" | "OUT";
  type: string;
  body: string;
  /** IN: RECEIVED (okunmadı), SEEN (panelde açıldı) | OUT: SENT, DELIVERED, READ, FAILED */
  status: string;
  error: string | null;
  orderId: number | null;
  createdAt: string;
}

export interface ChatThreadDto {
  customer: { id: number; name: string | null; phone: string | null };
  /** Yanıtın gideceği kanal */
  channel: "whatsapp" | "telegram";
  messages: ChatMessageDto[];
  windowOpen: boolean;
  windowEndsAt: string | null;
  /** Mesajın notuna eklenebileceği açık sipariş (yola çıkmamış, son 3 saatte verilmiş); since: bundan sonraki mesajlarda düğme görünür */
  noteOrder?: { id: number; note: string; since: string } | null;
}

import type { ChannelKind } from "./channels";

export interface PublicBrandDto {
  code: string;
  name: string;
  /** soon: bağlantısı henüz olmayan kanal; sayfada pasif "Çok yakında" düğmesi olarak görünür (href boş) */
  /** options: aynı kanalın birden çok hedefi (yol tarifi: Google ve Yandex Haritalar); varsa düğme bunlarla değiştirilir */
  channels: { kind: ChannelKind; label: string; href: string | null; soon?: boolean; options?: { label: string; href: string }[] }[];
}

/** Herkese açık menü (QR sayfasındaki "Menü"): kategoriler, ürünler ve porsiyon fiyatları */
export interface PublicMenuDto {
  code: string;
  name: string;
  categories: { name: string; group: string | null; items: { name: string; description: string; badge: string | null; variants: { label: string | null; priceKurus: number }[] }[] }[];
  notes: string[];
}

export interface ChannelDto {
  id: number;
  kind: ChannelKind;
  label: string;
  value: string;
  enabled: boolean;
  valueHint: string;
  valueType: "phone" | "url" | "place";
}

export interface ChannelListDto {
  brandCode: string;
  channels: ChannelDto[];
  landingUrl: string | null;
  brandUrl: string | null;
}

export interface ChannelStatsDto {
  days: number;
  landing: number;
  brandVisits: number;
  clicks: Record<string, number>;
}

export interface PaymentTypeDto {
  id: number;
  name: string;
  discountPercent: number;
  /** Siparişte gerçekten uygulanan oran: POS kampanyaları kullanılırken 0 (panelde "%15 indirim" yazmasın) */
  appliedPercent: number;
  enabled: boolean;
}

export interface RatingContextDto {
  brandName: string;
  /** Bu bağlantıyla zaten değerlendirme yapıldı */
  alreadyRated: boolean;
  /** Bağlantı bir siparişe bağlıysa o siparişin numarası */
  orderNo: number | null;
}

export interface RatingLinkDto {
  label: string;
  href: string;
}

export interface RatingResultDto {
  ok: true;
  low: boolean;
  /** Teşekkür ekranında herkese gösterilen dış yorum bağlantıları (Google) */
  links: RatingLinkDto[];
}

export interface RatingDto {
  id: number;
  orderId: number | null;
  taste: number;
  care: number;
  delivery: number;
  comment: string;
  name: string | null;
  phone: string | null;
  low: boolean;
  followUp: "NONE" | "PENDING" | "CALLED" | "RESOLVED";
  followNote: string;
  createdAt: string;
}

export interface RatingSummaryDto {
  days: number;
  count: number;
  lowCount: number;
  pendingCount: number;
  avgTaste: number | null;
  avgCare: number | null;
  avgDelivery: number | null;
}

export interface CustomerDto {
  id: number;
  name: string | null;
  phone: string | null;
  addressCount: number;
  orderCount: number;
  lastAddress: string | null;
}

export interface CustomerImportJobDto {
  id: string;
  state: "running" | "done" | "failed";
  fileName: string;
  stats: {
    read: number;
    invalidPhone: number;
    duplicateInFile: number;
    created: number;
    existing: number;
    namesFilled: number;
    addressesAdded: number;
    withoutAddress: number;
  };
  error: string | null;
}

/** Teslim sonrası puan hatırlatması ayarları (panelden) */
export interface PointsReminderSettings {
  enabled: boolean;
  /** Müşterinin son mesajından kaç saat sonra (1 - 23,5) */
  hours: number;
  /** Marka numarasının bir ayda gönderdiği WhatsApp mesajı bu sayıya ulaşınca hatırlatma durur */
  monthlyLimit: number;
  /** {ad}, {puan}, {tutar} yer tutucuları */
  text: string;
}

export interface PointsReminderDto {
  settings: PointsReminderSettings;
  defaultText: string;
  /** Yalnız Suitable API yönteminde çalışır */
  apiMode: boolean;
  /** Bu ay marka başına giden WhatsApp mesajı (panel kayıtları) */
  usage: { brand: string; sentThisMonth: number }[];
}

/** Masadaki QR ile müşteri kaydı ayarları */
export interface SignupSettings {
  enabled: boolean;
  /** Kaydın alındığı WhatsApp hattının markası (tek QR) */
  brandCode: string;
  /** Kayıt tamamlanınca müşteriye giden mesaj */
  doneText: string;
}

export interface SignupDto {
  settings: SignupSettings;
  defaultDoneText: string;
  /** QR'ın açtığı sayfa */
  url: string;
  /** WhatsApp numarası tanımlı markalar */
  brands: { code: string; name: string }[];
  counts: { completed: number; inProgress: number; pendingPos: number; failedPos: number };
  recent: { id: number; name: string; phone: string; address: string; area: string; areaVerified: boolean; marketing: boolean | null; completedAt: string; posStatus: string; posError: string }[];
}

export interface PublicSignupDto {
  /** Yeni kayıt açık mı (kapalıysa sayfada yalnız puan sorgulama görünür) */
  enabled: boolean;
  /** wa.me bağlantısı (metinsiz); hat tanımlı değilse null */
  whatsapp: string | null;
}

export interface CustomerRobotStatusDto {
  /** Sunucuda IMPORT_TOKEN tanımlı mı (robot erişimi açık mı) */
  configured: boolean;
  /** Robotun son bildirimi (başarılı ya da hata) */
  last: { at: string; ok: boolean; message: string } | null;
}

export interface BusinessInfoDto {
  legalName: string;
  address: string;
  email: string;
  phone: string;
  verbis: string;
}

export interface RetentionDto {
  messagesDays: number;
  ordersDays: number;
  ratingsDays: number;
}

export interface BusinessSettingsDto {
  info: BusinessInfoDto;
  retention: RetentionDto;
  /** İlk siparişte KVKK bilgilendirmesi + "Okudum, devam" düğmesi sorulsun mu */
  noticeStep: boolean;
  /** Zorunlu bilgiler (ünvan, adres, e-posta, telefon) dolu: gizlilik sayfaları yayında */
  ready: boolean;
  /** Ünvan/adres panelden girilmemiş; fişten alınan geçici varsayılanlar gösteriliyor */
  provisional: boolean;
  policyUrl: string | null;
  deletionUrl: string | null;
}

export interface LegalDto {
  ready: boolean;
  brandName: string;
  sections: { title: string; paragraphs: string[] }[];
  updatedNote: string;
}

export interface DeletionRequestDto {
  id: number;
  createdAt: string;
  phone: string;
  note: string;
  status: "PENDING" | "DONE" | "REJECTED";
  handledAt: string | null;
  handledNote: string;
  /** Bu telefonla kayıtlı müşteri sayısı */
  matchingCustomers: number;
}

export interface BackupDto {
  dir: string;
  keepDays: number;
  files: { name: string; kind: "db" | "uploads"; sizeBytes: number; createdAt: string }[];
  running: boolean;
  lastError: string | null;
  lastRunAt: string | null;
}

export interface OptionChoiceDto {
  id: number;
  name: string;
  extraKurus: number;
  priceText: string;
  enabled: boolean;
}

export interface OptionGroupDto {
  id: number;
  name: string;
  required: boolean;
  /** En fazla seçim (1: tek seçim) */
  maxSelect: number;
  enabled: boolean;
  choices: OptionChoiceDto[];
  /** Bu grubun sorulduğu ürünler */
  productIds: number[];
}

export interface StaffUserDto {
  id: number;
  username: string;
  role: "ADMIN" | "USER";
  active: boolean;
  createdAt: string;
}
