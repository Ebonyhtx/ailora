import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceDataSection } from '../components/settings/DeviceDataSection.js';
import { ailoraApi } from '../lib/api.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';

function createSwPushHarness(options?: {
  readonly windowClients?: ReadonlyArray<{
    readonly url: string;
    readonly navigate?: ReturnType<typeof vi.fn>;
    readonly focus?: ReturnType<typeof vi.fn>;
  }>;
}) {
  const source = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
  const listeners = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn(async () => undefined);
  const openWindow = vi.fn(async () => undefined);
  const matchAll = vi.fn(async () => options?.windowClients ?? []);

  const context = {
    URL,
    Request: class MockRequest {
      readonly url: string;
      constructor(input: string) {
        this.url = input;
      }
    },
    Response: { error: () => ({ ok: false, type: 'error' }) },
    self: {
      addEventListener(type: string, handler: (event: unknown) => void) {
        listeners.set(type, handler);
      },
      location: { origin: 'https://app.ailora.test' },
      skipWaiting: async () => undefined,
      registration: { showNotification },
      clients: {
        claim: async () => undefined,
        matchAll,
        openWindow,
      },
    },
    caches: {
      open: async () => ({
        add: async () => undefined,
        match: async () => undefined,
        put: async () => undefined,
      }),
      keys: async () => [],
      delete: async () => true,
    },
    fetch: vi.fn(),
  };

  runInNewContext(source, context);
  return { listeners, showNotification, matchAll, openWindow };
}

function baseDeviceProps(
  overrides: Partial<React.ComponentProps<typeof DeviceDataSection>> = {},
): React.ComponentProps<typeof DeviceDataSection> {
  return {
    copy: getSettingsCopy('zh-CN'),
    locale: 'zh-CN',
    devices: [],
    latestInvite: null,
    onCreateInvite: vi.fn(async () => undefined),
    onRevokeDevice: vi.fn(async () => undefined),
    onExportBackup: vi.fn(async () => undefined),
    onRestoreBackup: vi.fn(async () => undefined),
    onNotify: vi.fn(),
    ...overrides,
  };
}

interface MockPushEnv {
  readonly restore: () => void;
  readonly getSubscription: ReturnType<typeof vi.fn>;
  readonly subscribe: ReturnType<typeof vi.fn>;
  readonly requestPermission: ReturnType<typeof vi.fn>;
  setPermission: (perm: NotificationPermission) => void;
}

function installMockPushBrowser(options?: {
  readonly secure?: boolean;
  readonly initialPermission?: NotificationPermission;
  readonly permissionResult?: NotificationPermission;
  readonly initialSubscription?: PushSubscription | null;
  readonly createdSubscription?: PushSubscription;
}): MockPushEnv {
  const prevSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  const prevPushManager = Object.getOwnPropertyDescriptor(window, 'PushManager');
  const prevNotification = Object.getOwnPropertyDescriptor(window, 'Notification');
  const prevServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

  let currentSub: PushSubscription | null = options?.initialSubscription ?? null;
  const getSubscription = vi.fn(async () => currentSub);
  const subscribe = vi.fn(async () => {
    const next = options?.createdSubscription ?? createFakeSubscription();
    currentSub = next;
    return next;
  });

  let currentPermission: NotificationPermission = options?.initialPermission ?? 'default';
  const requestPermission = vi.fn(async () => {
    currentPermission = options?.permissionResult ?? 'granted';
    return currentPermission;
  });

  Object.defineProperty(window, 'isSecureContext', {
    configurable: true,
    value: options?.secure ?? true,
  });
  Object.defineProperty(window, 'PushManager', {
    configurable: true,
    value: class FakePushManager {},
  });
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    value: {
      get permission() {
        return currentPermission;
      },
      requestPermission,
    },
  });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription,
          subscribe,
        },
      }),
    },
  });

  return {
    getSubscription,
    subscribe,
    requestPermission,
    setPermission(perm: NotificationPermission) {
      currentPermission = perm;
    },
    restore() {
      if (prevSecure) Object.defineProperty(window, 'isSecureContext', prevSecure);
      else Reflect.deleteProperty(window, 'isSecureContext');
      if (prevPushManager) Object.defineProperty(window, 'PushManager', prevPushManager);
      else Reflect.deleteProperty(window, 'PushManager');
      if (prevNotification) Object.defineProperty(window, 'Notification', prevNotification);
      else Reflect.deleteProperty(window, 'Notification');
      if (prevServiceWorker) Object.defineProperty(navigator, 'serviceWorker', prevServiceWorker);
      else Reflect.deleteProperty(navigator, 'serviceWorker');
    },
  };
}

