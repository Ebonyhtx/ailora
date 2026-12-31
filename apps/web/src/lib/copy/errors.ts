/**
 * Localized API/model error copy domain.
 * ZH is the source of truth for keys; EN is typed as ErrorsCopy so missing or extra keys fail typecheck.
 */
export interface ErrorsCopy {
  readonly codeMessages: Readonly<Record<string, string>>;
  readonly providerAuth: string;
  readonly providerBalance: string;
  readonly providerRateLimit: string;
  readonly providerInvalidModel: string;
  readonly providerTimeout: string;
  readonly providerNetwork: string;
  readonly serverError: string;
  readonly actionFailedInline: string;
  readonly actionFailedRetry: string;
  readonly fileReadFailed: string;
  readonly pdfExportRequiresBrowser: string;
  readonly canvasUnavailable: string;
  readonly csvExportUnavailable: string;
  readonly unsupportedExportFormatTemplate: string;
  /**
   * `han-only`: only surface raw server messages that already contain Chinese; otherwise generic.
   * `nonempty`: surface any non-empty raw server message in English.
   */
  readonly rawMessagePolicy: 'han-only' | 'nonempty';
}

export const ERRORS_ZH: ErrorsCopy = {
  codeMessages: {
    ERR_NETWORK: '连接暂时不稳定，请稍后再试',
    ERR_VALIDATION: '请检查填写的内容格式是否完整准确',
    ERR_UNAUTHORIZED: '会话已过期，请重新配对登录',
    ERR_FORBIDDEN: '当前没有这项操作的权限',
    ERR_AUTH_UNAUTHENTICATED: '会话已过期，请重新配对登录',
    ERR_AUTH_FORBIDDEN: '当前没有这项操作的权限',
    ERR_AUTH_ORIGIN_MISMATCH: '当前访问地址未获授权，请通过配置好的域名打开',
    ERR_AUTH_INVITE_INVALID: '配对链接已过期或口令无效，请重新生成一条配对链接',
    ERR_AUTH_INVITE_REVOKED: '这条配对链接已被使用或已失效，请重新生成一条',
    ERR_AUTH_RATE_LIMITED: '配对尝试过于频繁，请稍等片刻再试',
    ERR_NOT_FOUND: '没找到对应记录，可能已被清理或需要刷新页面',
    ERR_CONFLICT: '这条记录已存在，换个名称试试',
    ERR_RATE_LIMIT: '请求有些频繁，请稍等片刻再试',
    ERR_UPLOAD: '上传没有成功，请稍后再试',
    ERR_LLM_AUTH: '模型密钥验证未通过，请检查填写是否有误',
    ERR_LLM_RATE_LIMIT: '模型请求过于频繁，请稍后再试',
    ERR_LLM_UNCONFIGURED: '还没有配置可用的大模型',
    ERR_LLM_INVALID: '模型配置参数有误，请检查地址与模型名称',
    ERR_LLM_TIMEOUT: '模型响应超时，请稍后再试',
    ERR_TURN_RESPONSE_INVALID: '这次回复没能整理成可用的内容，请再试一次',
    ERR_MODEL_CONFIG_CORRUPT: '模型配置已损坏，请从备份恢复或重新保存模型配置',
    ERR_VAULT_LOCKED: '安全箱暂未解锁，请先检查配置状态',
    ERR_VAULT_DECRYPT_FAILED: '口令不正确，或备份文件已损坏，请核对后再试',
    ERR_SANDBOX_BROKER_UNAVAILABLE: '隔离沙盒暂时不可用，请稍后再试',
    ERR_SANDBOX_IMAGE_MISSING: '隔离沙盒镜像尚未就绪，请联系管理员稍后再试',
    ERR_SANDBOX_BUILD_NETWORK_DISABLED:
      '当前部署关闭了隔离沙盒的联网构建功能，暂时无法从网络获取依赖或工具',
    ERR_SANDBOX_PACKAGE_NETWORK_DISABLED: '当前部署未开启沙盒依赖安装网络，无法联网安装依赖',
    ERR_SANDBOX_PACKAGE_REGISTRY_MISSING: '沙盒依赖镜像源尚未配置，暂时无法安装依赖',
    ERR_SANDBOX_PACKAGE_REGISTRY_INVALID: '沙盒依赖镜像源配置有误，暂时无法安装依赖',
    ERR_SANDBOX_PACKAGE_CACHE_MISSING: '沙盒依赖缓存不可用，暂时无法安装依赖',
  },
  providerAuth: '模型密钥验证未通过，请检查密钥是否填写正确',
  providerBalance: '模型账户余额不足或额度已用尽，请检查服务商账户',
  providerRateLimit: '模型请求过于频繁或服务繁忙，请稍后再试',
  providerInvalidModel: '模型名称或接口地址无效，请检查配置',
  providerTimeout: '模型响应超时，请稍后再试',
  providerNetwork: '连接暂时不稳定，请稍后再试',
  serverError: '服务遇到一点小状况，请稍后再试',
  actionFailedInline: '操作未能完成，请检查填写内容后再试',
  actionFailedRetry: '操作未能完成，请稍后再试',
  fileReadFailed: '读取文件失败，请再试一次',
  pdfExportRequiresBrowser: '当前环境无法生成 PDF，请在浏览器中重试',
  canvasUnavailable: '当前环境暂时无法生成 PDF，请稍后在浏览器中重试',
  csvExportUnavailable: '这份文件暂时无法导出为 CSV',
  unsupportedExportFormatTemplate: '暂不支持导出为 {format} 格式',
  rawMessagePolicy: 'han-only',
};

