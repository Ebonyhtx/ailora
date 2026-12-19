#!/usr/bin/env node
/**
 * Probe D① (ADR-0070): DOM-pruned candidate selection with the thin DecisionPort.
 *
 * Builds 30 deterministic pruned-DOM samples (task sentence + 6-9 candidate elements),
 * then measures selection accuracy and latency through the REAL production
 * `createDecisionPort` implementation (compiled dist) with an injected transport that talks
 * to an in-process loopback mock HTTP endpoint. https-only + vault/ssrf.ts production guard
 * is NOT relaxed; the mock endpoint server binds 127.0.0.1 and is reachable only inside this
 * probe's transport function. No external credentials or network requests are made.
 *
 * Also explicitly verifies the production guard is intact (plain HTTP config rejected by the
 * protocol schema; https://127.0.0.1 blocked by SSRF before transport is called).
 *
 * Writes JSON + Markdown to the local untracked output directory (default `.ailora-e2e-runs/probes/`; pass `--out` to override).
 */

import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const PROBE_DIR = resolve(ROOT, '.ailora-e2e-runs/probes');

function parseArgs(argv) {
  let outDir = PROBE_DIR;
  let delayMs = 0;
  let model = 'probe-dom-mini';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (arg === '--out') outDir = next();
    else if (arg.startsWith('--out=')) outDir = arg.slice(6);
    else if (arg === '--delay-ms') delayMs = Math.max(0, Number(next()) || 0);
    else if (arg.startsWith('--delay-ms=')) delayMs = Math.max(0, Number(arg.slice(11)) || 0);
    else if (arg === '--model') model = next();
    else if (arg.startsWith('--model=')) model = arg.slice(8);
  }
  return { outDir: outDir ? resolve(ROOT, outDir) : PROBE_DIR, delayMs, model };
}

function tokenize(text) {
  const tokens = new Set();
  const runs = text.match(/[\p{Script=Han}\p{L}\p{N}]+/gu) ?? [];
  for (const run of runs) {
    const lowered = run.toLowerCase();
    if (/^[a-z0-9]+$/i.test(run)) {
      tokens.add(lowered);
      continue;
    }
    const chars = [...lowered];
    for (const ch of chars) tokens.add(ch);
    for (let i = 0; i < chars.length - 1; i += 1) tokens.add(`${chars[i]}${chars[i + 1]}`);
  }
  return tokens;
}

function overlapScore(task, label) {
  const taskTokens = tokenize(task);
  const labelTokens = tokenize(label);
  let overlap = 0;
  for (const token of labelTokens) {
    if (taskTokens.has(token)) overlap += token.length >= 2 ? 2 : 1;
  }
  return overlap / Math.sqrt(Math.max(1, labelTokens.size));
}

/** Deterministic mock "DOM selector" model served over loopback HTTP in this probe only. */
function mockSelect({ task_sentence, candidates }) {
  let best = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const score = overlapScore(task_sentence, candidate.label);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return { selected_id: best ? best.id : null };
}

