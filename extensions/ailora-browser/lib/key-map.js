/**
 * CDP keyboard mapping and localized browser-action labels for Ailora Browser Companion (ADR-0114).
 */

export const ACTION_LABELS = {
  snapshot: '正在查看当前网页…',
  scroll: '正在滑动浏览页面…',
  click: '正在点击页面元素…',
  type: '正在输入内容…',
  press_key: '正在发送按键…',
  select_option: '正在选择下拉选项…',
  hover: '正在悬停查看…',
  navigate: '正在打开网页…',
  back: '正在返回上一页…',
  wait: '正在等待页面加载…',
  screenshot: '正在截取当前画面…',
  tabs: '正在整理标签页…',
};

export const CDP_KEY_MAP = {
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
};

export function resolveKeyMeta(rawKey) {
  if (Object.prototype.hasOwnProperty.call(CDP_KEY_MAP, rawKey)) {
    return CDP_KEY_MAP[rawKey];
  }
  if (rawKey.length === 1 && /^[a-zA-Z]$/.test(rawKey)) {
    const upper = rawKey.toUpperCase();
    return { key: rawKey, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: rawKey };
  }
  if (rawKey.length === 1 && /^[0-9]$/.test(rawKey)) {
    return { key: rawKey, code: `Digit${rawKey}`, keyCode: rawKey.charCodeAt(0), text: rawKey };
  }
  if (rawKey.length === 1) {
    return { key: rawKey, code: rawKey, keyCode: rawKey.charCodeAt(0), text: rawKey };
  }
  return { key: rawKey, code: rawKey, keyCode: 0 };
}
