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
  Boat,
  Book,
  Calculator,
  CalendarBlank,
  Camera,
  ChartLineUp,
  Check,
  Clock,
  Cloud,
  Code,
  Coffee,
  Coins,
  Compass,
  Cube,
  Envelope,
  Feather,
  FilmSlate,
  Flag,
  Flame,
  Flower,
  Gift,
  Globe,
  Headphones,
  Heart,
  House,
  Key,
  Lamp,
  Leaf,
  MapTrifold,
  Moon,
  Mountains,
  MusicNotes,
  Note,
  Palette,
  PenNib,
  PuzzlePiece,
  Scroll,
  ShieldCheck,
  ShoppingBag,
  Sparkle,
  Stack,
  Star,
  Sun,
  TeaBag,
  TerminalWindow,
  Trophy,
  Wallet,
  type Icon,
} from '@phosphor-icons/react';
import type { BoardRecord } from '../lib/types.js';

export const APP_ICON_COMPONENTS: Readonly<Record<AppIconGlyph, Icon>> = {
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
};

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

const TONE_ACCENT_HEX: Readonly<Record<AppIconTone, string>> = {
  vermilion: '#C44530',
  celadon: '#1D7A5E',
  ochre: '#B08D57',
  cobalt: '#3D6EC4',
  plum: '#93587D',
  slate: '#7E8791',
  forest: '#0E5A47',
  espresso: '#A67C52',
};

const TONE_OBSIDIAN_BASE: Readonly<Record<AppIconTone, string>> = {
  vermilion: '#1B1817',
  celadon: '#161A19',
  ochre: '#1A1916',
  cobalt: '#17191C',
  plum: '#1A171B',
  slate: '#17181A',
  forest: '#161A18',
  espresso: '#1A1816',
};

// Glyphs whose signature Panel A architectural composition naturally lives on a dark anodized
// obsidian face; all others default to warm matte chalk porcelain when `finish === 'paper'`.
const OBSIDIAN_ARCHETYPE_GLYPHS = new Set<AppIconGlyph>([
  'scroll',
  'mountain',
  'map',
  'boat',
  'check',
  'layers',
  'calc',
  'cube',
  'puzzle',
  'code',
  'terminal',
  'music',
  'headphones',
  'moon',
  'compass',
  'globe',
  'bell',
  'shield',
  'key',
  'camera',
  'film',
]);

