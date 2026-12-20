import type { DatabaseSync } from 'node:sqlite';
import {
  SubmitVerdictSchema,
  type EvaluatorEvidenceKind,
  type EvaluatorEvidenceLedgerEntry,
  type InspectImageCheck,
  type SubmitVerdict,
  type VerificationVerdict,
} from '@ailora/protocol';
import type { EvaluatorEvidenceLedger } from './evidence.js';
import { VISION_IMAGE_CHECKS } from './image.js';

export const EVALUATOR_VERDICT_CONTEXT_KEY = 'evaluator_verdict_v1';

export interface EvaluatorVerdictSummary {
  readonly verdict: VerificationVerdict;
  readonly reasons: readonly string[];
  readonly evidence_refs: readonly string[];
  readonly required_changes: readonly string[];
  readonly criteria: readonly {
    readonly criterion_id?: string | undefined;
    readonly criterion: string;
    readonly status: 'satisfied' | 'failed' | 'not_verifiable' | 'not_applicable';
    readonly evidence_refs: readonly string[];
  }[];
  readonly unavailable_reason?: string | undefined;
  readonly verifier_profile: 'evaluator:clean-room';
}

export type VerdictValidationResult =
  | { readonly ok: true; readonly verdict: EvaluatorVerdictSummary }
  | {
      readonly ok: false;
      readonly errorCode: 'ERR_EVIDENCE_INVALID' | 'ERR_VERDICT_INVALID';
      readonly invalidRefs: readonly string[];
      readonly message: string;
      readonly guidance: string;
    };

const IMAGE_CRITERION_RE = /(image|screenshot|visual|画面|截图|图片|白屏|黑屏|像素)/i;
// Word boundaries keep English words like "description" or "latest" from matching runtime
// tokens; "command palette" is a UI affordance, not a CLI verification requirement.
const RUNTIME_CRITERION_RE =
  /\b(?:npm|pnpm|npx|node|deno|bun|python|bash|cli|stdout|stderr|argv|exit[_\s-]?code)\b|\bshell\b|\b(?:run|runs|running|execute|exec)\b[^.;\n]{0,24}\b(?:tests?|build|scripts?|commands?)\b|\b(?:tests?|build|scripts?|commands?)\b[^.;\n]{0,24}\b(?:pass(?:es|ed)?|succeed(?:s|ed)?|fail(?:s|ed)?|exit(?:s|ed)?|outputs?|run(?:s|ning)?|execut(?:e|es|ed)|green)\b|\b(?:run|runs|running|execute|exec|test|tests?)\b[^.;\n]{0,24}\b[\w./-]+\.(?:mjs|cjs|js|ts|py|sh)\b|\b[\w./-]+\.(?:mjs|cjs|js|ts|py|sh)\b[^.;\n]{0,24}\b(?:runs?|running|executes?|passes?|fails?|outputs?|exits?)\b|(?:运行|执行|跑|测试)[^，。；\n]{0,16}[\w./-]+\.(?:mjs|cjs|js|ts|py|sh)\b|[\w./-]+\.(?:mjs|cjs|js|ts|py|sh)\b[^，。；\n]{0,12}(?:运行|执行|测试|通过|成功|失败|输出|退出)|(?:运行|执行|跑)[^，。；\n]{0,16}(?:测试|构建|脚本|命令|程序|项目|用例)|(?:测试|构建|脚本|命令|程序|用例)[^，。；\n]{0,12}(?:通过|成功|失败|退出|输出)|(?:脚本|程序)[^，。；\n]{0,8}(?:能|可)?运行|command\s+line/i;

