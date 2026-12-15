/**
 * Masadaki basılı menüler (herkese açık /menu sayfası). Fiyatlar kasadaki hızlı satış (salon) fiyatlarıdır; dış kaynak
 * (paket servis) fiyatlarından farklıdır, bu yüzden sistemdeki ürün listesinden değil buradan gelir. Liste tarihi: 01 Aralık 2026.
 * Fiyat değişince bu dosya güncellenir.
 */
export interface PrintedItem {
  name: string;
  /** Küçük ve italik gösterilen içerik/açıklama */
  desc?: string;
  /** "Yeni" gibi ad yanındaki küçük etiket */
  badge?: string;
  /** Tek fiyat ya da porsiyon fiyatları */
  price: number | { label: string; price: number }[];
}
export interface PrintedCategory {
  name: string;
  /** Üst grup (örn. Kahvaltı): başlığın üstünde küçük yazılır */
  group?: string;
  note?: string;
  items: PrintedItem[];
}
export interface PrintedMenu {
  categories: PrintedCategory[];
  notes: string[];
}

const PIDE: PrintedMenu = {
  notes: [
    "*** Kuşbaşılı pide dışında tüm pideleri kapalı yaptırabilirsiniz.",
    "* Geleneksel pidelere peynir ekleyebilirsiniz. Fiyat farkı oluşmaz (Yağlı pide hariç).",
    "Pidelerimiz odun ateşinde pişmektedir. Tam buğday unu · 30 TL yumurta farkı · ortalama servis süresi 20 dakika.",
    "Liste fiyatları 01 Aralık 2026 tarihi itibarıyla güncellenmiştir. KDV ve tüm yasal vergiler dahil satış fiyatıdır.",
  ],
  categories: [
    {
      name: "Yerinde Pideler",
      items: [
        { name: "Yerinde Pide", price: 785, desc: "Dana kıyma, dana kuşbaşı, peynir, pastırma, kekik" },
        { name: "Kolbastı", price: 785, desc: "Kavrulmuş ıspanak, dana kuşbaşı, pastırma, peynir" },
        { name: "Patlıcan", price: 785, desc: "Hünkar beğendi, kavurma, peynir" },
        { name: "Bizim Köyün Pidesi (kapalı)", price: 695, desc: "Kavrulmuş patates, kıyma, harman peynir, karabiber, kekik" },
        { name: "Tullumi", price: 695, desc: "Sürmene tulum peyniri, yumurta ve maydanoz ile harmanlanmış" },
        { name: "Pide Paçanga (kapalı)", price: 795, desc: "Pastırma, kıyma, peynir, soğan, domates, çarli, kekik, karabiber" },
        { name: "Şefin Pidesi", price: 795, desc: "Dana kuşbaşı, domates, yeşil biber, pastırma, 2 adet yumurta sarısı" },
        { name: "XXXL", price: 875, desc: "Dana kavurma, karamelize soğan, mantar sos, cheddar peynir, jalapeno" },
        { name: "Yengen", badge: "Yeni", price: 795, desc: "Dana sucuk, peynir, salça" },
        { name: "Kuzumm", badge: "Yeni", price: 875, desc: "Kuzu tandır eti, beyaz soğan, közlenmiş yeşil biber, kimyon, karabiber" },
      ],
    },
    {
      name: "Geleneksel Pideler",
      items: [
        { name: "Yağlı (Yuvarlak)", price: 445, desc: "İki göz yumurta ve tereyağ; ek malzeme seçimi ile tatlandırabilirsiniz." },
        { name: "Kıymalı", price: 655, desc: "Kavrulmuş kıyma, soğan, maydanoz" },
        { name: "Peynirli", price: 655, desc: "Bize özel peynir karışımı ile hazırlanmaktadır." },
        { name: "Harman Peynirli", price: 655, desc: "Kolot, kaşar, telli, minci, tullumi, maydanoz" },
        { name: "Pastırmalı", price: 845 },
        { name: "Sucuklu", price: 795, desc: "Hamurun alt kısmına eser miktarda peynir konmaktadır." },
        { name: "Kavurmalı", price: 845, desc: "Dana kavurma" },
        { name: "Kuşbaşılı", price: 755, desc: "Dana kuşbaşı, domates, yeşil biber" },
        { name: "Karışık (Yuvarlak)", price: 795, desc: "Peynir, sucuk, kavurma, kıyma, pastırma, cheddar" },
      ],
    },
    {
      name: "Sebzeli Pideler",
      items: [
        { name: "Ispanak Harman Peynir", price: 595, desc: "Kavrulmuş ıspanak, 5 çeşit peynir, maydanoz" },
        { name: "Peynir ve Mantar", price: 655 },
        { name: "Köz Köz", price: 655, desc: "Hünkar beğendi, kırmızı köz biber, peynir" },
        { name: "Diyet", price: 655, desc: "Tam buğday hamur, beyaz peynir, maydanoz, domates, zeytin" },
        { name: "Bahçeden", price: 655, desc: "Peynir, domates, köy biber, mantar" },
      ],
    },
    {
      name: "Lahmacun",
      items: [
        { name: "Klasik", price: 275 },
        { name: "Tullumi", price: 475, desc: "Tullumi peynir, yumurta, maydanoz" },
        { name: "Patlıcan", price: 595, desc: "Hünkar beğendi, dana kavurma, peynir" },
        { name: "Ispanak Harman Peynir", price: 475, desc: "Kavrulmuş ıspanak ve beş çeşit peynir" },
      ],
    },
    {
      name: "Kuzu Tandır",
      items: [
        {
          name: "Karayaka Kuzu Tandır Porsiyon",
          price: [
            { label: "100 gr", price: 850 },
            { label: "150 gr", price: 1100 },
            { label: "200 gr", price: 1350 },
            { label: "500 gr", price: 3250 },
            { label: "1 kg", price: 6000 },
          ],
          desc: "Etsuyuna iri bulgur, soğan, domates ve közlenmiş patlıcan ile servis edilir",
        },
        { name: "Karayaka Kuzu Tandır Dürüm", price: 850, desc: "100 gr tandır, mantar sos, karamelize soğan veya soğan domates biber tablacı salatası ile" },
        { name: "Karayaka Kuzu Sandviç", price: 650, desc: "75 gr tandır, mantar sos, karamelize soğan" },
      ],
    },
    {
      name: "Ana Yemekler",
      items: [
        { name: "Güveçte Et Sote", price: 755 },
        { name: "Güveçte Sebzeli Yerinde Köfte", price: 745 },
      ],
    },
    {
      name: "Kahvaltı Tabakları",
      group: "Kahvaltı · tüm gün servis edilir",
      items: [
        {
          name: "All Star",
          price: [
            { label: "2-3 kişilik", price: 3250 },
            { label: "4 kişi", price: 3500 },
            { label: "5 kişi", price: 3750 },
            { label: "6 kişi", price: 4000 },
          ],
          desc: "Çakallı menemen, kuymak, dilediğin bir pideyi seç, patates kavurma, zeytinli söğüş, beyaz peynir, sucuk tava, limitsiz çay. 3 kişi dışında bu menüye dahil olan misafirlerimizden kişi başı 250 TL servis ücreti alınacaktır.",
        },
        { name: "Mini Kahvaltı Tabağı", price: 425, desc: "Beyaz peynir, domates, salatalık, siyah zeytin, tereyağ, bal, sahanda yumurta, 2 çay" },
        {
          name: "Kahvaltı Tabağı (1 Kişilik)",
          price: 765,
          desc: "Beyaz peynir, Sürmene tulum, telli peynir, kavrulmuş patates, söğüş, siyah zeytin, tereyağ, bal, sucuklu yumurta, pide ve limitsiz çay",
        },
        {
          name: "Pideli Kahvaltı (2 Kişilik)",
          price: [
            { label: "2 kişi", price: 1990 },
            { label: "3 kişi", price: 2240 },
            { label: "4 kişi", price: 2490 },
          ],
          desc: "Yarısı kıymalı, yarısı harman peynirli pide, beyaz peynir, tel peynir, köy peyniri, siyah ve yeşil zeytin karışımı, patates kavurma, söğüş, tereyağında sahanda yumurta, çilek reçeli, tereyağ, bal ve limitsiz çay. 2 kişi dışında bu menüye dahil olan misafirlerimizden kişi başı 250 TL servis ücreti alınacaktır.",
        },
        { name: "Kahvaltı Pidesi", price: 330 },
        { name: "Kahvaltı Pidesi Kıyma / Harman", price: 655 },
      ],
    },
    {
      name: "Sıcaklar",
      group: "Kahvaltı · tüm gün servis edilir",
      items: [
        { name: "Kuymak", price: 495 },
        { name: "Çakallı Menemen", price: 435 },
        { name: "Klasik Menemen", price: 435 },
        { name: "Muhlama", price: 485 },
        { name: "Sucuk Tava", price: 495 },
        { name: "Omlet", price: 495 },
        { name: "Özel Omlet", price: 495 },
        { name: "Sahanda Yumurta", price: 195 },
        { name: "Peynirli Yumurta", price: 455, desc: "Trabzon peyniri veya tullumi peyniri" },
        { name: "Trabzon Peynirli Yumurta", price: 455 },
        { name: "Tullumi Peynirli Yumurta", price: 455 },
        { name: "Kıymalı Yumurta", price: 455, desc: "Soğan içerir" },
        { name: "Sucuklu Yumurta", price: 475 },
        { name: "Pastırmalı Yumurta", price: 575 },
        { name: "Kavurmalı Yumurta", price: 575 },
        { name: "Yerinde Sahanda", price: 544.5 },
        { name: "Haşlanmış Yumurta", price: 60 },
        { name: "Patates Kavurma", price: 295 },
        { name: "Turşu Kavurma", price: 275 },
      ],
    },
    {
      name: "Soğuklar",
      group: "Kahvaltı · tüm gün servis edilir",
      items: [
        { name: "Bal Kaymak", price: 395 },
        { name: "Bal", price: [{ label: "Az", price: 80 }, { label: "1 porsiyon", price: 120 }] },
        { name: "Beyaz Peynir", price: 245 },
        { name: "Kolot Peynir", price: 245 },
        { name: "Telli Peynir", price: 245 },
        { name: "Tullumi Peynir", price: 245 },
        { name: "Peynir Tabağı", price: 625 },
        { name: "Siyah Zeytin", price: 225 },
        { name: "Yeşil Zeytin", price: 225 },
        { name: "Zeytinli Söğüş", price: 355 },
        { name: "Peynirli Söğüş", price: 435 },
        { name: "Yerinde Atom", price: 544.5 },
      ],
    },
    {
      name: "Salatalar",
      items: [
        { name: "Mevsim Salata", price: 275 },
        { name: "Çoban Salata", price: 275 },
        { name: "Söğüş", price: 225 },
        { name: "Turşu Kavurma", price: 275 },
      ],
    },
    {
      name: "Çorba",
      items: [
        { name: "Günün Çorbası", price: 195 },
        { name: "Düğün Çorbası", price: 395 },
      ],
    },
    {
      name: "Çocuklar",
      items: [
        { name: "Köfte Patates", price: 575 },
        { name: "Çikolatalı Pide", price: 355 },
        { name: "Mini Pide", price: 475, desc: "Kapalı kıyma, sucuk, kaşar" },
      ],
    },
    {
      name: "Tatlılar",
      items: [
        { name: "Karadeniz Burması", price: 295, desc: "Cevizli" },
        { name: "Fırın Sütlaç", price: 295 },
        { name: "Çikolatalı Pide", price: 355 },
      ],
    },
    {
      name: "İçecekler",
      items: [
        { name: "Ev Yapımı Ayran", price: 95 },
        { name: "Ayran - Şişe", price: 110 },
        { name: "Meşrubat", price: 130 },
        { name: "Su", price: 60 },
        { name: "Soda", price: 75 },
        { name: "Çay", price: 60 },
        { name: "Şalgam", price: 130 },
        { name: "Ev Yapımı Limonata", price: 175 },
        { name: "Taze Sıkılmış Portakal Suyu", price: 195 },
      ],
    },
  ],
};

/** Basılı menüsü tanımlı markalar; olmayan marka için sayfa "çok yakında" der (paket fiyatını salon fiyatı gibi göstermemek için). */
export const PRINTED_MENUS: Record<string, PrintedMenu> = { pide: PIDE };