function renderPanelAArtwork(
  glyph: AppIconGlyph,
  tone: AppIconTone,
  isDarkBase: boolean,
  GlyphIcon: Icon,
) {
  const accent = TONE_ACCENT_HEX[tone];
  const rule = isDarkBase ? 'rgba(255, 255, 255, 0.14)' : '#C5BFB3';
  const strokeMain = isDarkBase ? 'rgba(255, 255, 255, 0.84)' : '#1D1C1A';
  const strokeSoft = isDarkBase ? 'rgba(255, 255, 255, 0.40)' : '#8D877B';

  switch (glyph) {
    case 'book':
    case 'note':
    case 'feather':
    case 'pen':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          <g stroke={rule} strokeWidth="1.15">
            <line x1="13" y1="0" x2="13" y2="64" />
            <line x1="17.5" y1="0" x2="17.5" y2="64" />
            <line x1="0" y1="45" x2="64" y2="45" />
            <line x1="0" y1="49.5" x2="64" y2="49.5" />
            <line x1="47" y1="0" x2="47" y2="19" />
            <line x1="47" y1="19" x2="64" y2="19" />
          </g>
          <line
            x1="24"
            y1="22"
            x2="40"
            y2="22"
            stroke={strokeSoft}
            strokeWidth="1.35"
            strokeLinecap="round"
          />
          <line
            x1="24"
            y1="29"
            x2="36"
            y2="29"
            stroke={strokeSoft}
            strokeWidth="1.35"
            strokeLinecap="round"
          />
          <circle cx="52.5" cy="54.5" r="3" fill={accent} />
        </svg>
      );
    case 'scroll':
    case 'mountain':
    case 'map':
    case 'boat':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="44" cy="20" r="4.2" fill={accent} />
          <path
            d="M-2 46 L17 26.5 L31 41 L43 28.5 L66 50"
            stroke={strokeMain}
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M-2 53 L14 38.5 L27 50 L39 40.5 L66 58"
            stroke={strokeSoft}
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'check':
    case 'layers':
    case 'bell':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          <line x1="10" y1="20" x2="54" y2="20" stroke={rule} strokeWidth="0.9" />
          <line x1="10" y1="32" x2="54" y2="32" stroke={rule} strokeWidth="0.9" />
          <line x1="10" y1="44" x2="54" y2="44" stroke={rule} strokeWidth="0.9" />
          <circle cx="16.5" cy="20" r="3.6" stroke={strokeSoft} strokeWidth="1.4" />
          <circle cx="16.5" cy="32" r="3.8" fill={accent} />
          <circle cx="16.5" cy="44" r="3.6" stroke={strokeSoft} strokeWidth="1.4" />
          <line
            x1="26"
            y1="20"
            x2="46"
            y2="20"
            stroke={strokeSoft}
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <line
            x1="26"
            y1="32"
            x2="51"
            y2="32"
            stroke={strokeMain}
            strokeWidth="1.9"
            strokeLinecap="round"
          />
          <line
            x1="26"
            y1="44"
            x2="43"
            y2="44"
            stroke={strokeSoft}
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'calendar':
    case 'flag':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="0"
            y="0"
            width="64"
            height="14"
            fill={isDarkBase ? 'rgba(255,255,255,0.06)' : '#EAE7E0'}
          />
          <g stroke={rule} strokeWidth="1.15">
            <line x1="16" y1="14" x2="16" y2="64" />
            <line x1="32" y1="14" x2="32" y2="64" />
            <line x1="48" y1="14" x2="48" y2="64" />
            <line x1="0" y1="14" x2="64" y2="14" />
            <line x1="0" y1="30" x2="64" y2="30" />
            <line x1="0" y1="46" x2="64" y2="46" />
          </g>
          <rect x="52.5" y="51.5" width="6.5" height="6.5" rx="1.4" fill={accent} />
        </svg>
      );
    case 'calc':
    case 'cube':
    case 'puzzle':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          {[20, 32, 44].map((cy, rIdx) =>
            [20, 32, 44].map((cx, cIdx) => {
              const isAccent = rIdx === 2 && cIdx === 2;
              return (
                <circle
                  key={`${cx}-${cy}`}
                  cx={cx}
                  cy={cy}
                  r={isAccent ? 4.4 : 3.4}
                  fill={isAccent ? accent : strokeSoft}
                  opacity={isAccent ? 1 : rIdx === 0 ? 0.96 : 0.72}
                />
              );
            }),
          )}
        </svg>
      );
    case 'code':
    case 'terminal':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M17 22 L28 32 L17 42"
            stroke={strokeMain}
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <rect x="33" y="38.5" width="15" height="3.2" rx="1.6" fill={accent} />
          <line x1="0" y1="12" x2="64" y2="12" stroke={rule} strokeWidth="1" />
        </svg>
      );
    case 'music':
    case 'headphones':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          {[
            [18, 28, 8],
            [25, 22, 20],
            [32, 16, 32],
            [39, 24, 16],
            [46, 29, 6],
          ].map(([x, y, h], idx) => (
            <rect
              key={x}
              x={(x ?? 0) - 1.6}
              y={y}
              width="3.2"
              height={h}
              rx="1.6"
              fill={idx === 2 ? accent : strokeMain}
              opacity={idx === 2 ? 1 : 0.72}
            />
          ))}
        </svg>
      );
    case 'chart':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          <g stroke={rule} strokeWidth="1">
            <line x1="10" y1="46" x2="54" y2="46" />
            <line x1="10" y1="32" x2="54" y2="32" />
            <line x1="10" y1="18" x2="54" y2="18" />
          </g>
          <path
            d="M12 43 L24 34 L34 38 L49 20"
            stroke={strokeMain}
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="49" cy="20" r="3.4" fill={accent} />
        </svg>
      );
    case 'compass':
    case 'globe':
      return (
        <svg
          className="app-sq-glyph app-sq-vector"
          viewBox="0 0 64 64"
          width="100%"
          height="100%"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="32" cy="32" r="19" stroke={rule} strokeWidth="1.2" />
          <line x1="32" y1="10" x2="32" y2="54" stroke={rule} strokeWidth="0.9" />
          <line x1="10" y1="32" x2="54" y2="32" stroke={rule} strokeWidth="0.9" />
          <path d="M26 38 L30 26 L38 26 L34 38 Z" stroke={strokeMain} strokeWidth="1.35" />
          <circle cx="38" cy="26" r="2.6" fill={accent} />
        </svg>
      );
    default:
      return (
        <>
          <svg
            className="app-sq-grid-bg"
            viewBox="0 0 64 64"
            width="100%"
            height="100%"
            fill="none"
            aria-hidden="true"
          >
            <line x1="0" y1="48" x2="64" y2="48" stroke={rule} strokeWidth="0.95" />
            <line x1="48" y1="0" x2="48" y2="64" stroke={rule} strokeWidth="0.95" />
            <circle cx="53.5" cy="53.5" r="2.4" fill={accent} />
          </svg>
          <GlyphIcon
            className="app-sq-glyph app-sq-monoline"
            size="52%"
            weight="regular"
            style={{ color: strokeMain }}
            aria-hidden="true"
          />
        </>
      );
  }
}