function looksLikeDocumentationCriterion(text: string): boolean {
  const mentionsDoc =
    /\b(?:readme|documentation|docs?|usage|example)\b|说明文档|文档|示例代码|示例|用法说明|说明如何/i.test(
      text,
    );
  if (!mentionsDoc) return false;
  const assertsOutcome =
    /(?:运行|执行|测试|构建)[^，。；\n]{0,20}(?:成功|通过|失败|退出|正常)|\b(?:runs?|executes?)\s+(?:successfully|correctly)\b|\b(?:tests?|build)\s+(?:passes?|fails?|succeeds?)\b|\bexit(?:\s+code)?\b/i.test(
      text,
    );
  return !assertsOutcome;
}
// Interaction/behavior criteria require a live browser run: a static screenshot inspected after
// the fact cannot prove a click, fill, form submit, save, reload, search, filter or dynamic DOM
// update. Static visual/UI layout criteria may cite either browser or direct image inspection.
// Generic state verbs (save/add/update/...) only imply browser interaction when no runtime/CLI or
// library requirement already explains the criterion.
const INTERACTIVE_UI_CORE_CRITERION_RE =
  /(browser|console|pageerror|click|dom|reload|search|filter|sort|toggle|hover|submit|interact|network|scroll|\b(?:form|dialog|modal|menu|select|keyboard|press|enter|drag|drop|upload|download|fill|type|input)\b|\bexternal\s+(?:scripts?|fonts?|images?|resources?|assets?)\b|网络|浏览器|点击|刷新|重载|搜索|筛选|切换|按钮|列表|打开|标记|书签|滚动|交互|互动|可点击|操作|提交|输入|填写|上传|下载|拖拽|拖动|悬停|选择|选中|表单|弹窗|弹框|对话框|菜单|分页|翻页|键盘|按键|回车|双击|导航|跳转|展开|收起|折叠)/i;
const INTERACTIVE_UI_STATE_CRITERION_RE =
  /(\b(?:save|add|remove|delete|edit|update)\b|编辑|修改|保存|添加|新增|删除|移除|更新)/i;
const STATIC_UI_CRITERION_RE =
  /(browser|console|pageerror|render|ui\b|responsive|overflow|visible|hidden|浏览器|渲染|页面|界面|布局|溢出|窄屏|响应式|遮挡|错位|404)/i;
const LIBRARY_CRITERION_RE =
  /(library|collection|文库|原文|原件|收藏里的原文|收藏中的原文|收藏原文)/i;

interface CriterionKindRequirement {
  readonly label: string;
  readonly kinds: ReadonlySet<EvaluatorEvidenceKind>;
}

interface ImageCriterionCoverage {
  readonly deterministic: readonly InspectImageCheck[];
  readonly vision: readonly InspectImageCheck[];
  readonly requiresVision: boolean;
}

/**
 * A criterion can reference more than one evidence family (for example a UI list that must
 * match Collection original text). Every matched family requires at least one usable citation,
 * so a browser-only result cannot satisfy the library portion and vice versa.
 */
