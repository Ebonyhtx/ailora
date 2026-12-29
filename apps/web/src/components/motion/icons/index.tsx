import {
  useEffect,
  useRef,
  type ComponentType,
  type CSSProperties,
  type ForwardRefExoticComponent,
  type HTMLAttributes,
  type RefAttributes,
} from 'react';
import { useAiloraMotion } from '../../../lib/motion-runtime.js';
import { AlignLeftIcon } from '../../icons/lucide-animated/align-left.js';
import { ArchiveIcon } from '../../icons/lucide-animated/archive.js';
import { ArrowLeftIcon } from '../../icons/lucide-animated/arrow-left.js';
import { ArrowRightIcon } from '../../icons/lucide-animated/arrow-right.js';
import { ArrowUpIcon } from '../../icons/lucide-animated/arrow-up.js';
import { BellIcon } from '../../icons/lucide-animated/bell.js';
import { BlocksIcon } from '../../icons/lucide-animated/blocks.js';
import { BookmarkIcon } from '../../icons/lucide-animated/bookmark.js';
import { BookmarkPlusIcon } from '../../icons/lucide-animated/bookmark-plus.js';
import { CalendarDaysIcon } from '../../icons/lucide-animated/calendar-days.js';
import { ChartLineIcon } from '../../icons/lucide-animated/chart-line.js';
import { CheckIcon } from '../../icons/lucide-animated/check.js';
import { ChevronDownIcon } from '../../icons/lucide-animated/chevron-down.js';
import { ChevronRightIcon } from '../../icons/lucide-animated/chevron-right.js';
import { ChevronUpIcon } from '../../icons/lucide-animated/chevron-up.js';
import { CircleHelpIcon } from '../../icons/lucide-animated/circle-help.js';
import { ClockIcon } from '../../icons/lucide-animated/clock.js';
import { CompassIcon } from '../../icons/lucide-animated/compass.js';
import { CopyIcon } from '../../icons/lucide-animated/copy.js';
import { CpuIcon } from '../../icons/lucide-animated/cpu.js';
import { DeleteIcon } from '../../icons/lucide-animated/delete.js';
import { DownloadIcon } from '../../icons/lucide-animated/download.js';
import { ExternalLinkIcon } from '../../icons/lucide-animated/external-link.js';
import { EyeIcon } from '../../icons/lucide-animated/eye.js';
import { FileCogIcon } from '../../icons/lucide-animated/file-cog.js';
import { FileTextIcon } from '../../icons/lucide-animated/file-text.js';
import { FolderCheckIcon } from '../../icons/lucide-animated/folder-check.js';
import { FolderOpenIcon } from '../../icons/lucide-animated/folder-open.js';
import { FolderPlusIcon } from '../../icons/lucide-animated/folder-plus.js';
import { HandIcon } from '../../icons/lucide-animated/hand.js';
import { HistoryIcon } from '../../icons/lucide-animated/history.js';
import { LayoutGridIcon } from '../../icons/lucide-animated/layout-grid.js';
import { LinkIcon } from '../../icons/lucide-animated/link.js';
import { LockIcon } from '../../icons/lucide-animated/lock.js';
import { Maximize2Icon } from '../../icons/lucide-animated/maximize-2.js';
import { MessageCircleMoreIcon } from '../../icons/lucide-animated/message-circle-more.js';
import { MicIcon } from '../../icons/lucide-animated/mic.js';
import { MonitorCheckIcon } from '../../icons/lucide-animated/monitor-check.js';
import { MoonIcon } from '../../icons/lucide-animated/moon.js';
import { PaletteIcon } from '../../icons/lucide-animated/palette.js';
import { PenToolIcon } from '../../icons/lucide-animated/pen-tool.js';
import { PlayIcon } from '../../icons/lucide-animated/play.js';
import { PlusIcon } from '../../icons/lucide-animated/plus.js';
import { RefreshCWIcon } from '../../icons/lucide-animated/refresh-cw.js';
import { RotateCCWIcon } from '../../icons/lucide-animated/rotate-ccw.js';
import { SearchIcon } from '../../icons/lucide-animated/search.js';
import { SettingsIcon } from '../../icons/lucide-animated/settings.js';
import { ShieldCheckIcon } from '../../icons/lucide-animated/shield-check.js';
import { SlidersHorizontalIcon } from '../../icons/lucide-animated/sliders-horizontal.js';
import { SparklesIcon } from '../../icons/lucide-animated/sparkles.js';
import { SquarePenIcon } from '../../icons/lucide-animated/square-pen.js';
import { SunIcon } from '../../icons/lucide-animated/sun.js';
import { UploadIcon } from '../../icons/lucide-animated/upload.js';
import { XIcon } from '../../icons/lucide-animated/x.js';
import { ArrowDownIcon } from '../../icons/lucide-animated/arrow-down.js';
import { ChevronLeftIcon } from '../../icons/lucide-animated/chevron-left.js';
import { EyeOffIcon } from '../../icons/lucide-animated/eye-off.js';
import { KeyIcon } from '../../icons/lucide-animated/key.js';
import { PauseIcon } from '../../icons/lucide-animated/pause.js';
import { UsersIcon } from '../../icons/lucide-animated/users.js';
import { WalletIcon } from '../../icons/lucide-animated/wallet.js';
import { BookTextIcon } from '../../icons/lucide-animated/book-text.js';
import { HeartPulseIcon } from '../../icons/lucide-animated/heart-pulse.js';
import { VolumeIcon } from '../../icons/lucide-animated/volume.js';
import { BadgeAlertIcon } from '../../icons/lucide-animated/badge-alert.js';
import { CircleCheckIcon } from '../../icons/lucide-animated/circle-check.js';
import { UndoIcon } from '../../icons/lucide-animated/undo.js';
import { RedoIcon } from '../../icons/lucide-animated/redo.js';
import { GitCompareIcon } from '../../icons/lucide-animated/git-compare.js';
import { BanIcon } from '../../icons/lucide-animated/ban.js';
import { CornerUpLeftIcon } from '../../icons/lucide-animated/corner-up-left.js';
import { GripIcon } from '../../icons/lucide-animated/grip.js';
import { CheckCheckIcon } from '../../icons/lucide-animated/check-check.js';
import { BookmarkXIcon } from '../../icons/lucide-animated/bookmark-x.js';
import { MaximizeIcon } from '../../icons/lucide-animated/maximize.js';
import { MinimizeIcon } from '../../icons/lucide-animated/minimize.js';
import { MessageSquareIcon } from '../../icons/lucide-animated/message-square.js';