export const ERRORS_EN: ErrorsCopy = {
  codeMessages: {
    ERR_NETWORK: 'Network connection interrupted. Please try again.',
    ERR_VALIDATION: 'Please check the entered fields and try again.',
    ERR_UNAUTHORIZED: 'Session expired. Please pair again.',
    ERR_FORBIDDEN: 'Permission denied for this action.',
    ERR_AUTH_UNAUTHENTICATED: 'Session expired. Please pair again.',
    ERR_AUTH_FORBIDDEN: 'Permission denied for this action.',
    ERR_AUTH_ORIGIN_MISMATCH: 'This origin is not authorized. Open Ailora via its configured URL.',
    ERR_AUTH_INVITE_INVALID:
      'Pairing link has expired or the secret is invalid. Generate a fresh invite and try again.',
    ERR_AUTH_INVITE_REVOKED:
      'This pairing link was already used or revoked. Generate a new invite.',
    ERR_AUTH_RATE_LIMITED: 'Too many pairing attempts. Please wait a moment and try again.',
    ERR_NOT_FOUND: 'Requested item was not found or was already removed.',
    ERR_CONFLICT: 'This entry already exists.',
    ERR_RATE_LIMIT: 'Too many requests. Please wait a moment.',
    ERR_UPLOAD: 'Upload failed. Please try again.',
    ERR_LLM_AUTH: 'Model API key verification failed.',
    ERR_LLM_RATE_LIMIT: 'Model rate limit reached. Please retry shortly.',
    ERR_LLM_UNCONFIGURED: 'No active language model is configured yet.',
    ERR_LLM_INVALID: 'Invalid model endpoint or model identifier.',
    ERR_LLM_TIMEOUT: 'Model request timed out.',
    ERR_TURN_RESPONSE_INVALID: 'That reply could not be completed cleanly. Please try again.',
    ERR_MODEL_CONFIG_CORRUPT:
      'The model configuration is corrupt. Restore a backup or save a new configuration.',
    ERR_VAULT_LOCKED: 'Credential vault is currently locked.',
    ERR_VAULT_DECRYPT_FAILED:
      'Incorrect passphrase or corrupted backup file. Please check and try again.',
    ERR_SANDBOX_BROKER_UNAVAILABLE:
      'The isolated sandbox is temporarily unavailable. Please try again.',
    ERR_SANDBOX_IMAGE_MISSING:
      'The isolated sandbox image is not ready yet. Please try again later.',
    ERR_SANDBOX_BUILD_NETWORK_DISABLED:
      'Build network access is disabled in this deployment, so external dependencies and tools cannot be fetched right now.',
    ERR_SANDBOX_PACKAGE_NETWORK_DISABLED:
      'Package network is disabled in this deployment, so dependencies cannot be installed from the network.',
    ERR_SANDBOX_PACKAGE_REGISTRY_MISSING:
      'The package mirror is not configured, so dependencies cannot be installed right now.',
    ERR_SANDBOX_PACKAGE_REGISTRY_INVALID:
      'The package mirror configuration is invalid, so dependencies cannot be installed right now.',
    ERR_SANDBOX_PACKAGE_CACHE_MISSING:
      'The sandbox package cache is unavailable, so dependencies cannot be installed right now.',
  },
  providerAuth: 'Model API key verification failed. Please check the key and try again.',
  providerBalance: 'The model account has insufficient balance or quota.',
  providerRateLimit: 'Model rate limit reached or service busy. Please retry shortly.',
  providerInvalidModel: 'Invalid model name or endpoint. Check the configuration.',
  providerTimeout: 'Model request timed out. Please retry shortly.',
  providerNetwork: 'Network connection interrupted. Please try again.',
  serverError: 'The server ran into a temporary issue. Please try again.',
  actionFailedInline: 'Action could not be completed. Please try again.',
  actionFailedRetry: 'Action could not be completed. Please try again.',
  fileReadFailed: 'Could not read the file. Please try again.',
  pdfExportRequiresBrowser: 'PDF export requires a browser.',
  canvasUnavailable: 'Canvas 2D is unavailable, so PDF export is not possible.',
  csvExportUnavailable: 'CSV export is unavailable for this file.',
  unsupportedExportFormatTemplate: 'Unsupported export format: {format}',
  rawMessagePolicy: 'nonempty',
};