function criterionKindRequirements(
  criterion: string,
  uiArtifact = false,
): readonly CriterionKindRequirement[] {
  const text = criterion.toLowerCase();
  const runtimeText = text.replace(/\bcommand\s+palette\b/g, ' ');
  const requirements: CriterionKindRequirement[] = [];
  if (IMAGE_CRITERION_RE.test(text)) {
    requirements.push({
      label: 'image/visual',
      kinds: new Set(['inspect_image', 'verify_browser']),
    });
  }
  if (RUNTIME_CRITERION_RE.test(runtimeText) && !looksLikeDocumentationCriterion(text)) {
    requirements.push({ label: 'runtime/CLI', kinds: new Set(['verify_exec', 'verify_job']) });
  }
  const hasLibraryCriterion = LIBRARY_CRITERION_RE.test(text);
  const hasCoreInteraction = INTERACTIVE_UI_CORE_CRITERION_RE.test(text);
  const hasStateInteraction = INTERACTIVE_UI_STATE_CRITERION_RE.test(text);
  if (hasCoreInteraction || (hasStateInteraction && uiArtifact)) {
    requirements.push({
      label: 'browser interaction',
      kinds: new Set(['verify_browser']),
    });
  } else if (STATIC_UI_CRITERION_RE.test(text)) {
    requirements.push({
      label: 'browser/UI',
      kinds: new Set(['verify_browser', 'inspect_image']),
    });
  }
  if (hasLibraryCriterion) {
    requirements.push({ label: 'library original', kinds: new Set(['read_library']) });
  }
  if (requirements.length === 0 && uiArtifact) {
    // On renderable HTML/app-bundle artifacts an unrecognized generic criterion could still be
    // behavioral; fail closed to browser evidence instead of letting artifact_read satisfy it.
    requirements.push({
      label: 'browser interaction',
      kinds: new Set(['verify_browser']),
    });
  }
  const seen = new Set<string>();
  return requirements.filter((requirement) => {
    const key = [...requirement.kinds].sort().join(',');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Evidence-kind groups accepted for a criterion by validateSubmitVerdict: each group requires at
 * least one usable citation from any of its kinds; [] means any usable evidence_ref is accepted.
 */
export function evaluatorCriterionEvidenceGroups(
  criterion: string,
  uiArtifact = false,
): readonly (readonly string[])[] {
  return criterionKindRequirements(criterion, uiArtifact).map((requirement) =>
    [...requirement.kinds].sort(),
  );
}

function imageCriterionCoverage(criterion: string): ImageCriterionCoverage {
  const text = criterion.toLowerCase();
  const deterministic: InspectImageCheck[] = [];
  if (/\b(?:blank|white\s*screen)\b|白屏|空白|全白/.test(text)) deterministic.push('blank');
  if (/\b(?:black|black\s*screen)\b|黑屏|全黑/.test(text)) deterministic.push('black');
  if (/solid[\s_-]*colou?r|纯色|单色|单一颜色/.test(text)) deterministic.push('solid_color');
  const vision: InspectImageCheck[] = [];
  if (/\berror\b|错误(?:文本|提示|信息|文案)?|报错|异常提示/.test(text)) vision.push('error_text');
  if (
    /\b(?:broken|missing)\s+image\b|\bimage\s+(?:is\s+)?(?:broken|missing)\b|裂图|破图|损坏.*图片|图片.*(?:损坏|加载失败|破裂)/.test(
      text,
    )
  ) {
    vision.push('broken_image');
  }
  if (
    /\bmissing\s*(?:region|area|section)\b|\bregion\s+(?:is\s+)?missing\b|缺失区域|缺少区域|区域缺失/.test(
      text,
    )
  ) {
    vision.push('missing_region');
  }
  if (/\blayout\s+overflow\b|\boverflow(?:ing)?\b|横向溢出|布局溢出|溢出|截断|clipped/.test(text)) {
    vision.push('layout_overflow');
  }
  return {
    deterministic,
    vision,
    requiresVision: vision.length > 0 || deterministic.length === 0,
  };
}

function normalizeCriterionText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function evidenceUsableForPass(entry: EvaluatorEvidenceLedgerEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.availability === 'unavailable') return false;
  if (
    entry.kind === 'inspect_image' &&
    entry.availability !== undefined &&
    entry.availability !== 'full'
  ) {
    return false;
  }
  if (entry.ok === false) return false;
  if (entry.failure_flags && entry.failure_flags.length > 0) return false;
  return true;
}

export interface VerdictValidationOptions {
  readonly uiArtifact?: boolean | undefined;
}

export function validateSubmitVerdict(
  rawInput: unknown,
  ledger: EvaluatorEvidenceLedger,
  expectedCriteria?: readonly string[],
  options?: VerdictValidationOptions,
): VerdictValidationResult {
  const parsed = SubmitVerdictSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'ERR_VERDICT_INVALID',
      invalidRefs: [],
      message: parsed.error.issues
        .map((issue) => issue.message)
        .join('; ')
        .slice(0, 300),
      guidance: 'Call submit_verdict again with the structured schema fields.',
    };
  }
  const input: SubmitVerdict = parsed.data;
  const normalizedExpected = (expectedCriteria ?? [])
    .map(normalizeCriterionText)
    .filter((criterion) => criterion.length > 0);
  const packetHasNoCriteria = expectedCriteria !== undefined && normalizedExpected.length === 0;
  if (packetHasNoCriteria && input.criteria.length > 0) {
    return {
      ok: false,
      errorCode: 'ERR_VERDICT_INVALID',
      invalidRefs: [],
      message: 'Packet has no objective criteria; do not invent criteria.',
      guidance: 'Submit an empty criteria list (criteria: []) instead of inventing criteria.',
    };
  }
  if (normalizedExpected.length > 0) {
    const allowedCriteria = new Map<string, string>();
    for (const criterion of normalizedExpected) allowedCriteria.set(criterion, criterion);
    const seenCriteria = new Set<string>();
    for (const criterion of input.criteria) {
      const normalized = normalizeCriterionText(criterion.criterion);
      if (!allowedCriteria.has(normalized)) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: `Criterion "${criterion.criterion.slice(0, 120)}" is not in the evaluation packet.`,
          guidance: 'Use exactly the packet criteria; do not invent or rephrase criteria.',
        };
      }
      if (seenCriteria.has(normalized)) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: `Criterion "${criterion.criterion.slice(0, 120)}" is duplicated.`,
          guidance: 'Report each packet criterion exactly once.',
        };
      }
      seenCriteria.add(normalized);
    }
    const missing = normalizedExpected.filter((criterion) => !seenCriteria.has(criterion));
    if (missing.length > 0) {
      return {
        ok: false,
        errorCode: 'ERR_VERDICT_INVALID',
        invalidRefs: [],
        message: `Missing packet criteria: ${missing.slice(0, 3).join('; ').slice(0, 280)}`,
        guidance:
          'Include every packet criterion with an honest status before submitting a verdict.',
      };
    }
  }
  const allRefs = new Set<string>([...input.evidence_refs]);
  for (const criterion of input.criteria) {
    for (const ref of criterion.evidence_refs) allRefs.add(ref);
  }
  const validation = ledger.validateRefs([...allRefs]);
  if (!validation.ok) {
    return {
      ok: false,
      errorCode: 'ERR_EVIDENCE_INVALID',
      invalidRefs: validation.invalidRefs,
      message: 'One or more evidence_ref values are unknown, forged, foreign or stale.',
      guidance:
        'Only cite evidence_ref values returned by tools in this evaluator session; re-inspect and submit again.',
    };
  }

  const citedRefs = [...allRefs];
  if (input.verdict === 'unavailable') {
    if (!input.unavailable_reason) {
      return {
        ok: false,
        errorCode: 'ERR_VERDICT_INVALID',
        invalidRefs: [],
        message: 'unavailable verdict requires unavailable_reason.',
        guidance: 'Provide unavailable_reason when environment or evidence is unavailable.',
      };
    }
  } else {
    if (citedRefs.length === 0) {
      return {
        ok: false,
        errorCode: 'ERR_EVIDENCE_INVALID',
        invalidRefs: [],
        message: 'Evidence-free verdicts are rejected; cite at least one real evidence_ref.',
        guidance: 'Gather evidence with a tool and cite its evidence_ref.',
      };
    }
    if (input.verdict === 'pass') {
      const failedCriterion = input.criteria.find(
        (criterion) => criterion.status === 'failed' || criterion.status === 'not_verifiable',
      );
      if (failedCriterion) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: 'pass verdict cannot contain failed/not_verifiable criteria.',
          guidance: 'Use needs_fix/reject or mark criteria honestly.',
        };
      }
      const notApplicableCriterion = input.criteria.find(
        (criterion) => criterion.status === 'not_applicable',
      );
      if (notApplicableCriterion) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: 'pass verdict cannot mark packet criteria not_applicable.',
          guidance:
            'Every packet criterion must be satisfied for pass (no optional criteria exist); use needs_fix/reject when a criterion cannot be satisfied.',
        };
      }
      const satisfiedCriteria = input.criteria.filter(
        (criterion) => criterion.status === 'satisfied',
      );
      if (!packetHasNoCriteria && satisfiedCriteria.length === 0) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: 'pass verdict requires at least one satisfied criterion.',
          guidance: 'Mark every packet criterion satisfied with matching evidence_ref citations.',
        };
      }
      const failedRefs = citedRefs.filter((ref) => !evidenceUsableForPass(ledger.get(ref)));
      if (failedRefs.length > 0) {
        return {
          ok: false,
          errorCode: 'ERR_EVIDENCE_INVALID',
          invalidRefs: failedRefs,
          message: 'pass verdict cites failed, unavailable or defect evidence.',
          guidance:
            'Cite only successful evidence for pass; failed execution/browser/image evidence cannot prove a criterion.',
        };
      }
      for (const criterion of input.criteria) {
        if (criterion.status !== 'satisfied') continue;
        if (criterion.evidence_refs.length === 0) {
          return {
            ok: false,
            errorCode: 'ERR_EVIDENCE_INVALID',
            invalidRefs: [],
            message: `Satisfied criterion "${criterion.criterion.slice(0, 80)}" has no evidence_ref.`,
            guidance:
              'Every satisfied criterion must cite at least one evidence_ref from this session.',
          };
        }
        const requirements = criterionKindRequirements(
          criterion.criterion,
          options?.uiArtifact === true,
        );
        if (requirements.length > 0) {
          const citedEntries = criterion.evidence_refs
            .map((ref) => ledger.get(ref))
            .filter((entry): entry is EvaluatorEvidenceLedgerEntry => Boolean(entry));
          for (const requirement of requirements) {
            const hasMatchingKind = citedEntries.some((entry) => requirement.kinds.has(entry.kind));
            if (!hasMatchingKind) {
              return {
                ok: false,
                errorCode: 'ERR_EVIDENCE_INVALID',
                invalidRefs: criterion.evidence_refs,
                message: `Criterion "${criterion.criterion.slice(0, 80)}" is not supported by the cited evidence type.`,
                guidance: `Cite usable ${requirement.label} evidence gathered by the appropriate primitive for this criterion.`,
              };
            }
            const hasUsableAppropriateEvidence = citedEntries.some(
              (entry) => requirement.kinds.has(entry.kind) && evidenceUsableForPass(entry),
            );
            if (!hasUsableAppropriateEvidence) {
              return {
                ok: false,
                errorCode: 'ERR_EVIDENCE_INVALID',
                invalidRefs: criterion.evidence_refs,
                message: `Criterion "${criterion.criterion.slice(0, 80)}" cites only failed or unavailable evidence.`,
                guidance: 'Cite successful evidence gathered by the appropriate primitive.',
              };
            }
          }
          // Partial/unavailable inspect_image results can never satisfy an image/visual criterion,
          // and a full deterministic-only inspection cannot prove vision-dependent image defects.
          // Apply check coverage to explicit vision cues and static UI/visual wording too, not
          // just image-named criteria, so "页面无横向溢出"/"页面无报错" cannot be satisfied by a
          // deterministic-only blank/black/solid check.
          const coverage = imageCriterionCoverage(criterion.criterion);
          const needsVisionCoverage =
            IMAGE_CRITERION_RE.test(criterion.criterion) ||
            STATIC_UI_CRITERION_RE.test(criterion.criterion) ||
            coverage.deterministic.length > 0 ||
            coverage.vision.length > 0;
          if (needsVisionCoverage) {
            const usableInspectEntries = citedEntries.filter(
              (entry) => entry.kind === 'inspect_image' && evidenceUsableForPass(entry),
            );
            const hasFullBrowserEvidence = citedEntries.some(
              (entry) => entry.kind === 'verify_browser' && evidenceUsableForPass(entry),
            );
            const entryCoversImageCriteria = (entry: EvaluatorEvidenceLedgerEntry): boolean => {
              const completed = new Set<InspectImageCheck>(entry.image_checks ?? []);
              if (coverage.deterministic.some((check) => !completed.has(check))) return false;
              if (coverage.vision.some((check) => !completed.has(check))) return false;
              if (
                coverage.requiresVision &&
                ![...completed].some((check) => VISION_IMAGE_CHECKS.has(check))
              ) {
                return false;
              }
              return true;
            };
            const hasCoveredInspectEvidence = usableInspectEntries.some(entryCoversImageCriteria);
            if (
              citedEntries.some((entry) => entry.kind === 'inspect_image') &&
              !hasCoveredInspectEvidence &&
              !hasFullBrowserEvidence
            ) {
              const requiredChecks = [...coverage.deterministic, ...coverage.vision];
              const missingDescription =
                requiredChecks.length > 0 ? requiredChecks.join(', ') : 'vision checks';
              return {
                ok: false,
                errorCode: 'ERR_EVIDENCE_INVALID',
                invalidRefs: criterion.evidence_refs,
                message: `Criterion "${criterion.criterion.slice(0, 80)}" cites image inspection that did not complete the required objective checks (${missingDescription}).`,
                guidance:
                  'Call inspect_image with the required checks (error_text/broken_image/missing_region/layout_overflow require real vision; blank/black/solid_color are deterministic only), or cite full verify_browser evidence; never use deterministic-only inspection for vision-dependent criteria.',
              };
            }
          }
        } else {
          const hasUsableEvidence = criterion.evidence_refs.some(
            (ref) => Boolean(ledger.get(ref)) && evidenceUsableForPass(ledger.get(ref)),
          );
          if (!hasUsableEvidence) {
            return {
              ok: false,
              errorCode: 'ERR_EVIDENCE_INVALID',
              invalidRefs: criterion.evidence_refs,
              message: `Criterion "${criterion.criterion.slice(0, 80)}" has no successful evidence_ref.`,
              guidance: 'Cite successful evidence or mark the criterion honestly.',
            };
          }
        }
      }
    }
  }

  const reasons = [
    input.summary.trim(),
    ...input.criteria
      .filter((criterion) => criterion.status === 'failed')
      .map((criterion) => `${criterion.criterion}: ${criterion.status}`)
      .slice(0, 8),
  ].filter((item) => item.length > 0);
  const summary: EvaluatorVerdictSummary = {
    verdict: input.verdict,
    reasons: reasons.length > 0 ? reasons : [input.summary.trim()],
    evidence_refs: [
      ...input.evidence_refs,
      ...input.criteria.flatMap((c) => c.evidence_refs),
    ].filter((ref, index, array) => array.indexOf(ref) === index),
    required_changes: [...input.required_changes],
    criteria: input.criteria.map((criterion) => ({
      ...(criterion.criterion_id ? { criterion_id: criterion.criterion_id } : {}),
      criterion: criterion.criterion,
      status: criterion.status,
      evidence_refs: [...criterion.evidence_refs],
    })),
    ...(input.unavailable_reason ? { unavailable_reason: input.unavailable_reason } : {}),
    verifier_profile: 'evaluator:clean-room',
  };
  return { ok: true, verdict: summary };
}