export type MotionIconWeight = 'regular' | 'duotone' | 'fill';

export interface MotionIconProps {
  readonly size?: number;
  readonly weight?: MotionIconWeight | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly active?: boolean | undefined;
  readonly recording?: boolean | undefined;
  readonly 'aria-hidden'?: boolean | 'true' | 'false' | undefined;
}

interface LucideAnimatedHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface LucideAnimatedComponentProps extends HTMLAttributes<HTMLSpanElement> {
  size?: number;
}

type LucideAnimatedIcon = ForwardRefExoticComponent<
  LucideAnimatedComponentProps & RefAttributes<LucideAnimatedHandle>
>;

/**
 * Thin bridge around real MIT `lucide-animated` (pqoqubbw/icons) components.
 * Zero hand-drawn SVG paths: upstream Lucide geometry + Motion spring choreography.
 * Automatically triggers on the enclosing button/tab/card hover & press while honoring reduced motion.
 */
function createLaIcon(Icon: LucideAnimatedIcon, name: string): ComponentType<MotionIconProps> {
  function BridgedIcon({
    size = 18,
    weight = 'regular',
    className = '',
    style,
    active = false,
    recording = false,
    ...rest
  }: MotionIconProps) {
    const motion = useAiloraMotion();
    const wrapRef = useRef<HTMLSpanElement | null>(null);
    const iconRef = useRef<LucideAnimatedHandle | null>(null);

    useEffect(() => {
      const node = wrapRef.current;
      if (!node || motion.reduced) return;
      const target =
        node.closest('button, [role="tab"], .collection-item-card, .collection-card-list') ?? node;
      const start = () => {
        if (!motion.reduced) iconRef.current?.startAnimation();
      };
      const stop = () => iconRef.current?.stopAnimation();
      target.addEventListener('pointerenter', start);
      target.addEventListener('pointerleave', stop);
      target.addEventListener('pointerdown', start);
      return () => {
        target.removeEventListener('pointerenter', start);
        target.removeEventListener('pointerleave', stop);
        target.removeEventListener('pointerdown', start);
      };
    }, [motion.reduced]);

    useEffect(() => {
      if (recording && !motion.reduced) {
        iconRef.current?.startAnimation();
      } else if (!recording) {
        iconRef.current?.stopAnimation();
      }
    }, [recording, motion.reduced]);

    return (
      <span
        ref={wrapRef}
        className={`motion-icon motion-icon-${name} ${className}`.trim()}
        data-motion-icon={name}
        data-source="lucide-animated"
        data-motion-state={motion.reduced ? 'off' : 'on'}
        data-active={active ? 'true' : 'false'}
        data-weight={weight}
        data-recording={recording ? 'true' : 'false'}
        style={{ ...style, width: size, height: size, '--mi-size': `${size}px` } as CSSProperties}
        aria-hidden={rest['aria-hidden'] ?? true}
      >
        <Icon ref={iconRef} size={size} className="la-icon-inner" />
      </span>
    );
  }
  BridgedIcon.displayName = `LaIcon(${name})`;
  return BridgedIcon;
}

