// Demo catalog for staging. Store names are invented on purpose: the sample photos
// (Unsplash, sources/Kho-anh-Vua-Ngon-Vua-Hoi) must never be paired with a real shop's name.
import { addDays, vnAt } from '../src/common/vn-time.js';

export type Category = 'bakery' | 'dinner' | 'vegetarian' | 'cafe' | 'convenience';

export interface SeedTemplate {
  name: string;
  description: string;
  originalPrice: number;
  salePrice: number;
  /** Storage prefix; the files are `<imagePath>/{lg,md,sm}.webp` in the media bucket. */
  imagePath: string;
  quantity: number;
}

export interface SeedStore {
  slug: string;
  name: string;
  category: Category;
  description: string;
  address: string;
  district: string;
  lat: number;
  lng: number;
  /** null = the app shows the category's default cover. */
  coverPath: string | null;
  pickup: [start: string, end: string];
  templates: SeedTemplate[];
}

export const SEED_STORES: SeedStore[] = [
  {
    slug: 'lo-banh-may-chieu',
    name: 'Lò Bánh Mây Chiều',
    category: 'bakery',
    description: 'Bánh mì và bánh ngọt nướng trong ngày.',
    address: '42 Lê Thánh Tôn, Phường Sài Gòn',
    district: 'Quận 1',
    lat: 10.7781,
    lng: 106.7019,
    coverPath: 'stores/bia-quan-01',
    pickup: ['19:00', '21:00'],
    templates: [
      { name: 'Túi bánh mì cuối ngày', description: 'Bánh mì ổ và bánh mì đặc ruột còn lại trong ngày.', originalPrice: 70000, salePrice: 29000, imagePath: 'bags/banh-01', quantity: 6 },
      { name: 'Túi bánh ngọt bất ngờ', description: 'Tart trái cây và bánh sô cô la, mỗi ngày một kiểu.', originalPrice: 110000, salePrice: 45000, imagePath: 'bags/banh-02', quantity: 4 },
      { name: 'Hộp bánh tủ kính', description: 'Các loại bánh ngọt trong tủ kính, giao ngẫu nhiên.', originalPrice: 95000, salePrice: 39000, imagePath: 'bags/banh-03', quantity: 5 },
    ],
  },
  {
    slug: 'tiem-banh-hat-de-nau',
    name: 'Tiệm Bánh Hạt Dẻ Nâu',
    category: 'bakery',
    description: 'Bánh nướng kiểu Pháp và sandwich.',
    address: '118 Võ Văn Tần, Phường Xuân Hòa',
    district: 'Quận 3',
    lat: 10.7745,
    lng: 106.6905,
    coverPath: 'stores/bia-quan-03',
    pickup: ['18:30', '20:30'],
    templates: [
      { name: 'Khay bánh nướng', description: 'Bánh nướng trên khay còn lại cuối ngày.', originalPrice: 80000, salePrice: 35000, imagePath: 'bags/banh-04', quantity: 5 },
      { name: 'Túi croissant', description: 'Croissant bơ và bánh sô cô la.', originalPrice: 90000, salePrice: 39000, imagePath: 'bags/banh-05', quantity: 6 },
      { name: 'Túi sandwich cắt lát', description: 'Bánh mì sandwich cắt lát, hợp cho bữa sáng hôm sau.', originalPrice: 60000, salePrice: 25000, imagePath: 'bags/banh-06', quantity: 8 },
    ],
  },
  {
    slug: 'bep-nha-suong-som',
    name: 'Bếp Nhà Sương Sớm',
    category: 'dinner',
    description: 'Cơm nhà nấu mỗi ngày, mâm nhiều món.',
    address: '25 Trần Quốc Thảo, Phường Võ Thị Sáu',
    district: 'Quận 3',
    lat: 10.7838,
    lng: 106.6869,
    coverPath: 'stores/bia-quan-09',
    pickup: ['19:30', '21:00'],
    templates: [
      { name: 'Mâm cơm nhà', description: 'Cơm, một món mặn, một món rau và canh trong ngày.', originalPrice: 85000, salePrice: 39000, imagePath: 'bags/bua-toi-01', quantity: 5 },
      { name: 'Hộp canh rau', description: 'Canh rau và món xào còn lại cuối ngày.', originalPrice: 60000, salePrice: 25000, imagePath: 'bags/bua-toi-03', quantity: 4 },
      { name: 'Cơm gà sốt mè', description: 'Cơm gà sốt mè, phần lớn.', originalPrice: 75000, salePrice: 35000, imagePath: 'bags/bua-toi-04', quantity: 6 },
    ],
  },
  {
    slug: 'com-chieu-ngo-nho',
    name: 'Cơm Chiều Ngõ Nhỏ',
    category: 'dinner',
    description: 'Cơm hộp và bánh mì kẹp cho dân văn phòng.',
    address: '9 Nguyễn Gia Trí, Phường Thạnh Mỹ Tây',
    district: 'Bình Thạnh',
    lat: 10.8035,
    lng: 106.7146,
    coverPath: null,
    pickup: ['19:00', '20:30'],
    templates: [
      { name: 'Túi bánh mì kẹp', description: 'Bánh mì kẹp thịt và rau, làm trong ngày.', originalPrice: 55000, salePrice: 25000, imagePath: 'bags/bua-toi-02', quantity: 6 },
      { name: 'Hộp cơm bento', description: 'Hộp cơm bento nhiều ngăn.', originalPrice: 90000, salePrice: 39000, imagePath: 'bags/bua-toi-05', quantity: 5 },
      { name: 'Khay món nhỏ', description: 'Khay các món ăn nhỏ để chia nhau.', originalPrice: 100000, salePrice: 45000, imagePath: 'bags/bua-toi-06', quantity: 3 },
    ],
  },
  {
    slug: 'bep-chay-la-sen-xanh',
    name: 'Bếp Chay Lá Sen Xanh',
    category: 'vegetarian',
    description: 'Món chay thanh đạm, nhiều rau củ.',
    address: '61 Trần Hưng Đạo, Phường Chợ Quán',
    district: 'Quận 5',
    lat: 10.7569,
    lng: 106.6825,
    coverPath: null,
    pickup: ['18:30', '20:00'],
    templates: [
      { name: 'Tô rau trộn', description: 'Rau trộn và sốt mè.', originalPrice: 65000, salePrice: 29000, imagePath: 'bags/mon-chay-01', quantity: 5 },
      { name: 'Tô rau củ', description: 'Rau củ luộc và xào.', originalPrice: 60000, salePrice: 25000, imagePath: 'bags/mon-chay-02', quantity: 5 },
      { name: 'Đậu hũ hành lá', description: 'Đậu hũ sốt hành lá kèm cơm.', originalPrice: 55000, salePrice: 25000, imagePath: 'bags/mon-chay-03', quantity: 6 },
    ],
  },
  {
    slug: 'ca-phe-gac-may',
    name: 'Cà Phê Gác Mây',
    category: 'cafe',
    description: 'Cà phê và bánh ăn kèm.',
    address: '33 Phan Xích Long, Phường Cầu Kiệu',
    district: 'Phú Nhuận',
    lat: 10.7995,
    lng: 106.6851,
    coverPath: 'stores/bia-quan-06',
    pickup: ['17:00', '19:00'],
    templates: [
      { name: 'Combo latte đá', description: 'Latte đá kèm một bánh ngọt còn lại trong ngày.', originalPrice: 75000, salePrice: 35000, imagePath: 'bags/ca-phe-01', quantity: 4 },
      { name: 'Combo cà phê kem', description: 'Cà phê đá kem kèm bánh.', originalPrice: 70000, salePrice: 32000, imagePath: 'bags/ca-phe-02', quantity: 4 },
      { name: 'Combo cà phê ly cao', description: 'Cà phê đá ly cao kèm bánh quy.', originalPrice: 60000, salePrice: 27000, imagePath: 'bags/ca-phe-03', quantity: 5 },
    ],
  },
  {
    slug: 'tap-hoa-dem-xanh',
    name: 'Tạp Hóa Đêm Xanh',
    category: 'convenience',
    description: 'Đồ ăn đóng gói cận date, còn hạn dùng.',
    address: '205 Ba Tháng Hai, Phường Hòa Hưng',
    district: 'Quận 10',
    lat: 10.7724,
    lng: 106.6703,
    coverPath: 'stores/bia-quan-08',
    pickup: ['20:00', '22:00'],
    templates: [
      { name: 'Túi sandwich cận date', description: 'Sandwich đóng gói, còn hạn trong ngày.', originalPrice: 50000, salePrice: 20000, imagePath: 'bags/tien-loi-01', quantity: 8 },
      { name: 'Túi ciabatta', description: 'Sandwich ciabatta đóng gói.', originalPrice: 60000, salePrice: 25000, imagePath: 'bags/tien-loi-02', quantity: 6 },
      { name: 'Túi sandwich cắt đôi', description: 'Sandwich cắt đôi, nhiều nhân.', originalPrice: 55000, salePrice: 22000, imagePath: 'bags/tien-loi-03', quantity: 6 },
    ],
  },
];