export function fallbackEvaluatorVerdict(summary: string, reason: string): EvaluatorVerdictSummary {
  return {
    verdict: 'unavailable',
    reasons: [summary.slice(0, 480), reason.slice(0, 200)],
    evidence_refs: [],
    required_changes: [],
    criteria: [],
    unavailable_reason:
      reason === 'model_unavailable' ||
      reason === 'browser_unavailable' ||
      reason === 'sandbox_unavailable' ||
      reason === 'budget_exhausted' ||
      reason === 'missing_artifact' ||
      reason === 'env_unavailable'
        ? reason
        : 'env_unavailable',
    verifier_profile: 'evaluator:clean-room',
  };
}

export function persistEvaluatorVerdict(
  db: DatabaseSync,
  evaluatorRunId: string,
  verdict: EvaluatorVerdictSummary,
): void {
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO run_context (run_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(run_id, key) DO UPDATE SET
       value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(
    evaluatorRunId,
    EVALUATOR_VERDICT_CONTEXT_KEY,
    JSON.stringify({ version: 1, run_id: evaluatorRunId, verdict }),
    nowIso,
  );
}

export function loadPersistedEvaluatorVerdict(
  db: DatabaseSync,
  evaluatorRunId: string,
): EvaluatorVerdictSummary | null {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(evaluatorRunId, EVALUATOR_VERDICT_CONTEXT_KEY) as { value_json: string } | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.value_json) as { verdict?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.verdict) return null;
    const verdict = parsed.verdict as Partial<EvaluatorVerdictSummary>;
    if (
      !verdict ||
      typeof verdict !== 'object' ||
      !['pass', 'needs_fix', 'reject', 'unavailable'].includes(String(verdict.verdict))
    ) {
      return null;
    }
    return {
      verdict: verdict.verdict as VerificationVerdict,
      reasons: Array.isArray(verdict.reasons) ? verdict.reasons.map(String).slice(0, 32) : [],
      evidence_refs: Array.isArray(verdict.evidence_refs)
        ? verdict.evidence_refs.map(String).slice(0, 64)
        : [],
      required_changes: Array.isArray(verdict.required_changes)
        ? verdict.required_changes.map(String).slice(0, 32)
        : [],
      criteria: Array.isArray(verdict.criteria) ? verdict.criteria : [],
      ...(typeof verdict.unavailable_reason === 'string'
        ? { unavailable_reason: verdict.unavailable_reason }
        : {}),
      verifier_profile: 'evaluator:clean-room',
    };
  } catch {
    return null;
  }
}