export const AnimatedChatCircle = /*#__PURE__*/ createLaIcon(MessageCircleMoreIcon, 'chat-circle');
export const AnimatedCompass = /*#__PURE__*/ createLaIcon(CompassIcon, 'compass');
export const AnimatedBookmark = /*#__PURE__*/ createLaIcon(BookmarkIcon, 'bookmark');
export const AnimatedMagnifyingGlass = /*#__PURE__*/ createLaIcon(SearchIcon, 'magnifying-glass');
export const AnimatedGearSix = /*#__PURE__*/ createLaIcon(SettingsIcon, 'gear-six');
export const AnimatedPlus = /*#__PURE__*/ createLaIcon(PlusIcon, 'plus');
export const AnimatedX = /*#__PURE__*/ createLaIcon(XIcon, 'x');
export const AnimatedTrash = /*#__PURE__*/ createLaIcon(DeleteIcon, 'trash');
export const AnimatedArrowUp = /*#__PURE__*/ createLaIcon(ArrowUpIcon, 'arrow-up');
export const AnimatedMicrophone = /*#__PURE__*/ createLaIcon(MicIcon, 'microphone');
export const AnimatedLock = /*#__PURE__*/ createLaIcon(LockIcon, 'lock');
export const AnimatedEye = /*#__PURE__*/ createLaIcon(EyeIcon, 'eye');
export const AnimatedSparkle = /*#__PURE__*/ createLaIcon(SparklesIcon, 'sparkle');
export const AnimatedCheck = /*#__PURE__*/ createLaIcon(CheckIcon, 'check');
export const AnimatedBell = /*#__PURE__*/ createLaIcon(BellIcon, 'bell');
export const AnimatedFootprints = /*#__PURE__*/ createLaIcon(HistoryIcon, 'footprints');
export const AnimatedPencil = /*#__PURE__*/ createLaIcon(SquarePenIcon, 'pencil');
export const AnimatedPenTool = /*#__PURE__*/ createLaIcon(PenToolIcon, 'pen-tool');
export const AnimatedCalendarDays = /*#__PURE__*/ createLaIcon(CalendarDaysIcon, 'calendar-days');
export const AnimatedClock = /*#__PURE__*/ createLaIcon(ClockIcon, 'clock');
export const AnimatedUpload = /*#__PURE__*/ createLaIcon(UploadIcon, 'upload');
export const AnimatedFolderOpen = /*#__PURE__*/ createLaIcon(FolderOpenIcon, 'folder-open');
export const AnimatedPalette = /*#__PURE__*/ createLaIcon(PaletteIcon, 'palette');
export const AnimatedCpu = /*#__PURE__*/ createLaIcon(CpuIcon, 'cpu');
export const AnimatedShieldCheck = /*#__PURE__*/ createLaIcon(ShieldCheckIcon, 'shield-check');
export const AnimatedChartLine = /*#__PURE__*/ createLaIcon(ChartLineIcon, 'chart-line');
export const AnimatedBlocks = /*#__PURE__*/ createLaIcon(BlocksIcon, 'blocks');
export const AnimatedMonitorCheck = /*#__PURE__*/ createLaIcon(MonitorCheckIcon, 'monitor-check');
export const AnimatedChevronUp = /*#__PURE__*/ createLaIcon(ChevronUpIcon, 'chevron-up');
export const AnimatedLayoutGrid = /*#__PURE__*/ createLaIcon(LayoutGridIcon, 'layout-grid');
export const AnimatedAlignLeft = /*#__PURE__*/ createLaIcon(AlignLeftIcon, 'align-left');
export const AnimatedFileText = /*#__PURE__*/ createLaIcon(FileTextIcon, 'file-text');
export const AnimatedFileCog = /*#__PURE__*/ createLaIcon(FileCogIcon, 'file-cog');
export const AnimatedPlay = /*#__PURE__*/ createLaIcon(PlayIcon, 'play');
export const AnimatedArchive = /*#__PURE__*/ createLaIcon(ArchiveIcon, 'archive');
export const AnimatedChevronRight = /*#__PURE__*/ createLaIcon(ChevronRightIcon, 'chevron-right');
export const AnimatedChevronDown = /*#__PURE__*/ createLaIcon(ChevronDownIcon, 'chevron-down');
export const AnimatedDownload = /*#__PURE__*/ createLaIcon(DownloadIcon, 'download');
export const AnimatedHand = /*#__PURE__*/ createLaIcon(HandIcon, 'hand');
export const AnimatedCopy = /*#__PURE__*/ createLaIcon(CopyIcon, 'copy');
export const AnimatedRotateCcw = /*#__PURE__*/ createLaIcon(RotateCCWIcon, 'rotate-ccw');
export const AnimatedRefreshCw = /*#__PURE__*/ createLaIcon(RefreshCWIcon, 'refresh-cw');
export const AnimatedArrowLeft = /*#__PURE__*/ createLaIcon(ArrowLeftIcon, 'arrow-left');
export const AnimatedArrowRight = /*#__PURE__*/ createLaIcon(ArrowRightIcon, 'arrow-right');
export const AnimatedExternalLink = /*#__PURE__*/ createLaIcon(ExternalLinkIcon, 'external-link');
export const AnimatedSlidersHorizontal = /*#__PURE__*/ createLaIcon(
  SlidersHorizontalIcon,
  'sliders-horizontal',
);
export const AnimatedSun = /*#__PURE__*/ createLaIcon(SunIcon, 'sun');
export const AnimatedMoon = /*#__PURE__*/ createLaIcon(MoonIcon, 'moon');
export const AnimatedFolderPlus = /*#__PURE__*/ createLaIcon(FolderPlusIcon, 'folder-plus');
export const AnimatedFolderCheck = /*#__PURE__*/ createLaIcon(FolderCheckIcon, 'folder-check');
export const AnimatedCircleHelp = /*#__PURE__*/ createLaIcon(CircleHelpIcon, 'circle-help');
export const AnimatedLink = /*#__PURE__*/ createLaIcon(LinkIcon, 'link');
export const AnimatedBookmarkPlus = /*#__PURE__*/ createLaIcon(BookmarkPlusIcon, 'bookmark-plus');
export const AnimatedMaximize2 = /*#__PURE__*/ createLaIcon(Maximize2Icon, 'maximize-2');
export const AnimatedArrowDown = /*#__PURE__*/ createLaIcon(ArrowDownIcon, 'arrow-down');
export const AnimatedChevronLeft = /*#__PURE__*/ createLaIcon(ChevronLeftIcon, 'chevron-left');
export const AnimatedEyeOff = /*#__PURE__*/ createLaIcon(EyeOffIcon, 'eye-off');
export const AnimatedKey = /*#__PURE__*/ createLaIcon(KeyIcon, 'key');
export const AnimatedPause = /*#__PURE__*/ createLaIcon(PauseIcon, 'pause');
export const AnimatedUsers = /*#__PURE__*/ createLaIcon(UsersIcon, 'users');
export const AnimatedWallet = /*#__PURE__*/ createLaIcon(WalletIcon, 'wallet');
export const AnimatedBookText = /*#__PURE__*/ createLaIcon(BookTextIcon, 'book-text');
export const AnimatedHeartPulse = /*#__PURE__*/ createLaIcon(HeartPulseIcon, 'heart-pulse');
export const AnimatedVolume = /*#__PURE__*/ createLaIcon(VolumeIcon, 'volume');
export const AnimatedBadgeAlert = /*#__PURE__*/ createLaIcon(BadgeAlertIcon, 'badge-alert');
export const AnimatedCircleCheck = /*#__PURE__*/ createLaIcon(CircleCheckIcon, 'circle-check');
export const AnimatedUndo = /*#__PURE__*/ createLaIcon(UndoIcon, 'undo');
export const AnimatedRedo = /*#__PURE__*/ createLaIcon(RedoIcon, 'redo');
export const AnimatedGitCompare = /*#__PURE__*/ createLaIcon(GitCompareIcon, 'git-compare');
export const AnimatedBan = /*#__PURE__*/ createLaIcon(BanIcon, 'ban');
export const AnimatedCornerUpLeft = /*#__PURE__*/ createLaIcon(CornerUpLeftIcon, 'corner-up-left');
export const AnimatedGrip = /*#__PURE__*/ createLaIcon(GripIcon, 'grip');
export const AnimatedCheckCheck = /*#__PURE__*/ createLaIcon(CheckCheckIcon, 'check-check');
export const AnimatedBookmarkX = /*#__PURE__*/ createLaIcon(BookmarkXIcon, 'bookmark-x');
export const AnimatedMaximize = /*#__PURE__*/ createLaIcon(MaximizeIcon, 'maximize');
export const AnimatedMinimize = /*#__PURE__*/ createLaIcon(MinimizeIcon, 'minimize');
export const AnimatedMessageSquare = /*#__PURE__*/ createLaIcon(
  MessageSquareIcon,
  'message-square',
);