export interface AppSquircleIconProps {
  readonly spec: AppIconSpec;
  readonly size?: number;
  readonly className?: string | undefined;
  readonly label?: string | undefined;
}

/**
 * Panel A architectural hardware squircle identity: crisp matte chalk porcelain or anodized
 * obsidian vector geometry with ultra-fine hairlines and a single jewel pigment touch (zero
 * jelly bevels, zero pastel washes, zero blurry raster scaling). Supports validated local PNG/WebP.
 */
export function AppSquircleIcon({ spec, size = 44, className = '', label }: AppSquircleIconProps) {
  const safeSpec = parseStoredAppIcon(spec) ?? {
    glyph: 'star',
    tone: 'slate',
    finish: 'paper',
  };
  const GlyphIcon = APP_ICON_COMPONENTS[safeSpec.glyph] ?? Star;
  const assetId = safeAppIconAssetId(safeSpec);
  const [failedAssetId, setFailedAssetId] = useState<string | null>(null);
  const showAsset = Boolean(assetId) && failedAssetId !== assetId;
  const tone = TONE_ALIASES[safeSpec.tone];
  const isDarkBase =
    safeSpec.finish === 'matte' ||
    safeSpec.finish === 'gloss' ||
    OBSIDIAN_ARCHETYPE_GLYPHS.has(safeSpec.glyph);
  const baseBg = isDarkBase
    ? safeSpec.finish === 'gloss'
      ? TONE_OBSIDIAN_BASE[safeSpec.tone]
      : '#161618'
    : '#F6F5F1';
  return (
    <span
      className={`app-sq-icon app-sq-panel-a app-sq-finish-${safeSpec.finish} app-sq-tone-${tone} ${className}`.trim()}
      data-app-squircle="true"
      data-glyph={safeSpec.glyph}
      data-tone={safeSpec.tone}
      data-finish={safeSpec.finish}
      data-base={isDarkBase ? 'obsidian' : 'chalk'}
      data-asset={showAsset ? 'true' : 'false'}
      style={
        {
          width: size,
          height: size,
          '--app-sq-size': `${size}px`,
          '--app-sq-bg': baseBg,
          '--app-sq-accent': TONE_ACCENT_HEX[safeSpec.tone],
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
      ) : (
        renderPanelAArtwork(safeSpec.glyph, safeSpec.tone, isDarkBase, GlyphIcon)
      )}
      <span className="app-sq-sheen" aria-hidden="true" />
    </span>
  );
}
