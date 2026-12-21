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

export interface AppSquircleIconProps {
  readonly spec: AppIconSpec;
  readonly size?: number;
  readonly className?: string | undefined;
  readonly label?: string | undefined;
}

/**
 * App-specific squircle identity: continuous corner squircle where supported, layered
 * satin/matte/porcelain gradients, polarity-aware inner highlight, tone-tinted shadow,
 * centered Phosphor duotone/fill glyph or a validated local library PNG/WebP asset.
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
  const glyphSize = Math.max(16, Math.round(size * 0.55));
  const tone = TONE_ALIASES[safeSpec.tone];
  return (
    <span
      className={`app-sq-icon app-sq-finish-${safeSpec.finish} app-sq-tone-${tone} ${className}`.trim()}
      data-app-squircle="true"
      data-glyph={safeSpec.glyph}
      data-tone={safeSpec.tone}
      data-finish={safeSpec.finish}
      data-asset={showAsset ? 'true' : 'false'}
      style={{ width: size, height: size, '--app-sq-size': `${size}px` } as CSSProperties}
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
        <GlyphIcon
          className="app-sq-glyph"
          size={glyphSize}
          weight={safeSpec.finish === 'paper' ? 'duotone' : 'fill'}
          aria-hidden="true"
        />
      )}
      <span className="app-sq-sheen" aria-hidden="true" />
    </span>
  );
}