export function evaluatorVerdictToJson(verdict: EvaluatorVerdictSummary): string {
  return JSON.stringify(verdict);
}

const ALLOWED_VERDICT_SUMMARY_KEYS = new Set([
  'verdict',
  'reasons',
  'evidence_refs',
  'required_changes',
  'criteria',
  'unavailable_reason',
  'verifier_profile',
]);

export function parseEvaluatorVerdictSummary(raw: string): EvaluatorVerdictSummary | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_VERDICT_SUMMARY_KEYS.has(key)) return null;
    }
    if (!['pass', 'needs_fix', 'reject', 'unavailable'].includes(String(parsed['verdict']))) {
      return null;
    }
    if (
      parsed['verifier_profile'] !== undefined &&
      parsed['verifier_profile'] !== 'evaluator:clean-room'
    ) {
      return null;
    }
    const boundList = (value: unknown, maxItems: number, maxChars: number): string[] =>
      Array.isArray(value)
        ? value.slice(0, maxItems).map((item) => String(item).slice(0, maxChars))
        : [];
    return {
      verdict: parsed['verdict'] as VerificationVerdict,
      reasons: boundList(parsed['reasons'], 16, 500),
      evidence_refs: boundList(parsed['evidence_refs'], 64, 160),
      required_changes: boundList(parsed['required_changes'], 16, 500),
      criteria: Array.isArray(parsed['criteria'])
        ? (parsed['criteria'] as EvaluatorVerdictSummary['criteria']).slice(0, 64)
        : [],
      ...(typeof parsed['unavailable_reason'] === 'string'
        ? { unavailable_reason: parsed['unavailable_reason'] }
        : {}),
      verifier_profile: 'evaluator:clean-room',
    };
  } catch {
    return null;
  }
}
