import { useState, type CSSProperties } from 'react';
import {
  APP_ICON_ASSET_ID_REGEX,
  APP_ICON_FINISHES,
  APP_ICON_GLYPHS,
  APP_ICON_TONES,
  AppIconSpecSchema,
  type AppIconGlyph,
  type AppIconSpec,
  type AppIconTone,
} from '@ailora/protocol';
import {
  Bell,
  BookOpen as Book,
  Box as Cube,
  Calculator,
  Calendar as CalendarBlank,
  Camera,
  Check,
  Clock,
  Cloud,
  Code,
  Coffee,
  Coins,
  Compass,
  CupSoda as TeaBag,
  Feather,
  Film as FilmSlate,
  Flag,
  Flame,
  Flower2 as Flower,
  Gift,
  Globe,
  Headphones,
  Heart,
  House,
  Key,
  Lamp,
  Layers as Stack,
  Leaf,
  Mail as Envelope,
  Map as MapTrifold,
  Moon,
  Mountain as Mountains,
  Music as MusicNotes,
  Palette,
  PenTool as PenNib,
  Puzzle as PuzzlePiece,
  ScrollText as Scroll,
  ShieldCheck,
  Ship as Boat,
  ShoppingBag,
  Sparkles as Sparkle,
  Star,
  StickyNote as Note,
  Sun,
  Terminal as TerminalWindow,
  TrendingUp as ChartLineUp,
  Trophy,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import type { BoardRecord } from '../lib/types.js';

export const APP_ICON_COMPONENTS: Readonly<Record<AppIconGlyph, LucideIcon>> = {
  book: Book,
  scroll: Scroll,
  pen: PenNib,
  feather: Feather,
  spark: Sparkle,
  calc: Calculator,
  chart: ChartLineUp,
  calendar: CalendarBlank,
  clock: Clock,
  check: Check,
  compass: Compass,
  map: MapTrifold,
  globe: Globe,
  sun: Sun,
  moon: Moon,
  cloud: Cloud,
  coffee: Coffee,
  tea: TeaBag,
  leaf: Leaf,
  flower: Flower,
  mountain: Mountains,
  music: MusicNotes,
  headphones: Headphones,
  camera: Camera,
  film: FilmSlate,
  palette: Palette,
  wallet: Wallet,
  coin: Coins,
  flame: Flame,
  heart: Heart,
  code: Code,
  terminal: TerminalWindow,
  layers: Stack,
  trophy: Trophy,
  bag: ShoppingBag,
  bell: Bell,
  shield: ShieldCheck,
  key: Key,
  home: House,
  lamp: Lamp,
  mail: Envelope,
  note: Note,
  puzzle: PuzzlePiece,
  cube: Cube,
  flag: Flag,
  gift: Gift,
  boat: Boat,
  star: Star,
  // Kitchen & Food (fallback to existing imported icons to avoid bundle bloat; primary assets are local WebP)
  pot: Flame,
  pan: Flame,
  bowl: Coffee,
  bread: Gift,
  croissant: Sun,
  cake: Gift,
  icecream: Sparkle,
  apple: Leaf,
  lemon: Sun,
  // Drinks & Home Living
  water: Cloud,
  bottle: TeaBag,
  wine: TeaBag,
  teapot: TeaBag,
  candle: Lamp,
  sofa: House,
  bed: Moon,
  bathtub: Cloud,
  window: Sun,
  // Plants, Animals & Nature
  plant: Leaf,
  cactus: Leaf,
  pine: Mountains,
  bamboo: Leaf,
  mushroom: Flower,
  cat: Heart,
  paw: Heart,
  bird: Feather,
  fish: Boat,
  // Weather & Cosmos
  umbrella: Cloud,
  raindrop: Cloud,
  snowflake: Sparkle,
  rainbow: Sun,
  wind: Feather,
  thermometer: Flame,
  lightning: Sparkle,
  planet: Globe,
  rocket: Flag,
  // Travel & Commute
  plane: Compass,
  train: MapTrifold,
  car: Compass,
  bike: Compass,
  bus: MapTrifold,
  luggage: ShoppingBag,
  tent: Mountains,
  passport: Book,
  anchor: Boat,
  // Productivity & Desk
  folder: Stack,
  clipboard: Note,
  archive: Cube,
  notebook: Book,
  diary: Book,
  bookmark: Scroll,
  paperclip: PenNib,
  pin: Flag,
  tag: Note,
  // Time, Search & Logic
  timer: Clock,
  hourglass: Clock,
  alarm: Bell,
  search: Compass,
  filter: Stack,
  scale: Calculator,
  magnet: PuzzlePiece,
  abacus: Calculator,
  ruler: PenNib,
  // Tools, Craft & Build
  wrench: Cube,
  hammer: Cube,
  scissors: PenNib,
  brush: Palette,
  pencil: PenNib,
  eraser: Note,
  gear: Cube,
  bolt: Key,
  tape: LayersCompat(),
  // Health & Wellness
  med: ShieldCheck,
  pill: Heart,
  bandaid: Heart,
  stethoscope: Heart,
  dumbbell: Trophy,
  sneaker: Flag,
  lotus: Flower,
  mat: Scroll,
  sleepmask: Moon,
  // Finance & Commerce
  receipt: Note,
  card: Wallet,
  bank: House,
  piggy: Coins,
  vault: ShieldCheck,
  diamond: Sparkle,
  percent: Calculator,
  briefcase: ShoppingBag,
  cart: ShoppingBag,
  // Tech & Data
  laptop: TerminalWindow,
  phone: Bell,
  tablet: Note,
  server: Stack,
  database: Stack,
  cpu: Code,
  wifi: Globe,
  battery: Flame,
  usb: Key,
  // Audio, Media & Play
  mic: Headphones,
  radio: MusicNotes,
  speaker: MusicNotes,
  piano: MusicNotes,
  guitar: MusicNotes,
  ticket: Scroll,
  gamepad: PuzzlePiece,
  dice: Cube,
  chess: Trophy,
  // Communication & Social
  chat: Envelope,
  mailbox: Envelope,
  megaphone: Bell,
  users: Heart,
  handshake: Heart,
  glasses: Book,
  crown: Trophy,
  medal: Trophy,
  balloon: Gift,
  // Fashion & Personal
  shirt: ShoppingBag,
  hat: Sun,
  scarf: Leaf,
  boot: Flag,
  wristwatch: Clock,
  ring: Sparkle,
  mirror: Sparkle,
  comb: Feather,
  perfume: Flower,
  // Study & Science
  grad: Book,
  flask: Sparkle,
  microscope: Compass,
  telescope: Star,
  atom: Globe,
  dna: Code,
  bookshelf: Book,
  dictionary: Book,
  newspaper: Scroll,
  // Scenic & Calm Desk
  lighthouse: Lamp,
  bridge: MapTrifold,
  torii: Flag,
  castle: House,
  windmill: Sun,
  shell: Heart,
  pebble: Cube,
  inkpot: PenNib,
  lantern: Lamp,
};

function LayersCompat(): LucideIcon {
  return Stack;
}

const TONE_ALIASES: Readonly<Record<AppIconTone, string>> = {
  vermilion: 'vermilion',
  celadon: 'celadon',
  ochre: 'ochre',
  cobalt: 'cobalt',
  plum: 'plum',
  slate: 'slate',
  forest: 'forest',
  espresso: 'espresso',
};

export function parseStoredAppIcon(raw: unknown): AppIconSpec | null {
  const parsed = AppIconSpecSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function stableHash(value: string): number {
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic identity for apps that have not chosen an explicit `app_icon` yet.
 * Known semantic titles (including 素笺三篇 / 长卷 · 山居四时) intentionally land on distinct
 * glyph + pigment + finish combinations so existing apps immediately read as separate objects.
 */
export function deriveAppIconSpec(title: string, seed = ''): AppIconSpec {
  const t = `${title} ${seed}`.toLowerCase();
  if (/食谱|炖汤|喝汤|煲汤|汤谱|煮菜|炒菜|做菜|烹饪|火锅|pot|recipe|cook/.test(t))
    return { glyph: 'pot', tone: 'vermilion', finish: 'matte' };
  if (/煎蛋|早餐|平底锅|pan|skillet|egg/.test(t))
    return { glyph: 'pan', tone: 'slate', finish: 'matte' };
  if (/拉面|拌面|面条|米饭|拌饭|做饭|饭碗|汤碗|面碗|外卖|午餐|晚餐|bowl|ramen|noodle/.test(t))
    return { glyph: 'bowl', tone: 'ochre', finish: 'matte' };
  if (/面包|烘焙|吐司|bread|bakery|bake/.test(t))
    return { glyph: 'bread', tone: 'ochre', finish: 'matte' };
  if (/牛角|可颂|早点|croissant|pastry/.test(t))
    return { glyph: 'croissant', tone: 'ochre', finish: 'matte' };
  if (/蛋糕|甜品|甜点|cake|dessert/.test(t))
    return { glyph: 'cake', tone: 'plum', finish: 'matte' };
  if (/冰淇淋|雪糕|gelato|ice.?cream/.test(t))
    return { glyph: 'icecream', tone: 'plum', finish: 'matte' };
  if (/苹果|水果|apple|fruit/.test(t))
    return { glyph: 'apple', tone: 'vermilion', finish: 'matte' };
  if (/柠檬|柑橘|维c|lemon|citrus/.test(t))
    return { glyph: 'lemon', tone: 'ochre', finish: 'matte' };
  if (/喝水|饮水|补水|水杯|water|hydrate/.test(t))
    return { glyph: 'water', tone: 'cobalt', finish: 'matte' };
  if (/保温杯|水壶|bottle|flask/.test(t))
    return { glyph: 'bottle', tone: 'forest', finish: 'matte' };
  if (/红酒|微醺|酒单|wine|cocktail/.test(t))
    return { glyph: 'wine', tone: 'plum', finish: 'matte' };
  if (/茶壶|泡茶|茶具|teapot|kyusu/.test(t))
    return { glyph: 'teapot', tone: 'celadon', finish: 'matte' };
  if (/蜡烛|香薰|candle|scent/.test(t)) return { glyph: 'candle', tone: 'ochre', finish: 'matte' };
  if (/沙发|客厅|家具|sofa|couch|chair/.test(t))
    return { glyph: 'sofa', tone: 'espresso', finish: 'matte' };
  if (/睡觉|助眠|午休|卧床|床头|bed|nap/.test(t))
    return { glyph: 'bed', tone: 'cobalt', finish: 'matte' };
  if (/泡澡|洗澡|浴室|bath/.test(t)) return { glyph: 'bathtub', tone: 'cobalt', finish: 'matte' };
  if (/窗户|采光|风景|window/.test(t)) return { glyph: 'window', tone: 'ochre', finish: 'matte' };
  if (/多肉|盆栽|绿植|浇花|plant|succulent/.test(t))
    return { glyph: 'plant', tone: 'forest', finish: 'matte' };
  if (/仙人掌|cactus/.test(t)) return { glyph: 'cactus', tone: 'forest', finish: 'matte' };
  if (/松树|森林|种树|pine|forest|tree/.test(t))
    return { glyph: 'pine', tone: 'forest', finish: 'matte' };
  if (/竹子|竹林|bamboo/.test(t)) return { glyph: 'bamboo', tone: 'celadon', finish: 'matte' };
  if (/蘑菇|菌|mushroom/.test(t)) return { glyph: 'mushroom', tone: 'vermilion', finish: 'matte' };
  if (/养猫|猫咪|撸猫|小猫|cat|kitty/.test(t))
    return { glyph: 'cat', tone: 'espresso', finish: 'matte' };
  if (/宠物|狗狗|爪印|pet|dog|paw/.test(t))
    return { glyph: 'paw', tone: 'vermilion', finish: 'matte' };
  if (/小鸟|飞鸟|观鸟|飞鸽|bird/.test(t)) return { glyph: 'bird', tone: 'cobalt', finish: 'matte' };
  if (/养鱼|金鱼|水族|锦鲤|钓鱼|fish|koi/.test(t))
    return { glyph: 'fish', tone: 'vermilion', finish: 'matte' };
  if (/雨伞|带伞|umbrella/.test(t)) return { glyph: 'umbrella', tone: 'cobalt', finish: 'matte' };
  if (/下雨|雨滴|降雨|raindrop|rain/.test(t))
    return { glyph: 'raindrop', tone: 'cobalt', finish: 'matte' };
  if (/下雪|雪花|冬季|snow/.test(t)) return { glyph: 'snowflake', tone: 'cobalt', finish: 'matte' };
  if (/彩虹|rainbow/.test(t)) return { glyph: 'rainbow', tone: 'ochre', finish: 'matte' };
  if (/微风|风速|大风|刮风|wind/.test(t)) return { glyph: 'wind', tone: 'slate', finish: 'matte' };
  if (/气温|体温|温度|thermometer|temp/.test(t))
    return { glyph: 'thermometer', tone: 'vermilion', finish: 'matte' };
  if (/闪电|雷电|lightning|flash/.test(t))
    return { glyph: 'lightning', tone: 'ochre', finish: 'matte' };
  if (/星球|天文|宇宙|星系|planet|space|orbit/.test(t))
    return { glyph: 'planet', tone: 'plum', finish: 'matte' };
  if (/火箭|发布|启动|发射|rocket|launch/.test(t))
    return { glyph: 'rocket', tone: 'vermilion', finish: 'matte' };
  if (/飞机|航班|机票|飞行|plane|flight|airport/.test(t))
    return { glyph: 'plane', tone: 'cobalt', finish: 'matte' };
  if (/高铁|火车|地铁|列车|train|subway|metro/.test(t))
    return { glyph: 'train', tone: 'celadon', finish: 'matte' };
  if (/汽车|开车|自驾|停车|car|drive|auto/.test(t))
    return { glyph: 'car', tone: 'forest', finish: 'matte' };
  if (/骑行|单车|自行车|bike|cycle/.test(t))
    return { glyph: 'bike', tone: 'vermilion', finish: 'matte' };
  if (/公交|巴士|通勤|bus|commute/.test(t)) return { glyph: 'bus', tone: 'ochre', finish: 'matte' };
  if (/行李|打包|出差|luggage|suitcase/.test(t))
    return { glyph: 'luggage', tone: 'espresso', finish: 'matte' };
  if (/露营|野营|帐篷|tent|camp/.test(t)) return { glyph: 'tent', tone: 'forest', finish: 'matte' };
  if (/护照|签证|出国|passport|visa/.test(t))
    return { glyph: 'passport', tone: 'cobalt', finish: 'matte' };
  if (/锚|港口|航运|anchor/.test(t)) return { glyph: 'anchor', tone: 'slate', finish: 'matte' };
  if (/文件夹|目录|资料夹|folder|dir/.test(t))
    return { glyph: 'folder', tone: 'ochre', finish: 'matte' };
  if (/剪贴板|清单板|检查表|clipboard/.test(t))
    return { glyph: 'clipboard', tone: 'espresso', finish: 'matte' };
  if (/归档|档案|收纳|archive|storage/.test(t))
    return { glyph: 'archive', tone: 'slate', finish: 'matte' };
  if (/笔记本|记事本|手账|notebook/.test(t))
    return { glyph: 'notebook', tone: 'celadon', finish: 'matte' };
  if (/日记|周记|私密本|diary|journal/.test(t))
    return { glyph: 'diary', tone: 'espresso', finish: 'matte' };
  if (/书签|稍后读|bookmark/.test(t))
    return { glyph: 'bookmark', tone: 'vermilion', finish: 'matte' };
  if (/回形针|附件|paperclip|attach/.test(t))
    return { glyph: 'paperclip', tone: 'slate', finish: 'matte' };
  if (/图钉|置顶|pin|tack/.test(t)) return { glyph: 'pin', tone: 'vermilion', finish: 'matte' };
  if (/标签|分类|tag|label/.test(t)) return { glyph: 'tag', tone: 'ochre', finish: 'matte' };
  if (/倒计时|秒表|厨房计时|timer|stopwatch/.test(t))
    return { glyph: 'timer', tone: 'vermilion', finish: 'matte' };
  if (/沙漏|等待|hourglass/.test(t)) return { glyph: 'hourglass', tone: 'ochre', finish: 'matte' };
  if (/闹钟|早起|唤醒|alarm|wake/.test(t))
    return { glyph: 'alarm', tone: 'celadon', finish: 'matte' };
  if (/搜索|查找|检索|放大镜|search|find|lookup/.test(t))
    return { glyph: 'search', tone: 'cobalt', finish: 'matte' };
  if (/筛选|过滤|漏斗|filter|funnel/.test(t))
    return { glyph: 'filter', tone: 'cobalt', finish: 'matte' };
  if (/天平|权衡|决策|对比|scale|balance|decide/.test(t))
    return { glyph: 'scale', tone: 'ochre', finish: 'matte' };
  if (/磁铁|吸引|magnet/.test(t)) return { glyph: 'magnet', tone: 'vermilion', finish: 'matte' };
  if (/算盘|心算|abacus/.test(t)) return { glyph: 'abacus', tone: 'espresso', finish: 'matte' };
  if (/尺子|测量|尺寸|ruler|measure/.test(t))
    return { glyph: 'ruler', tone: 'ochre', finish: 'matte' };
  if (/扳手|维修|配置|工具箱|wrench|fix|repair/.test(t))
    return { glyph: 'wrench', tone: 'slate', finish: 'matte' };
  if (/锤子|装修|木工|hammer|build/.test(t))
    return { glyph: 'hammer', tone: 'espresso', finish: 'matte' };
  if (/剪刀|剪辑|裁剪|scissors|cut|trim/.test(t))
    return { glyph: 'scissors', tone: 'vermilion', finish: 'matte' };
  if (/画笔|刷子|涂鸦|brush|paint/.test(t))
    return { glyph: 'brush', tone: 'celadon', finish: 'matte' };
  if (/铅笔|草稿|速写|pencil|sketch/.test(t))
    return { glyph: 'pencil', tone: 'ochre', finish: 'matte' };
  if (/橡皮|修改|擦除|eraser/.test(t))
    return { glyph: 'eraser', tone: 'vermilion', finish: 'matte' };
  if (/齿轮|设置|自动化|引擎|gear|cog|setting/.test(t))
    return { glyph: 'gear', tone: 'slate', finish: 'matte' };
  if (/螺栓|螺母|硬件|bolt|screw/.test(t)) return { glyph: 'bolt', tone: 'ochre', finish: 'matte' };
  if (/胶带|粘贴|手作|tape/.test(t)) return { glyph: 'tape', tone: 'ochre', finish: 'matte' };
  if (/药箱|急救|医疗|看病|med|first.?aid|health/.test(t))
    return { glyph: 'med', tone: 'vermilion', finish: 'matte' };
  if (/吃药|胶囊|保健品|维生素|pill|vitamin|medicine/.test(t))
    return { glyph: 'pill', tone: 'vermilion', finish: 'matte' };
  if (/创可贴|护理|bandaid|bandage/.test(t))
    return { glyph: 'bandaid', tone: 'ochre', finish: 'matte' };
  if (/听诊|体检|医生|stethoscope|doctor/.test(t))
    return { glyph: 'stethoscope', tone: 'slate', finish: 'matte' };
  if (/哑铃|健身|举铁|力量|dumbbell|gym|workout/.test(t))
    return { glyph: 'dumbbell', tone: 'slate', finish: 'matte' };
  if (/跑步|球鞋|步数|运动鞋|sneaker|run|jog/.test(t))
    return { glyph: 'sneaker', tone: 'celadon', finish: 'matte' };
  if (/瑜伽|莲花|冥想|正念|lotus|yoga|meditat/.test(t))
    return { glyph: 'lotus', tone: 'plum', finish: 'matte' };
  if (/瑜伽垫|拉伸|锻炼垫|mat/.test(t)) return { glyph: 'mat', tone: 'forest', finish: 'matte' };
  if (/眼罩|午睡|助眠|sleepmask/.test(t))
    return { glyph: 'sleepmask', tone: 'cobalt', finish: 'matte' };
  if (/小票|账单|发票|报销|receipt|invoice|bill/.test(t))
    return { glyph: 'receipt', tone: 'ochre', finish: 'matte' };
  if (/银行卡|信用卡|支付|card|credit|pay/.test(t))
    return { glyph: 'card', tone: 'cobalt', finish: 'matte' };
  if (/银行|存款|理财|bank|finance/.test(t))
    return { glyph: 'bank', tone: 'slate', finish: 'matte' };
  if (/存钱罐|储蓄|零钱|piggy/.test(t)) return { glyph: 'piggy', tone: 'plum', finish: 'matte' };
  if (/保险箱|金库|机密|vault|safe/.test(t))
    return { glyph: 'vault', tone: 'slate', finish: 'matte' };
  if (/钻石|宝石|精品|diamond|gem/.test(t))
    return { glyph: 'diamond', tone: 'cobalt', finish: 'matte' };
  if (/折扣|百分比|利率|汇率|percent|discount|rate/.test(t))
    return { glyph: 'percent', tone: 'vermilion', finish: 'matte' };
  if (/公文包|工作|职业|商务|briefcase|work/.test(t))
    return { glyph: 'briefcase', tone: 'espresso', finish: 'matte' };
  if (/购物车|买菜|采购|cart|grocery/.test(t))
    return { glyph: 'cart', tone: 'forest', finish: 'matte' };
  if (/电脑|笔记本电脑|桌面端|laptop|macbook|pc/.test(t))
    return { glyph: 'laptop', tone: 'slate', finish: 'matte' };
  if (/手机|电话|移动端|phone|mobile/.test(t))
    return { glyph: 'phone', tone: 'cobalt', finish: 'matte' };
  if (/平板|ipad|tablet/.test(t)) return { glyph: 'tablet', tone: 'slate', finish: 'matte' };
  if (/服务器|部署|运维|server|host/.test(t))
    return { glyph: 'server', tone: 'slate', finish: 'matte' };
  if (/数据库|表格库|sql|database|db/.test(t))
    return { glyph: 'database', tone: 'cobalt', finish: 'matte' };
  if (/芯片|算力|处理器|cpu|chip|gpu/.test(t))
    return { glyph: 'cpu', tone: 'slate', finish: 'matte' };
  if (/网络|wifi|无线|信号/.test(t)) return { glyph: 'wifi', tone: 'cobalt', finish: 'matte' };
  if (/电池|续航|充电|battery|power/.test(t))
    return { glyph: 'battery', tone: 'forest', finish: 'matte' };
  if (/u盘|备份盘|usb|drive/.test(t)) return { glyph: 'usb', tone: 'slate', finish: 'matte' };
  if (/麦克风|语音|录音|mic|voice|record/.test(t))
    return { glyph: 'mic', tone: 'plum', finish: 'matte' };
  if (/收音机|电台|广播|radio|fm/.test(t))
    return { glyph: 'radio', tone: 'ochre', finish: 'matte' };
  if (/音箱|音响|喇叭|speaker/.test(t)) return { glyph: 'speaker', tone: 'slate', finish: 'matte' };
  if (/钢琴|琴键|练琴|piano/.test(t)) return { glyph: 'piano', tone: 'espresso', finish: 'matte' };
  if (/吉他|弹唱|乐器|guitar/.test(t)) return { glyph: 'guitar', tone: 'ochre', finish: 'matte' };
  if (/电影票|演出|门票|票夹|ticket/.test(t))
    return { glyph: 'ticket', tone: 'vermilion', finish: 'matte' };
  if (/手柄|游戏机|电玩|gamepad|console/.test(t))
    return { glyph: 'gamepad', tone: 'plum', finish: 'matte' };
  if (/骰子|随机|抽签|dice|random/.test(t))
    return { glyph: 'dice', tone: 'vermilion', finish: 'matte' };
  if (/象棋|国际象棋|围棋|棋盘|下棋|chess/.test(t))
    return { glyph: 'chess', tone: 'espresso', finish: 'matte' };
  if (/聊天|对话|群聊|消息|chat|talk/.test(t))
    return { glyph: 'chat', tone: 'celadon', finish: 'matte' };
  if (/信箱|订阅|周刊|mailbox|newsletter/.test(t))
    return { glyph: 'mailbox', tone: 'vermilion', finish: 'matte' };
  if (/喇叭|公告|通知|广播|megaphone|announce/.test(t))
    return { glyph: 'megaphone', tone: 'vermilion', finish: 'matte' };
  if (/朋友|联系人|人脉|团队|users|contact|team/.test(t))
    return { glyph: 'users', tone: 'cobalt', finish: 'matte' };
  if (/合作|握手|协议|handshake|partner/.test(t))
    return { glyph: 'handshake', tone: 'ochre', finish: 'matte' };
  if (/眼镜|护眼|视力|glasses/.test(t))
    return { glyph: 'glasses', tone: 'espresso', finish: 'matte' };
  if (/皇冠|会员|vip|最佳|crown/.test(t)) return { glyph: 'crown', tone: 'ochre', finish: 'matte' };
  if (/奖牌|勋章|徽章|medal|badge/.test(t))
    return { glyph: 'medal', tone: 'ochre', finish: 'matte' };
  if (/气球|生日|派对|庆祝|balloon|party/.test(t))
    return { glyph: 'balloon', tone: 'vermilion', finish: 'matte' };
  if (/衣服|穿搭|衣橱|shirt|outfit|clothes/.test(t))
    return { glyph: 'shirt', tone: 'cobalt', finish: 'matte' };
  if (/帽子|防晒|hat|cap/.test(t)) return { glyph: 'hat', tone: 'ochre', finish: 'matte' };
  if (/围巾|保暖|scarf/.test(t)) return { glyph: 'scarf', tone: 'vermilion', finish: 'matte' };
  if (/靴子|鞋子|boot/.test(t)) return { glyph: 'boot', tone: 'espresso', finish: 'matte' };
  if (/手表|腕表|wristwatch/.test(t))
    return { glyph: 'wristwatch', tone: 'slate', finish: 'matte' };
  if (/戒指|纪念|首饰|ring|jewelry/.test(t))
    return { glyph: 'ring', tone: 'ochre', finish: 'matte' };
  if (/镜子|护肤|妆容|mirror|skincare/.test(t))
    return { glyph: 'mirror', tone: 'plum', finish: 'matte' };
  if (/梳子|理发|comb|hair/.test(t)) return { glyph: 'comb', tone: 'espresso', finish: 'matte' };
  if (/香水|气味|perfume|fragrance/.test(t))
    return { glyph: 'perfume', tone: 'plum', finish: 'matte' };
  if (/毕业|课程|学习|考试|grad|study|course|exam/.test(t))
    return { glyph: 'grad', tone: 'slate', finish: 'matte' };
  if (/实验|化学|烧瓶|flask|lab|chem/.test(t))
    return { glyph: 'flask', tone: 'celadon', finish: 'matte' };
  if (/显微镜|生物|科研|microscope|bio/.test(t))
    return { glyph: 'microscope', tone: 'cobalt', finish: 'matte' };
  if (/望远镜|观星|展望|telescope/.test(t))
    return { glyph: 'telescope', tone: 'cobalt', finish: 'matte' };
  if (/原子|物理|科学|atom|physics/.test(t))
    return { glyph: 'atom', tone: 'cobalt', finish: 'matte' };
  if (/基因|dna|生物信息/.test(t)) return { glyph: 'dna', tone: 'plum', finish: 'matte' };
  if (/书架|藏书|书单|bookshelf|library/.test(t))
    return { glyph: 'bookshelf', tone: 'espresso', finish: 'matte' };
  if (/词典|字典|百科|dictionary|glossary|wiki/.test(t))
    return { glyph: 'dictionary', tone: 'cobalt', finish: 'matte' };
  if (/报纸|新闻|资讯|早报|newspaper|news/.test(t))
    return { glyph: 'newspaper', tone: 'slate', finish: 'matte' };
  if (/灯塔|指引|海岸|lighthouse/.test(t))
    return { glyph: 'lighthouse', tone: 'vermilion', finish: 'matte' };
  if (/小桥|大桥|石桥|过桥|桥梁|bridge/.test(t))
    return { glyph: 'bridge', tone: 'slate', finish: 'matte' };
  if (/鸟居|神社|和风|torii/.test(t)) return { glyph: 'torii', tone: 'vermilion', finish: 'matte' };
  if (/城堡|幻想|故事|castle/.test(t)) return { glyph: 'castle', tone: 'ochre', finish: 'matte' };
  if (/风车|田园|windmill/.test(t)) return { glyph: 'windmill', tone: 'forest', finish: 'matte' };
  if (/贝壳|海边|沙滩|shell|beach/.test(t))
    return { glyph: 'shell', tone: 'vermilion', finish: 'matte' };
  if (/鹅卵石|石头|禅|pebble|zen|stone/.test(t))
    return { glyph: 'pebble', tone: 'slate', finish: 'matte' };
  if (/墨水|钢笔墨|书法|练字|inkpot|ink/.test(t))
    return { glyph: 'inkpot', tone: 'cobalt', finish: 'matte' };
  if (/灯笼|夜灯|纸灯|lantern/.test(t)) return { glyph: 'lantern', tone: 'ochre', finish: 'matte' };
  if (/长卷|卷轴|山居|四时|山水|画卷|scroll/.test(t)) {
    return { glyph: 'scroll', tone: 'ochre', finish: 'paper' };
  }
  if (/素笺|三篇|随笔|书册|文集|阅读|书|篇|日记|手记|笔记|doc|note|book/.test(t)) {
    return { glyph: 'book', tone: 'celadon', finish: 'paper' };
  }
  if (/计算|算盘|公式|calc|calculator/.test(t)) {
    return { glyph: 'calc', tone: 'cobalt', finish: 'matte' };
  }
  if (/图表|统计|数据|分析|报表|chart|report/.test(t)) {
    return { glyph: 'chart', tone: 'cobalt', finish: 'gloss' };
  }
  if (/清单|待办|打卡|任务|todo|checklist|task/.test(t)) {
    return { glyph: 'check', tone: 'forest', finish: 'matte' };
  }
  if (/日程|日历|排期|计划|calendar|schedule/.test(t)) {
    return { glyph: 'calendar', tone: 'vermilion', finish: 'matte' };
  }
  if (/计时|番茄|专注|clock|timer/.test(t)) {
    return { glyph: 'clock', tone: 'slate', finish: 'matte' };
  }
  if (/地图|旅行|行程|路线|导航|map|travel/.test(t)) {
    return { glyph: 'map', tone: 'forest', finish: 'gloss' };
  }
  if (/语言|单词|词典|翻译|世界|globe|language|dictionary/.test(t)) {
    return { glyph: 'globe', tone: 'cobalt', finish: 'gloss' };
  }
  if (/天气|日出|日落|晴天|weather|sunny/.test(t)) {
    return { glyph: 'sun', tone: 'ochre', finish: 'gloss' };
  }
  if (/夜晚|月亮|睡眠|夜色|moon|night|sleep/.test(t)) {
    return { glyph: 'moon', tone: 'slate', finish: 'gloss' };
  }
  if (/天气|云|cloud/.test(t)) {
    return { glyph: 'cloud', tone: 'slate', finish: 'paper' };
  }
  if (/咖啡|coffee/.test(t)) {
    return { glyph: 'coffee', tone: 'espresso', finish: 'gloss' };
  }
  if (/茶|tea/.test(t)) {
    return { glyph: 'tea', tone: 'forest', finish: 'paper' };
  }
  if (/植物|叶|园|leaf|plant|garden/.test(t)) {
    return { glyph: 'leaf', tone: 'forest', finish: 'paper' };
  }
  if (/花|flower|bloom/.test(t)) {
    return { glyph: 'flower', tone: 'plum', finish: 'paper' };
  }
  if (/山|徒步|户外|mountain|hike/.test(t)) {
    return { glyph: 'mountain', tone: 'forest', finish: 'matte' };
  }
  if (/音乐|歌|music|playlist|sound/.test(t)) {
    return { glyph: 'music', tone: 'plum', finish: 'gloss' };
  }
  if (/播客|耳机|headphone|podcast/.test(t)) {
    return { glyph: 'headphones', tone: 'espresso', finish: 'matte' };
  }
  if (/相册|照片|相机|摄影|photo|camera/.test(t)) {
    return { glyph: 'camera', tone: 'slate', finish: 'gloss' };
  }
  if (/视频|电影|短片|film|video/.test(t)) {
    return { glyph: 'film', tone: 'espresso', finish: 'gloss' };
  }
  if (/画|设计|配色|颜色|灵感|创意|design|palette/.test(t)) {
    return { glyph: 'palette', tone: 'plum', finish: 'gloss' };
  }
  if (/账本|记账|预算|钱包|费用|开销|wallet|budget|expense/.test(t)) {
    return { glyph: 'wallet', tone: 'ochre', finish: 'matte' };
  }
  if (/硬币|储蓄|存钱|coin|save/.test(t)) {
    return { glyph: 'coin', tone: 'ochre', finish: 'matte' };
  }
  if (/健康|运动|卡路里|健身|作息|flame|fitness/.test(t)) {
    return { glyph: 'flame', tone: 'vermilion', finish: 'gloss' };
  }
  if (/心情|情感|喜欢|heart|mood/.test(t)) {
    return { glyph: 'heart', tone: 'vermilion', finish: 'gloss' };
  }
  if (/代码|脚本|开发|调试|code|debug/.test(t)) {
    return { glyph: 'code', tone: 'slate', finish: 'matte' };
  }
  if (/终端|命令行|shell|terminal/.test(t)) {
    return { glyph: 'terminal', tone: 'slate', finish: 'matte' };
  }
  if (/看板|项目|流程|board|kanban|pipeline/.test(t)) {
    return { glyph: 'layers', tone: 'cobalt', finish: 'matte' };
  }
  if (/目标|成就|奖杯|trophy|goal|milestone/.test(t)) {
    return { glyph: 'trophy', tone: 'ochre', finish: 'gloss' };
  }
  if (/购物|愿望|手提袋|shopping|wishlist/.test(t)) {
    return { glyph: 'bag', tone: 'plum', finish: 'gloss' };
  }
  if (/提醒|闹钟|bell|reminder/.test(t)) {
    return { glyph: 'bell', tone: 'vermilion', finish: 'gloss' };
  }
  if (/安全|隐私|密码|shield|security/.test(t)) {
    return { glyph: 'shield', tone: 'forest', finish: 'matte' };
  }
  if (/钥匙|密钥|key|token/.test(t)) {
    return { glyph: 'key', tone: 'ochre', finish: 'matte' };
  }
  if (/家|住所|home|house/.test(t)) {
    return { glyph: 'home', tone: 'espresso', finish: 'paper' };
  }
  if (/台灯|书房|study|lamp/.test(t)) {
    return { glyph: 'lamp', tone: 'ochre', finish: 'paper' };
  }
  if (/邮件|消息|收件|mail|inbox/.test(t)) {
    return { glyph: 'mail', tone: 'cobalt', finish: 'paper' };
  }
  if (/便签|备忘|note|memo/.test(t)) {
    return { glyph: 'note', tone: 'plum', finish: 'paper' };
  }
  if (/游戏|拼图|解谜|puzzle|game/.test(t)) {
    return { glyph: 'puzzle', tone: 'plum', finish: 'gloss' };
  }
  if (/3d|cube|模型|积木/.test(t)) {
    return { glyph: 'cube', tone: 'cobalt', finish: 'matte' };
  }
  if (/旗帜|里程碑|flag/.test(t)) {
    return { glyph: 'flag', tone: 'vermilion', finish: 'matte' };
  }
  if (/礼物|赠送|gift/.test(t)) {
    return { glyph: 'gift', tone: 'vermilion', finish: 'gloss' };
  }
  if (/船|航海|boat|sail/.test(t)) {
    return { glyph: 'boat', tone: 'cobalt', finish: 'gloss' };
  }
  if (/星|精华|收藏|star|favorite/.test(t)) {
    return { glyph: 'star', tone: 'ochre', finish: 'gloss' };
  }
  if (/罗盘|探索|compass|explore/.test(t)) {
    return { glyph: 'compass', tone: 'cobalt', finish: 'gloss' };
  }
  if (/羽毛|轻记|feather/.test(t)) {
    return { glyph: 'feather', tone: 'celadon', finish: 'paper' };
  }
  if (/钢笔|书写|pen|writing/.test(t)) {
    return { glyph: 'pen', tone: 'espresso', finish: 'paper' };
  }
  const hash = stableHash(`${title}|${seed}`);
  const glyph = APP_ICON_GLYPHS[hash % APP_ICON_GLYPHS.length] ?? 'star';
  const tone = APP_ICON_TONES[(hash >>> 8) % APP_ICON_TONES.length] ?? 'slate';
  const finish = APP_ICON_FINISHES[(hash >>> 16) % APP_ICON_FINISHES.length] ?? 'paper';
  return { glyph, tone, finish };
}

/** Resolve a stored board `app_icon` or deterministically derive one from the board identity. */
export function resolveAppIconSpec(
  board: Pick<BoardRecord, 'id' | 'title' | 'slug' | 'config_json'>,
): AppIconSpec {
  let stored: unknown;
  try {
    const parsed = JSON.parse(board.config_json || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      stored = (parsed as Record<string, unknown>)['app_icon'];
    }
  } catch {
    stored = undefined;
  }
  const explicit = parseStoredAppIcon(stored);
  if (explicit) return explicit;
  return deriveAppIconSpec(board.title, board.slug || board.id);
}

export function resolveAppIconSpecFromConfig(
  title: string,
  configJson: string | undefined,
  seed = '',
): AppIconSpec {
  let stored: unknown;
  try {
    const parsed = JSON.parse(configJson || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      stored = (parsed as Record<string, unknown>)['app_icon'];
    }
  } catch {
    stored = undefined;
  }
  return parseStoredAppIcon(stored) ?? deriveAppIconSpec(title, seed);
}

export function safeAppIconAssetId(spec: AppIconSpec): string | null {
  const assetId = spec.asset_id;
  if (!assetId || !APP_ICON_ASSET_ID_REGEX.test(assetId)) return null;
  return assetId;
}

export interface AppSquircleIconProps {
  readonly spec: AppIconSpec;
  readonly size?: number;
  readonly className?: string | undefined;
  readonly label?: string | undefined;
}

const MAC_ICON_GRADIENTS: Readonly<
  Record<AppIconTone, { readonly top: string; readonly bottom: string; readonly shadow: string }>
> = {
  vermilion: { top: '#ff8a65', bottom: '#d83a2c', shadow: 'rgba(216, 58, 44, 0.38)' },
  celadon: { top: '#4fd1c5', bottom: '#0f766e', shadow: 'rgba(15, 118, 110, 0.36)' },
  ochre: { top: '#fbbf24', bottom: '#d97706', shadow: 'rgba(217, 119, 6, 0.38)' },
  cobalt: { top: '#60a5fa', bottom: '#2563eb', shadow: 'rgba(37, 99, 235, 0.38)' },
  plum: { top: '#c084fc', bottom: '#7c3aed', shadow: 'rgba(124, 58, 237, 0.38)' },
  slate: { top: '#64748b', bottom: '#334155', shadow: 'rgba(51, 65, 85, 0.36)' },
  forest: { top: '#4ade80', bottom: '#15803d', shadow: 'rgba(21, 128, 61, 0.36)' },
  espresso: { top: '#d4a373', bottom: '#7c4a21', shadow: 'rgba(124, 74, 33, 0.38)' },
};

/**
 * Dimensional ceramic/clay app icon identity for the top bookmark ribbon:
 * renders validated custom library assets (`asset_id`) first, otherwise serves the local
 * 256×256 WebP icon set (`/assets/app-icons/<glyph>.webp`) with a subtle crisp micro-rim,
 * falling back to a calm Phosphor glyph if an image fails to load.
 */
export function AppSquircleIcon({ spec, size = 44, className = '', label }: AppSquircleIconProps) {
  const safeSpec = parseStoredAppIcon(spec) ?? {
    glyph: 'star',
    tone: 'cobalt',
    finish: 'matte',
  };
  const GlyphIcon = APP_ICON_COMPONENTS[safeSpec.glyph] ?? Star;
  const assetId = safeAppIconAssetId(safeSpec);
  const [failedAssetId, setFailedAssetId] = useState<string | null>(null);
  const [failedGlyph, setFailedGlyph] = useState<string | null>(null);
  const showAsset = Boolean(assetId) && failedAssetId !== assetId;
  const showClay = !showAsset && failedGlyph !== safeSpec.glyph;
  const tone = TONE_ALIASES[safeSpec.tone];
  const grad = MAC_ICON_GRADIENTS[safeSpec.tone] ?? MAC_ICON_GRADIENTS.cobalt;
  return (
    <span
      className={`app-sq-icon app-sq-macos app-sq-tone-${tone} ${className}`.trim()}
      data-app-squircle="true"
      data-glyph={safeSpec.glyph}
      data-tone={safeSpec.tone}
      data-finish={safeSpec.finish}
      data-asset={showAsset ? 'true' : 'false'}
      data-clay={showClay ? 'true' : 'false'}
      style={
        {
          width: size,
          height: size,
          '--app-sq-size': `${size}px`,
          '--app-sq-top': grad.top,
          '--app-sq-bottom': grad.bottom,
          '--app-sq-shadow': grad.shadow,
        } as CSSProperties
      }
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {showAsset && assetId ? (
        <img
          className="app-sq-asset"
          src={`/api/library/${encodeURIComponent(assetId)}/raw`}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailedAssetId(assetId)}
        />
      ) : showClay ? (
        <img
          className="app-sq-asset app-sq-clay-img"
          src={`/assets/app-icons/${encodeURIComponent(safeSpec.glyph)}.webp`}
          alt=""
          loading="eager"
          decoding="async"
          onError={() => setFailedGlyph(safeSpec.glyph)}
        />
      ) : (
        <GlyphIcon
          className="app-sq-glyph app-sq-macos-glyph"
          size="56%"
          strokeWidth={2}
          aria-hidden="true"
        />
      )}
      {!showClay && !showAsset ? (
        <>
          <span className="app-sq-gloss-dome" aria-hidden="true" />
          <span className="app-sq-sheen" aria-hidden="true" />
        </>
      ) : null}
    </span>
  );
}