function buildSamples() {
  const themes = [
    '青瓷茶具',
    '清墨笔记本',
    '夜读台灯',
    '素笺书签',
    '松烟钢笔',
    '竹影风铃',
    '云岫靠枕',
    '霜白雨伞',
    '琥珀杯子',
    '晨光书架',
  ];
  const samples = [];
  let sampleIndex = 0;
  for (let themeIndex = 0; themeIndex < themes.length; themeIndex += 1) {
    const theme = themes[themeIndex];
    const other = themes[(themeIndex + 3) % themes.length];
    const fullDom = [
      `<header><nav><a>首页</a><a>分类</a><a>活动</a><a>帮助</a><input placeholder="搜索商品" /></nav></header>`,
      `<aside><button>筛选</button><button>排序</button><a>我的订单</a><a>购物车</a><a>消息</a></aside>`,
      `<main><h1>${theme} 专场</h1><p>这里是${theme}的商品详情与推荐说明，包含材质、尺寸、配送和售后说明。</p>`,
      `<button>${theme} 加入购物车</button><button>立即购买</button><a>${theme} 商品详情页</a>`,
      `<a>${other} 商品详情页</a><button>收藏</button><button>分享</button>`,
      `<form><label>数量<input placeholder="数量" /></label><label>优惠码<input placeholder="优惠码" /></label>`,
      `<label>收件人<input placeholder="收件人" /></label><label>电话<input placeholder="电话" /></label>`,
      `<label>备注<input placeholder="备注" /></label><button>提交订单</button></form></main>`,
      `<footer><a>隐私政策</a><a>服务条款</a><a>联系客服</a></footer>`,
    ].join('\n');
    const variants = [
      {
        task: `打开${theme}的商品详情页`,
        expectedLabel: `${theme} 商品详情页`,
        labels: [
          `${theme} 商品详情页`,
          `${other} 商品详情页`,
          '加入购物车',
          '立即购买',
          '返回上一页',
          '搜索商品',
          '筛选按钮',
          '下一页',
        ],
      },
      {
        task: `点击${theme}的加入购物车按钮`,
        expectedLabel: `${theme} 加入购物车`,
        labels: [
          `${theme} 加入购物车`,
          `${other} 加入购物车`,
          '立即购买',
          '收藏',
          '分享',
          '返回',
          '查看购物车',
        ],
      },
      {
        task: `在${theme}订单里填写备注`,
        expectedLabel: '备注输入框（订单）',
        labels: [
          '备注输入框（订单）',
          '添加备注输入框',
          '搜索输入框',
          '优惠码输入框',
          '数量输入框',
          '收件人输入框',
          '电话输入框',
          '提交订单按钮',
        ],
      },
    ];
    for (const variant of variants) {
      const candidates = variant.labels.map((label, index) => ({
        id: `el_${sampleIndex}_${index}`,
        label,
      }));
      const expected = candidates.find((candidate) => candidate.label === variant.expectedLabel);
      const fullChars = fullDom.length;
      const candidateChars = JSON.stringify(candidates).length;
      samples.push({
        id: `dom_sample_${String(sampleIndex + 1).padStart(2, '0')}`,
        task_sentence: variant.task,
        candidates,
        expected_id: expected ? expected.id : candidates[0].id,
        expected_label: variant.expectedLabel,
        full_dom_chars: fullChars,
        pruned_candidate_chars: candidateChars,
        candidate_count: candidates.length,
      });
      sampleIndex += 1;
    }
  }
  return samples;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const distPaths = {
    db: resolve(ROOT, 'apps/server/dist/db/index.js'),
    vault: resolve(ROOT, 'apps/server/dist/vault/index.js'),
    llm: resolve(ROOT, 'apps/server/dist/llm/index.js'),
    protocol: resolve(ROOT, 'packages/protocol/dist/index.js'),
  };
  for (const [name, path] of Object.entries(distPaths)) {
    if (!existsSync(path)) {
      throw new Error(
        `Missing built ${name} artifact at ${path}; run \`pnpm build\` before probe D1`,
      );
    }
  }
  const protocol = await import(pathToFileURL(distPaths.protocol).href);
  const dbMod = await import(pathToFileURL(distPaths.db).href);
  const vaultMod = await import(pathToFileURL(distPaths.vault).href);
  const llmMod = await import(pathToFileURL(distPaths.llm).href);

  const samples = buildSamples();
  let mockRequests = 0;
  const lastRequestSizes = [];
  const mockServer = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      mockRequests += 1;
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400);
        res.end('{}');
        return;
      }
      lastRequestSizes.push(JSON.stringify(body).length);
      const delay = opts.delayMs;
      const finish = () => {
        const result = mockSelect({
          task_sentence: String(body.task_sentence ?? ''),
          candidates: Array.isArray(body.candidates) ? body.candidates : [],
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      };
      if (delay > 0) setTimeout(finish, delay);
      else finish();
    });
  });
  await new Promise((resolvePromise) => mockServer.listen(0, '127.0.0.1', resolvePromise));
  const mockPort = mockServer.address().port;
  const mockUrl = `http://127.0.0.1:${mockPort}/select`;

  const tempRoot = mkdtempSync(join(tmpdir(), 'ailora-probe-d1-'));
  const db = dbMod.openAiloraDatabase({ dbPath: ':memory:' });
  let report;
  try {
    dbMod.runMigrations(db);
    const vault = new vaultMod.SealedVault(join(tempRoot, 'vault.enc'));
    vault.create('probe-decision-port-master-key');
    vault.setSecret('cred://probe_decision', 'probe-local-mock-secret');

    const config = protocol.DecisionPortConfigSchema.parse({
      mode: 'compatible_http',
      base_url: 'https://probe-decision.example.invalid/select',
      model: opts.model,
      api_key_ref: 'cred://probe_decision',
      timeout_ms: 2000,
    });

    // Production transport callback in this probe only: rewrites the validated HTTPS URL to
    // the loopback mock HTTP endpoint. Production DecisionPort still runs its own schema,
    // vault secret lookup, SSRF validation (using a public test DNS answer), timeout and
    // response validation. No production code is modified.
    const transport = async (_target, init) => {
      const payload = String(init.body ?? '{}');
      const res = await fetch(mockUrl, {
        method: 'POST',
        headers: init.headers,
        body: payload,
      });
      return res;
    };
    const dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const port = llmMod.createDecisionPort({ db, vault, config, transport, dnsLookup });
    if (!port) throw new Error('createDecisionPort returned null for valid compatible_http config');

    const results = [];
    for (const sample of samples) {
      const started = performance.now();
      const selected = await port.select({
        task_sentence: sample.task_sentence,
        candidates: sample.candidates,
      });
      const latencyMs = performance.now() - started;
      results.push({
        sample_id: sample.id,
        selected_id: selected.selected_id,
        expected_id: sample.expected_id,
        correct: selected.selected_id === sample.expected_id,
        latency_ms: Math.round(latencyMs * 1000) / 1000,
        candidate_count: sample.candidate_count,
        full_dom_chars: sample.full_dom_chars,
        pruned_candidate_chars: sample.pruned_candidate_chars,
      });
    }

    // Production guard intact checks: HTTP config rejected by schema; loopback https IP
    // blocked by SSRF guard before transport is invoked.
    const schemaRejectsHttp = !protocol.DecisionPortConfigSchema.safeParse({
      mode: 'compatible_http',
      base_url: `http://127.0.0.1:${mockPort}/select`,
      model: opts.model,
    }).success;
    let blockedTransportCalls = 0;
    const blockedPort = llmMod.createDecisionPort({
      db,
      vault,
      config: protocol.DecisionPortConfigSchema.parse({
        mode: 'compatible_http',
        base_url: 'https://127.0.0.1/select',
        model: opts.model,
        timeout_ms: 2000,
      }),
      transport: async () => {
        blockedTransportCalls += 1;
        return new Response('{}');
      },
      dnsLookup,
    });
    const blockedResult = await blockedPort.select({
      task_sentence: 'select candidate',
      candidates: [{ id: 'cand_a', label: 'Candidate A' }],
    });
    const ssrfBlocksLoopback = blockedTransportCalls === 0 && blockedResult.selected_id === null;

    const latencies = results.map((r) => r.latency_ms).sort((a, b) => a - b);
    const correct = results.filter((r) => r.correct).length;
    const avgCandidates = results.reduce((sum, r) => sum + r.candidate_count, 0) / results.length;
    const avgFullChars = results.reduce((sum, r) => sum + r.full_dom_chars, 0) / results.length;
    const avgPrunedChars =
      results.reduce((sum, r) => sum + r.pruned_candidate_chars, 0) / results.length;
    const selectionRate = Math.round((correct / results.length) * 10_000) / 10_000;
    const latencyP50 = Math.round(percentile(latencies, 50) * 1000) / 1000;
    const latencyP95 = Math.round(percentile(latencies, 95) * 1000) / 1000;
    const meanLatency =
      Math.round((latencies.reduce((sum, value) => sum + value, 0) / latencies.length) * 1000) /
      1000;

    report = {
      probe: 'D1',
      generated_at: new Date().toISOString(),
      sample_count: samples.length,
      request_protocol: {
        model: opts.model,
        loopback_mock_delay_ms: opts.delayMs,
        mock_requests: mockRequests,
        avg_request_bytes:
          Math.round(
            (lastRequestSizes.reduce((sum, value) => sum + value, 0) /
              Math.max(1, lastRequestSizes.length)) *
              10,
          ) / 10,
      },
      pruning: {
        avg_candidates: Math.round(avgCandidates * 100) / 100,
        avg_full_dom_chars: Math.round(avgFullChars),
        avg_pruned_candidate_chars: Math.round(avgPrunedChars),
        char_reduction_ratio:
          Math.round((1 - avgPrunedChars / Math.max(1, avgFullChars)) * 10_000) / 10_000,
      },
      mock_decision_port: {
        selection_rate: selectionRate,
        correct,
        total: results.length,
        latency_p50_ms: latencyP50,
        latency_p95_ms: latencyP95,
        mean_latency_ms: meanLatency,
      },
      main_llm_baseline: {
        status: 'not_measured',
        reason:
          'Approved probe D1 must not call external providers or consume credentials; no authorized external endpoint was configured for this probe. Threshold comparison against a real main LLM remains pending.',
        required_for_decision:
          'Run the same 30 pruned samples through a real configured main LLM endpoint and compare selection rate plus latency before wiring Phase 4+.',
      },
      production_guard_intact: {
        https_only_schema_rejects_http_loopback: schemaRejectsHttp,
        ssrf_blocks_https_loopback_without_transport_call: ssrfBlocksLoopback,
        loopback_mock_http_lives_only_inside_probe_transport: true,
      },
      decision: {
        status: 'defer_integration_default_off',
        reasons: [
          'Selection rate on the deterministic mock is recorded only as a harness sanity check, not evidence of real model parity.',
          'Main LLM baseline was intentionally not called (no external credentials/sessions); latency parity (~10x faster) cannot be concluded yet.',
          'Production DecisionPort remains off by default and is not wired into any production path.',
        ],
      },
      samples: results,
    };

    if (!schemaRejectsHttp || !ssrfBlocksLoopback) {
      throw new Error('Production DecisionPort guard regression detected');
    }
  } finally {
    db.close();
    await new Promise((resolvePromise) => mockServer.close(resolvePromise));
    rmSync(tempRoot, { recursive: true, force: true });
  }

  mkdirSync(opts.outDir, { recursive: true });
  const stamp = report.generated_at.replace(/[:.]/g, '-').slice(0, 19);
  const jsonPath = join(opts.outDir, `probe-D1-decision-dom-${stamp}.json`);
  const mdPath = join(opts.outDir, `probe-D1-decision-dom-${stamp}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const md = [
    '# Probe D① — DOM 剪枝候选选择（DecisionPort）',
    '',
    `- 生成时间：${report.generated_at}`,
    `- 样本数：${report.sample_count}（每样本 ${report.pruning.avg_candidates} 个候选）`,
    `- 剪枝前模拟 DOM 字符：${report.pruning.avg_full_dom_chars}；剪枝后候选 JSON：${report.pruning.avg_pruned_candidate_chars}（缩减 ${(report.pruning.char_reduction_ratio * 100).toFixed(1)}%）`,
    `- 请求均值：${report.request_protocol.avg_request_bytes} 字节，mock 延迟 ${report.request_protocol.loopback_mock_delay_ms} ms`,
    '',
    '| 指标 | 值 |',
    '| :--- | ---: |',
    `| mock 选中率 | ${report.mock_decision_port.selection_rate} (${report.mock_decision_port.correct}/${report.mock_decision_port.total}) |`,
    `| 延迟 p50 | ${report.mock_decision_port.latency_p50_ms} ms |`,
    `| 延迟 p95 | ${report.mock_decision_port.latency_p95_ms} ms |`,
    '',
    '## 主 LLM 基线',
    '',
    `- 状态：${report.main_llm_baseline.status}`,
    `- 原因：${report.main_llm_baseline.reason}`,
    '- 待办：接入 Phase 4 前用真实配置的模型对同一批样本复测选中率与延迟。',
    '',
    '## 生产边界校验',
    '',
    `- HTTPS-only schema 拒绝 HTTP loopback：${report.production_guard_intact.https_only_schema_rejects_http_loopback}`,
    `- SSRF 守卫拦截 https://127.0.0.1 且未调用 transport：${report.production_guard_intact.ssrf_blocks_https_loopback_without_transport_call}`,
    '- loopback mock HTTP 只存在于本探针脚本注入的 transport 中，未修改生产 DecisionPort。',
    '',
    '## 结论',
    '',
    `- \`${report.decision.status}\``,
    ...report.decision.reasons.map((reason) => `- ${reason}`),
    '',
  ].join('\n');
  writeFileSync(mdPath, md, 'utf8');
  console.log(
    JSON.stringify(
      {
        report: { json: jsonPath, md: mdPath },
        selection: report.mock_decision_port,
        pruning: report.pruning,
        production_guard_intact: report.production_guard_intact,
        decision: report.decision,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
