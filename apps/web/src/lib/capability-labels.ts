import type { LocaleCode } from './types.js';

type LocalizedLabel = { readonly zh: string; readonly en: string };

export const USE_CASE_LABELS: Readonly<Record<string, LocalizedLabel>> = {
  worker_web_fetch: { zh: '读取网页', en: 'Web reading' },
  worker_web_search: { zh: '网页搜索', en: 'Web search' },
  interaction_web_read: { zh: '读取网页', en: 'Web reading' },
  worker_shell_exec: { zh: '运行任务命令', en: 'Task commands' },
  worker_shell_job: { zh: '后台任务命令', en: 'Background task commands' },
  worker_package_install: { zh: '安装项目依赖', en: 'Install dependencies' },
  worker_test_run: { zh: '运行项目测试', en: 'Run project tests' },
  worker_build_run: { zh: '构建项目', en: 'Build project' },
  worker_acceptance_check: { zh: '项目自检', en: 'Project checks' },
  worker_external_agent: { zh: '外部助手', en: 'External assistant' },
  worker_mcp_call: { zh: '调用外部工具', en: 'External tool call' },
  browser_action: { zh: '浏览器操作', en: 'Browser action' },
  browser_payment: { zh: '网页支付', en: 'Browser payment' },
  mcp_tool_call: { zh: '调用外部工具', en: 'External tool call' },
};

export const CONNECTOR_LABELS: Readonly<Record<string, LocalizedLabel>> = {
  http: { zh: '访问网页', en: 'Web access' },
  browser: { zh: '浏览器操作', en: 'Browser action' },
  sandbox: { zh: '运行任务命令', en: 'Task commands' },
  mcp: { zh: '调用外部工具', en: 'External tool' },
  email: { zh: '邮件', en: 'Email' },
  search: { zh: '网页搜索', en: 'Web search' },
  github: { zh: 'GitHub', en: 'GitHub' },
};

/**
 * Single capability/approval label mapping shared by chat approval slips and Settings
 * authorization rows. New capability strings belong in these dictionaries only.
 */
export function capabilityLabel(
  connector: string,
  useCase: string | undefined,
  locale: LocaleCode,
): string {
  const en = locale === 'en-US';
  const byUseCase = useCase ? USE_CASE_LABELS[useCase] : undefined;
  if (byUseCase) return en ? byUseCase.en : byUseCase.zh;
  const key = `${connector} ${useCase ?? ''}`.toLowerCase();
  if (key.includes('payment') || key.includes('purchase')) return en ? 'Payment' : '付款';
  if (key.includes('delete') || key.includes('destroy') || key.includes('trash')) {
    return en ? 'Delete' : '删除内容';
  }
  if (key.includes('email') || key.includes('send') || key.includes('message')) {
    return en ? 'Sending a message' : '对外发送';
  }
  if (key.includes('browser')) return en ? 'Browser action' : '浏览器操作';
  if (key.includes('search')) return en ? 'Web search' : '网页搜索';
  if (key.includes('fetch') || key.includes('http') || key.includes('web')) {
    return en ? 'Reading a webpage' : '读取网页';
  }
  if (key.includes('mcp')) return en ? 'External tool' : '调用外部工具';
  if (key.includes('github')) return 'GitHub';
  if (key.includes('sandbox') || key.includes('shell')) {
    return en ? 'Running a task command' : '运行任务命令';
  }
  const byConnector = CONNECTOR_LABELS[connector.toLowerCase()];
  if (byConnector) return en ? byConnector.en : byConnector.zh;
  return en ? 'External action' : '外部操作';
}