function base64UrlToArrayBuffer(base64String: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    view[i] = raw.charCodeAt(i);
  }
  return buffer;
}

function createFakeSubscription(
  endpoint = 'https://push.example.com/sub/abc123',
  applicationServerKey: ArrayBuffer | null = null,
): PushSubscription {
  const unsubscribe = vi.fn(async () => true);
  return {
    endpoint,
    expirationTime: null,
    options: {
      userVisibleOnly: true,
      applicationServerKey,
    } as PushSubscriptionOptions,
    getKey: () => null,
    toJSON: () => ({
      endpoint,
      keys: {
        p256dh:
          'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    }),
    unsubscribe,
  } as unknown as PushSubscription;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Batch-6 Task 6C-2: Service Worker push & notificationclick handlers', () => {
  it('displays valid push notifications, falls back on malformed/missing payloads, and sanitizes cross-origin URLs', async () => {
    const harness = createSwPushHarness();
    const pushHandler = harness.listeners.get('push');
    expect(pushHandler).toBeTypeOf('function');
    if (!pushHandler) throw new Error('push listener missing');

    // 1. Valid payload with relative hash URL
    const wait1: Promise<unknown>[] = [];
    pushHandler({
      data: {
        json: () => ({
          title: 'Ailora · 有事等你确认',
          body: '有一项请求等待你确认',
          url: '/#approvals',
          tag: 'ailora-approval',
        }),
      },
      waitUntil: (p: Promise<unknown>) => wait1.push(p),
    });
    await Promise.all(wait1);
    expect(harness.showNotification).toHaveBeenLastCalledWith('Ailora · 有事等你确认', {
      body: '有一项请求等待你确认',
      icon: '/assets/brand/ailora-icon-256.png',
      badge: '/assets/brand/ailora-icon-64.png',
      tag: 'ailora-approval',
      data: { url: '/#approvals' },
    });

    // 2. Malformed JSON throws -> falls back to safe default copy & '/'
    const wait2: Promise<unknown>[] = [];
    pushHandler({
      data: {
        json: () => {
          throw new SyntaxError('invalid json');
        },
      },
      waitUntil: (p: Promise<unknown>) => wait2.push(p),
    });
    await Promise.all(wait2);
    expect(harness.showNotification).toHaveBeenLastCalledWith(
      'Ailora',
      expect.objectContaining({
        tag: 'ailora-update',
        data: { url: '/' },
      }),
    );

    // 3. Missing event.data -> safe fallback
    const wait3: Promise<unknown>[] = [];
    pushHandler({
      data: null,
      waitUntil: (p: Promise<unknown>) => wait3.push(p),
    });
    await Promise.all(wait3);
    expect(harness.showNotification).toHaveBeenLastCalledWith(
      'Ailora',
      expect.objectContaining({
        data: { url: '/' },
      }),
    );

    // 4. Cross-origin / protocol-relative / backslash / javascript URLs sanitize strictly to '/'
    for (const badUrl of [
      'https://evil.example/phish',
      '//evil.example/phish',
      '/\\evil.example/phish',
      'javascript:alert(1)',
    ]) {
      const waits: Promise<unknown>[] = [];
      pushHandler({
        data: {
          json: () => ({
            title: 'Ailora',
            body: '提醒',
            url: badUrl,
            tag: 'ailora-update',
          }),
        },
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      });
      await Promise.all(waits);
      expect(harness.showNotification, badUrl).toHaveBeenLastCalledWith(
        'Ailora',
        expect.objectContaining({ data: { url: '/' } }),
      );
    }
  });

  it('notificationclick focuses and navigates an existing same-origin window client, or opens a new window when none exists', async () => {
    // 1. Existing same-origin window client is navigated & focused
    const focus = vi.fn(async () => undefined);
    const navigate = vi.fn(async () => ({ focus }));
    const existingHarness = createSwPushHarness({
      windowClients: [{ url: 'https://app.ailora.test/', navigate, focus }],
    });
    const clickHandler1 = existingHarness.listeners.get('notificationclick');
    expect(clickHandler1).toBeTypeOf('function');
    if (!clickHandler1) throw new Error('notificationclick listener missing');

    const close1 = vi.fn();
    const waits1: Promise<unknown>[] = [];
    clickHandler1({
      notification: { close: close1, data: { url: '/#approvals' } },
      waitUntil: (p: Promise<unknown>) => waits1.push(p),
    });
    await Promise.all(waits1);

    expect(close1).toHaveBeenCalledTimes(1);
    expect(existingHarness.matchAll).toHaveBeenCalledWith({
      type: 'window',
      includeUncontrolled: true,
    });
    expect(navigate).toHaveBeenCalledWith('https://app.ailora.test/#approvals');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(existingHarness.openWindow).not.toHaveBeenCalled();

    // 2. No same-origin client (only foreign origin) -> opens new window and sanitizes bad URL
    const emptyHarness = createSwPushHarness({
      windowClients: [{ url: 'https://other.example/' }],
    });
    const clickHandler2 = emptyHarness.listeners.get('notificationclick');
    if (!clickHandler2) throw new Error('notificationclick listener missing');

    const close2 = vi.fn();
    const waits2: Promise<unknown>[] = [];
    clickHandler2({
      notification: { close: close2, data: { url: '/#approvals' } },
      waitUntil: (p: Promise<unknown>) => waits2.push(p),
    });
    await Promise.all(waits2);
    expect(close2).toHaveBeenCalledTimes(1);
    expect(emptyHarness.openWindow).toHaveBeenCalledWith('https://app.ailora.test/#approvals');

    // 3. Cross-origin data.url in notificationclick falls back safely to origin root
    const waits3: Promise<unknown>[] = [];
    clickHandler2({
      notification: { close: vi.fn(), data: { url: 'https://evil.example/steal' } },
      waitUntil: (p: Promise<unknown>) => waits3.push(p),
    });
    await Promise.all(waits3);
    expect(emptyHarness.openWindow).toHaveBeenLastCalledWith('https://app.ailora.test/');
  });
});

describe('Batch-6 Task 6C-2: DeviceDataSection lock-screen reminders UI', () => {
  it('shows honest unsupported/non-HTTPS hint and disables toggle when browser push is unavailable', () => {
    const mockEnv = installMockPushBrowser({ secure: false });
    const statusSpy = vi.spyOn(ailoraApi, 'getPushStatus');
    try {
      render(<DeviceDataSection {...baseDeviceProps()} />);
      const block = screen.getByTestId('lock-screen-reminders-control');
      expect(within(block).getByText('手机锁屏提醒')).toBeTruthy();
      expect(within(block).getByTestId('lock-screen-unsupported-hint').textContent).toContain(
        'HTTPS',
      );
      const toggle = within(block).getByRole('switch', { name: '开启或关闭本机锁屏提醒' });
      expect(
        toggle.getAttribute('aria-disabled') === 'true' || (toggle as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(within(block).queryByTestId('lock-screen-test-btn')).toBeNull();
      expect(statusSpy).not.toHaveBeenCalled();
    } finally {
      mockEnv.restore();
    }
  });

  it('subscribes on enable, sends test reminder when subscribed, and unsubscribes on disable', async () => {
    const fakeSub = createFakeSubscription('https://push.example.com/sub/desk-1');
    const mockEnv = installMockPushBrowser({
      secure: true,
      initialPermission: 'default',
      permissionResult: 'granted',
      createdSubscription: fakeSub,
    });
    const publicKey =
      'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
    const getStatusSpy = vi.spyOn(ailoraApi, 'getPushStatus').mockResolvedValue({
      supported: true,
      public_key: publicKey,
      subscribed: false,
      subscription_count: 0,
    });
    const subscribeSpy = vi.spyOn(ailoraApi, 'subscribePush').mockResolvedValue({
      ok: true,
      subscribed: true,
      subscription_count: 1,
    });
    const testSpy = vi.spyOn(ailoraApi, 'sendTestPush').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      removed: 0,
    });
    const unsubscribeSpy = vi.spyOn(ailoraApi, 'unsubscribePush').mockResolvedValue({
      ok: true,
      subscribed: false,
      subscription_count: 0,
    });
    const onNotify = vi.fn();

    try {
      render(<DeviceDataSection {...baseDeviceProps({ onNotify })} />);
      await waitFor(() => expect(getStatusSpy).toHaveBeenCalledTimes(1));

      const block = screen.getByTestId('lock-screen-reminders-control');
      const toggle = within(block).getByRole('switch', { name: '开启或关闭本机锁屏提醒' });
      expect(toggle.getAttribute('aria-checked')).toBe('false');

      // 1. Enable -> requests permission, calls pushManager.subscribe with Uint8Array key, POSTs /api/push/subscribe
      fireEvent.click(toggle);
      await waitFor(() => expect(subscribeSpy).toHaveBeenCalledTimes(1));
      expect(mockEnv.requestPermission).toHaveBeenCalledTimes(1);
      expect(mockEnv.subscribe).toHaveBeenCalledWith(
        expect.objectContaining({
          userVisibleOnly: true,
          applicationServerKey: expect.any(Uint8Array),
        }),
      );
      expect(subscribeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: 'https://push.example.com/sub/desk-1',
          keys: {
            p256dh:
              'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
            auth: 'tBHItJI5svbpez7KI4CCXg',
          },
        }),
      );
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));

      // 2. Send test reminder button appears when subscribed
      const testBtn = within(block).getByTestId('lock-screen-test-btn');
      fireEvent.click(testBtn);
      await waitFor(() =>
        expect(testSpy).toHaveBeenCalledWith('https://push.example.com/sub/desk-1'),
      );
      await waitFor(() =>
        expect(within(block).getByTestId('lock-screen-feedback').textContent).toContain(
          '测试提醒已发出',
        ),
      );

      // 3. Disable -> DELETEs /api/push/subscribe and unsubscribes browser PushSubscription
      fireEvent.click(toggle);
      await waitFor(() =>
        expect(unsubscribeSpy).toHaveBeenCalledWith('https://push.example.com/sub/desk-1'),
      );
      expect(fakeSub.unsubscribe).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
      expect(within(block).queryByTestId('lock-screen-test-btn')).toBeNull();
    } finally {
      mockEnv.restore();
    }
  });

  it('shows an honest permission-denied hint and never subscribes when notification permission is denied', async () => {
    const mockEnv = installMockPushBrowser({
      secure: true,
      initialPermission: 'default',
      permissionResult: 'denied',
    });
    vi.spyOn(ailoraApi, 'getPushStatus').mockResolvedValue({
      supported: true,
      public_key:
        'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      subscribed: false,
      subscription_count: 0,
    });
    const subscribeSpy = vi.spyOn(ailoraApi, 'subscribePush');

    try {
      render(<DeviceDataSection {...baseDeviceProps()} />);
      const block = screen.getByTestId('lock-screen-reminders-control');
      const toggle = within(block).getByRole('switch', { name: '开启或关闭本机锁屏提醒' });

      fireEvent.click(toggle);
      await waitFor(() => expect(mockEnv.requestPermission).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(within(block).getByTestId('lock-screen-denied-hint')).toBeTruthy(),
      );
      expect(within(block).getByRole('alert').textContent).toContain('禁止通知权限');
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(mockEnv.subscribe).not.toHaveBeenCalled();
      expect(subscribeSpy).not.toHaveBeenCalled();
    } finally {
      mockEnv.restore();
    }
  });

  it('renders plain-language English copy without CJK leaks or engineering jargon', async () => {
    const enCopy = getSettingsCopy('en-US');
    const mockEnv = installMockPushBrowser({
      secure: true,
      initialPermission: 'granted',
      initialSubscription: createFakeSubscription('https://push.example.com/sub/en-1'),
    });
    vi.spyOn(ailoraApi, 'getPushStatus').mockResolvedValue({
      supported: true,
      public_key:
        'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      subscribed: true,
      subscription_count: 1,
    });

    try {
      render(<DeviceDataSection {...baseDeviceProps({ copy: enCopy, locale: 'en-US' })} />);
      const block = screen.getByTestId('lock-screen-reminders-control');
      await waitFor(() => expect(within(block).getByTestId('lock-screen-test-btn')).toBeTruthy());

      const text = block.textContent ?? '';
      expect(text).toContain(enCopy.settings.devices.lockScreenTitle);
      expect(text).toContain(enCopy.settings.devices.lockScreenTestBtn);
      expect(text).not.toMatch(/[\u3400-\u9fff]/);
      expect(text).not.toMatch(/\b(?:VAPID|Service Worker|Endpoint|Web Push|PushManager)\b/i);
    } finally {
      mockEnv.restore();
    }
  });

  it('unsubscribes and replaces a stale browser subscription when applicationServerKey mismatches or is missing after VAPID rotation, while reusing matching subscriptions', async () => {
    const oldPublicKey =
      'BB_old_key_0000000000000000000000000000000000000000000000000000000000000000000000000000';
    const newPublicKey =
      'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';

    // 1. Mismatched old applicationServerKey -> must unsubscribe stale sub BEFORE subscribing fresh
    const callOrder: string[] = [];
    const staleSub = createFakeSubscription(
      'https://push.example.com/sub/stale-old-key',
      base64UrlToArrayBuffer(oldPublicKey),
    );
    (staleSub.unsubscribe as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      callOrder.push('unsubscribe_stale');
      return true;
    });
    const freshSub = createFakeSubscription(
      'https://push.example.com/sub/fresh-new-key',
      base64UrlToArrayBuffer(newPublicKey),
    );
    const mockMismatch = installMockPushBrowser({
      secure: true,
      initialPermission: 'granted',
      initialSubscription: staleSub,
      createdSubscription: freshSub,
    });
    mockMismatch.subscribe.mockImplementation(async () => {
      callOrder.push('subscribe_fresh');
      return freshSub;
    });
    vi.spyOn(ailoraApi, 'getPushStatus').mockResolvedValue({
      supported: true,
      public_key: newPublicKey,
      subscribed: false,
      subscription_count: 0,
    });
    const subscribeSpy1 = vi.spyOn(ailoraApi, 'subscribePush').mockResolvedValue({
      ok: true,
      subscribed: true,
      subscription_count: 1,
    });

    try {
      const view1 = render(<DeviceDataSection {...baseDeviceProps()} />);
      const block1 = within(view1.container).getByTestId('lock-screen-reminders-control');
      const toggle1 = within(block1).getByRole('switch', { name: '开启或关闭本机锁屏提醒' });
      fireEvent.click(toggle1);

      await waitFor(() => expect(subscribeSpy1).toHaveBeenCalledTimes(1));
      expect(callOrder).toEqual(['unsubscribe_stale', 'subscribe_fresh']);
      expect(staleSub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(mockMismatch.subscribe).toHaveBeenCalledWith({
        userVisibleOnly: true,
        applicationServerKey: new Uint8Array(base64UrlToArrayBuffer(newPublicKey)),
      });
      expect(subscribeSpy1).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'https://push.example.com/sub/fresh-new-key' }),
      );
      view1.unmount();
    } finally {
      mockMismatch.restore();
      vi.restoreAllMocks();
    }

    // 2. Missing applicationServerKey (null) on stale subscription -> also unsubscribed & replaced
    const missingKeySub = createFakeSubscription(
      'https://push.example.com/sub/stale-null-key',
      null,
    );
    const freshSub2 = createFakeSubscription(
      'https://push.example.com/sub/fresh-after-null',
      base64UrlToArrayBuffer(newPublicKey),
    );
    const mockNullKey = installMockPushBrowser({
      secure: true,
      initialPermission: 'granted',
      initialSubscription: missingKeySub,
      createdSubscription: freshSub2,
    });
    vi.spyOn(ailoraApi, 'getPushStatus').mockResolvedValue({
      supported: true,
      public_key: newPublicKey,
      subscribed: false,
      subscription_count: 0,
    });
    const subscribeSpy2 = vi.spyOn(ailoraApi, 'subscribePush').mockResolvedValue({
      ok: true,
      subscribed: true,
      subscription_count: 1,
    });

    try {
      const view2 = render(<DeviceDataSection {...baseDeviceProps()} />);
      const block2 = within(view2.container).getByTestId('lock-screen-reminders-control');
      const toggle2 = within(block2).getByRole('switch', { name: '开启或关闭本机锁屏提醒' });
      fireEvent.click(toggle2);

      await waitFor(() => expect(subscribeSpy2).toHaveBeenCalledTimes(1));
      expect(missingKeySub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(mockNullKey.subscribe).toHaveBeenCalledTimes(1);
      expect(subscribeSpy2).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'https://push.example.com/sub/fresh-after-null' }),
      );
      view2.unmount();
    } finally {
      mockNullKey.restore();
      vi.restoreAllMocks();
    }

    // 3. Matching applicationServerKey -> reuses existing browser subscription without unsubscribing
    const matchingSub = createFakeSubscription(
      'https://push.example.com/sub/matching-key',
      base64UrlToArrayBuffer(newPublicKey),
    );
    const mockMatch = installMockPushBrowser({
      secure: true,
      initialPermission: 'granted',
      initialSubscription: matchingSub,
    });
    vi.spyOn(ailoraApi, 'getPushStatus').mockResolvedValue({
      supported: true,
      public_key: newPublicKey,
      subscribed: false,
      subscription_count: 0,
    });
    const subscribeSpy3 = vi.spyOn(ailoraApi, 'subscribePush').mockResolvedValue({
      ok: true,
      subscribed: true,
      subscription_count: 1,
    });

    try {
      const view3 = render(<DeviceDataSection {...baseDeviceProps()} />);
      const block3 = within(view3.container).getByTestId('lock-screen-reminders-control');
      const toggle3 = within(block3).getByRole('switch', { name: '开启或关闭本机锁屏提醒' });
      fireEvent.click(toggle3);

      await waitFor(() => expect(subscribeSpy3).toHaveBeenCalledTimes(1));
      expect(matchingSub.unsubscribe).not.toHaveBeenCalled();
      expect(mockMatch.subscribe).not.toHaveBeenCalled();
      expect(subscribeSpy3).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'https://push.example.com/sub/matching-key' }),
      );
      view3.unmount();
    } finally {
      mockMatch.restore();
    }
  });
});
