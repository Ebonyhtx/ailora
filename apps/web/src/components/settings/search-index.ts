import type { LocaleCode } from '../../lib/types.js';

export type SettingsTabId = 'appearance' | 'models' | 'memory' | 'security' | 'usage' | 'devices';

export interface SettingsSearchEntry {
  readonly tab: SettingsTabId;
  readonly keywords: readonly string[];
  readonly labelZh: string;
  readonly labelEn: string;
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  {
    tab: 'appearance',
    labelZh: '称呼、纸墨主题、语言、字号与神态动效',
    labelEn: 'Display name, paper themes, language, font scale & motion',
    keywords: [
      '外观',
      '主题',
      '素笺',
      '青瓷',
      '夜读',
      '墨岩',
      '字号',
      '字体',
      '语言',
      '中文',
      'english',
      '称呼',
      '名字',
      '形象',
      '视频',
      '动效',
      'appearance',
      'theme',
      'font',
      'locale',
      'avatar',
    ],
  },
  {
    tab: 'models',
    labelZh: '模型提供方、连接协议、推理深度与分工',
    labelEn: 'Providers, protocol, reasoning effort & assignments',
    keywords: [
      '模型',
      '密钥',
      'api',
      'key',
      '协议',
      'base url',
      'url',
      'openai',
      'claude',
      'anthropic',
      'gemini',
      'deepseek',
      'ollama',
      '推理',
      '思考',
      '生图',
      '分工',
      'model',
      'provider',
      'protocol',
      'reasoning',
      'image',
    ],
  },
  {
    tab: 'memory',
    labelZh: '慢慢熟悉、记忆暂停、静谧时段与主动提醒分寸',
    labelEn: 'Memory pause, quiet hours & proactive reminders',
    keywords: [
      '记忆',
      '分寸',
      '熟悉',
      '关于你',
      '心性',
      '手稿',
      '暂停',
      '静谧',
      '夜间',
      '免打扰',
      '提醒',
      '上限',
      '整理',
      '打扫',
      'memory',
      'quiet',
      'reminder',
      'proactive',
      'housekeeping',
    ],
  },
  {
    tab: 'security',
    labelZh: '操作权限、长期放行与私密凭据',
    labelEn: 'Permissions, grants & personal credentials',
    keywords: [
      '安全',
      '权限',
      '放行',
      '授权',
      '凭据',
      '密码',
      '账号',
      '令牌',
      '网站',
      'security',
      'permission',
      'approval',
      'credential',
      'vault',
      'password',
    ],
  },
  {
    tab: 'usage',
    labelZh: '每日用量趋势、各层消耗与费用概览',
    labelEn: 'Daily usage trend, layer breakdown & cost summary',
    keywords: [
      '用量',
      '统计',
      'token',
      '费用',
      '花费',
      '缓存',
      '趋势',
      '图表',
      '对话',
      '路由',
      '执行',
      '巡检',
      'usage',
      'cost',
      'cache',
      'chart',
    ],
  },
  {
    tab: 'devices',
    labelZh: '设备配对、选择性 .zip 备份恢复与归零重置',
    labelEn: 'Devices, QR pairing, selective .zip backup & reset',
    keywords: [
      '设备',
      '配对',
      '扫码',
      '二维码',
      '备份',
      '导出',
      'zip',
      '恢复',
      '重置',
      '清空',
      '归零',
      'device',
      'pair',
      'qr',
      'backup',
      'restore',
      'reset',
    ],
  },
];

export function filterSettingsTabs(
  query: string,
  locale: LocaleCode,
): {
  readonly matchedTabs: ReadonlySet<SettingsTabId>;
  readonly matchedEntries: readonly SettingsSearchEntry[];
} {
  const q = query.trim().toLowerCase();
  if (!q) {
    return {
      matchedTabs: new Set<SettingsTabId>([
        'appearance',
        'models',
        'memory',
        'security',
        'usage',
        'devices',
      ]),
      matchedEntries: [],
    };
  }
  const matched = SETTINGS_SEARCH_INDEX.filter((entry) => {
    const label = (locale === 'en-US' ? entry.labelEn : entry.labelZh).toLowerCase();
    return label.includes(q) || entry.keywords.some((k) => k.toLowerCase().includes(q));
  });
  return {
    matchedTabs: new Set(matched.map((m) => m.tab)),
    matchedEntries: matched,
  };
}