export interface SeedListing {
  storeSlug: string;
  templateName: string;
  serviceDate: string;
  quantityTotal: number;
  quantityLeft: number;
  pickupStart: Date;
  pickupEnd: Date;
}

/** Listings for `today` and the next day, so the demo catalog is never empty late at night. */
export function buildListings(stores: SeedStore[], today: string): SeedListing[] {
  return [today, addDays(today, 1)].flatMap((serviceDate) =>
    stores.flatMap((store) =>
      store.templates.map((t) => ({
        storeSlug: store.slug,
        templateName: t.name,
        serviceDate,
        quantityTotal: t.quantity,
        quantityLeft: t.quantity,
        pickupStart: vnAt(serviceDate, store.pickup[0]),
        pickupEnd: vnAt(serviceDate, store.pickup[1]),
      })),
    ),
  );
}

const SIZE_FOLDERS = { lg: 'chi-tiet', md: 'danh-sach', sm: 'nho' } as const;
const CATEGORY_FOLDER: Record<Category, string> = {
  bakery: 'banh',
  dinner: 'bua-toi',
  vegetarian: 'mon-chay',
  cafe: 'ca-phe',
  convenience: 'tien-loi',
};

export interface SeedImageFile {
  /** Path inside the photo library (sources/Kho-anh-Vua-Ngon-Vua-Hoi). */
  local: string;
  /** Object key in the media bucket. */
  key: string;
}

/** Every photo the seeded catalog needs, in all three sizes, plus the default images. */
export function seedImageFiles(stores: SeedStore[]): SeedImageFile[] {
  const sources = new Map<string, (folder: string) => string>();
  for (const store of stores) {
    for (const t of store.templates) {
      const id = t.imagePath.replace(/^bags\//, '');
      const group = id.replace(/-\d{2}$/, '');
      sources.set(t.imagePath, (f) => `tui/${group}/${f}/${id}.webp`);
    }
    if (store.coverPath) {
      const id = store.coverPath.replace(/^stores\//, '');
      sources.set(store.coverPath, (f) => `bia-quan/${f}/${id}.webp`);
    }
  }
  for (const [category, group] of Object.entries(CATEGORY_FOLDER)) {
    sources.set(`defaults/${category}`, (f) => `mac-dinh/${f}/mac-dinh-${group}.webp`);
  }
  sources.set('defaults/store', (f) => `mac-dinh/${f}/mac-dinh-bia-quan.webp`);

  return [...sources].flatMap(([prefix, local]) =>
    Object.entries(SIZE_FOLDERS).map(([size, folder]) => ({
      local: local(folder),
      key: `${prefix}/${size}.webp`,
    })),
  );
}
