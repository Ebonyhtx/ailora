#!/usr/bin/env node
/**
 * Probe A (ADR-0070): Chinese memory recall tokenizer comparison.
 *
 * Reads real active claims from a local Ailora SQLite DB when available, tops up to a
 * 120-entry deterministic corpus with clearly labeled synthetic memories, then evaluates
 * Recall@5 / MRR / latency on 50 queries for:
 *   - current unicode61 FTS5
 *   - FTS5 trigram
 *   - CJK bigram FTS5 (bigram-segmented temp table, unicode61 tokenizer)
 *   - char-bigram TF-IDF cosine proxy (offline vector baseline; bge-small-zh not installed)
 *   - RRF fusion of trigram + bigram + proxy
 *
 * All temporary FTS tables live in an in-memory SQLite DB; no source DB row is mutated.
 * Writes JSON + Markdown to the local untracked output directory (default `.ailora-e2e-runs/probes/`; pass `--out` to override).
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const PROBE_DIR = resolve(ROOT, '.ailora-e2e-runs/probes');

function parseArgs(argv) {
  let dbPath = '';
  let outDir = PROBE_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (arg === '--db') dbPath = next();
    else if (arg.startsWith('--db=')) dbPath = arg.slice(5);
    else if (arg === '--out') outDir = next();
    else if (arg.startsWith('--out=')) outDir = arg.slice(6);
  }
  return {
    dbPath: dbPath ? resolve(ROOT, dbPath) : '',
    outDir: outDir ? resolve(ROOT, outDir) : PROBE_DIR,
  };
}

function findLatestLocalDb() {
  const runsDir = resolve(ROOT, '.ailora-e2e-runs');
  if (!existsSync(runsDir)) return '';
  const candidates = readdirSync(runsDir)
    .filter((name) => name.startsWith('agent-') && !name.endsWith('.log'))
    .sort()
    .reverse()
    .map((name) => join(runsDir, name, 'ailora-data', 'data', 'ailora.db'))
    .filter((path) => existsSync(path));
  for (const path of candidates) {
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      const count = db.prepare('SELECT COUNT(*) AS cnt FROM claims').get().cnt;
      db.close();
      if (Number(count) > 0) return path;
    } catch {
      // Try next candidate.
    }
  }
  for (const fallback of ['.ailora-data/data/ailora.db', '.ailora-dev-data/data/ailora.db']) {
    const path = resolve(ROOT, fallback);
    if (existsSync(path)) return path;
  }
  return '';
}

function loadRealClaims(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT id, topic, text, salience
         FROM claims
         WHERE status = 'active' AND tier != 'pending' AND length(trim(text)) > 0
         ORDER BY salience DESC, updated_at DESC, rowid DESC
         LIMIT 200`,
      )
      .all();
    return rows.map((row) => ({
      id: String(row.id),
      topic: String(row.topic ?? 'fact'),
      text: String(row.text).trim(),
      source: 'real',
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function buildSyntheticMemories(count) {
  const themes = ['清墨', '青瓷', '夜读', '素笺', '晨光', '松烟', '竹影', '云岫', '霜白', '琥珀'];
  const items = [
    '笔记本',
    '茶具',
    '台灯',
    '书签',
    '风铃',
    '靠枕',
    '钢笔',
    '雨伞',
    '杯子',
    '书架',
    '收纳盒',
  ];
  const seasons = ['冬日', '春日', '夏夜', '秋天', '清晨', '夜晚'];
  const out = [];
  let index = 0;
  for (const theme of themes) {
    for (const item of items) {
      if (out.length >= count) break;
      const season = seasons[index % seasons.length];
      out.push({
        id: `syn_mem_${String(index + 1).padStart(3, '0')}`,
        topic: 'preference',
        text: `关于${theme}风格的${item}：用户希望留在书房，${season}使用。`,
        source: 'synthetic',
        query: `${theme}${item}`,
      });
      index += 1;
    }
  }
  return out;
}

function deriveRealQuery(text) {
  const clean = text.replace(/[^\p{L}\p{N}]+/gu, '');
  let trimmed = clean.replace(/^(?:用户|我|偏好|喜欢|习惯|通常|总是|希望|记住|关于|对)+/u, '');
  if (trimmed.length < 3) trimmed = clean;
  return trimmed.slice(0, Math.min(6, trimmed.length));
}

function tokenizeFtsQuery(raw) {
  const tokens = raw
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) return '';
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' OR ');
}

function cjkBigrams(text) {
  const tokens = [];
  const runs = text.match(/[\p{Script=Han}\p{L}\p{N}]+/gu) ?? [];
  for (const run of runs) {
    const chars = [...run.toLowerCase()];
    if (chars.length === 1) {
      tokens.push(chars[0]);
      continue;
    }
    if (/^[a-z0-9]+$/i.test(run)) {
      tokens.push(run.toLowerCase());
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.push(`${chars[i]}${chars[i + 1]}`);
    }
  }
  return tokens;
}

function bigramQuery(raw) {
  const tokens = cjkBigrams(raw).map((token) => `"${token.replaceAll('"', '""')}"`);
  return tokens.join(' OR ');
}

function cjkTrigrams(text) {
  const tokens = [];
  const runs = text.match(/[\p{Script=Han}\p{L}\p{N}]+/gu) ?? [];
  for (const run of runs) {
    const chars = [...run.toLowerCase()];
    if (chars.length < 3) continue;
    for (let i = 0; i < chars.length - 2; i += 1) {
      tokens.push(`${chars[i]}${chars[i + 1]}${chars[i + 2]}`);
    }
  }
  return tokens;
}

function trigramOrQuery(raw) {
  const tokens = [...new Set(cjkTrigrams(raw))].slice(0, 12);
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' OR ');
}

function buildFtsDb(corpus) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE VIRTUAL TABLE fts_unicode USING fts5(id UNINDEXED, text, tokenize='unicode61');
    CREATE VIRTUAL TABLE fts_trigram USING fts5(id UNINDEXED, text, tokenize='trigram');
    CREATE VIRTUAL TABLE fts_bigram USING fts5(id UNINDEXED, bigrams, tokenize='unicode61');
  `);
  const insU = db.prepare('INSERT INTO fts_unicode(id, text) VALUES (?, ?)');
  const insT = db.prepare('INSERT INTO fts_trigram(id, text) VALUES (?, ?)');
  const insB = db.prepare('INSERT INTO fts_bigram(id, bigrams) VALUES (?, ?)');
  for (const entry of corpus) {
    insU.run(entry.id, entry.text);
    insT.run(entry.id, entry.text);
    insB.run(entry.id, cjkBigrams(entry.text).join(' '));
  }
  return db;
}

function ftsSearch(db, table, query, limit = 5) {
  if (!query) return [];
  try {
    return db
      .prepare(
        `SELECT id, bm25(${table}) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score ASC LIMIT ?`,
      )
      .all(query, limit)
      .map((row) => String(row.id));
  } catch {
    return [];
  }
}

function buildBigramVectors(corpus) {
  const docs = corpus.map((entry) => {
    const counts = new Map();
    const grams = cjkBigrams(entry.text);
    for (const gram of grams) counts.set(gram, (counts.get(gram) ?? 0) + 1);
    return { id: entry.id, counts, length: grams.length };
  });
  const df = new Map();
  for (const doc of docs) {
    for (const gram of doc.counts.keys()) df.set(gram, (df.get(gram) ?? 0) + 1);
  }
  const total = docs.length;
  const norms = new Map();
  for (const doc of docs) {
    let norm = 0;
    for (const [gram, count] of doc.counts) {
      const idf = Math.log(1 + total / (df.get(gram) ?? 1));
      const tf = count / Math.max(1, doc.length);
      norm += (tf * idf) ** 2;
    }
    norms.set(doc.id, Math.sqrt(norm));
  }
  return { docs, df, norms, total };
}

function vectorSearch(index, query, limit = 5) {
  const qCounts = new Map();
  const qGrams = cjkBigrams(query);
  for (const gram of qGrams) qCounts.set(gram, (qCounts.get(gram) ?? 0) + 1);
  if (qCounts.size === 0) return [];
  let qNorm = 0;
  const qWeights = new Map();
  for (const [gram, count] of qCounts) {
    const idf = Math.log(1 + index.total / (index.df.get(gram) ?? 1));
    const tf = count / Math.max(1, qGrams.length);
    const weight = tf * idf;
    qWeights.set(gram, weight);
    qNorm += weight ** 2;
  }
  qNorm = Math.sqrt(qNorm);
  if (qNorm === 0) return [];
  const scored = [];
  for (const doc of index.docs) {
    let dot = 0;
    for (const [gram, qWeight] of qWeights) {
      const dCount = doc.counts.get(gram);
      if (!dCount) continue;
      const idf = Math.log(1 + index.total / (index.df.get(gram) ?? 1));
      const dWeight = (dCount / Math.max(1, doc.length)) * idf;
      dot += qWeight * dWeight;
    }
    const norm = index.norms.get(doc.id) ?? 0;
    if (dot <= 0 || norm === 0) continue;
    scored.push({ id: doc.id, score: dot / (qNorm * norm) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((item) => item.id);
}

function rrfFuse(rankings, k = 60, limit = 5) {
  const scores = new Map();
  for (const ranking of rankings) {
    ranking.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([id]) => id);
}

function evaluate(queries, runSearch) {
  const latencies = [];
  let recallHits = 0;
  let reciprocalSum = 0;
  let candidateSum = 0;
  for (const query of queries) {
    const started = performance.now();
    const ids = runSearch(query);
    latencies.push(performance.now() - started);
    candidateSum += ids.length;
    const rank = ids.indexOf(query.targetId);
    if (rank >= 0 && rank < 5) {
      recallHits += 1;
      reciprocalSum += 1 / (rank + 1);
    }
  }
  latencies.sort((a, b) => a - b);
  const percentile = (p) => {
    if (latencies.length === 0) return 0;
    const index = Math.min(latencies.length - 1, Math.ceil((p / 100) * latencies.length) - 1);
    return latencies[Math.max(0, index)];
  };
  return {
    recall_at_5: Math.round((recallHits / queries.length) * 10_000) / 10_000,
    mrr: Math.round((reciprocalSum / queries.length) * 10_000) / 10_000,
    avg_results: Math.round((candidateSum / queries.length) * 100) / 100,
    latency_p50_ms: Math.round(percentile(50) * 1000) / 1000,
    latency_p95_ms: Math.round(percentile(95) * 1000) / 1000,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dbPath = opts.dbPath || findLatestLocalDb();
  const realClaims = loadRealClaims(dbPath);
  const syntheticCount = Math.max(0, 120 - realClaims.length);
  const synthetic = buildSyntheticMemories(syntheticCount);
  const corpus = [...realClaims, ...synthetic];
  const byId = new Map(corpus.map((entry) => [entry.id, entry]));

  const queries = [];
  for (const real of realClaims) {
    const query = deriveRealQuery(real.text);
    if (query) queries.push({ query, targetId: real.id, source: real.source });
  }
  for (const entry of synthetic) {
    queries.push({ query: entry.query, targetId: entry.id, source: entry.source });
  }
  // Deterministic spread to exactly 50 queries, preferring early real + spread synthetic.
  const selectedQueries = [];
  const realQueries = queries.filter((query) => query.source === 'real');
  const syntheticQueries = queries.filter((query) => query.source === 'synthetic');
  for (const query of realQueries.slice(0, 18)) selectedQueries.push(query);
  const remaining = Math.max(0, 50 - selectedQueries.length);
  const step = Math.max(1, Math.floor(syntheticQueries.length / Math.max(1, remaining)));
  for (let i = 0; selectedQueries.length < 50 && i < syntheticQueries.length; i += step) {
    selectedQueries.push(syntheticQueries[i]);
  }
  for (let i = 0; selectedQueries.length < 50 && i < queries.length; i += 1) {
    if (!selectedQueries.includes(queries[i])) selectedQueries.push(queries[i]);
  }

  const ftsDb = buildFtsDb(corpus);
  const vectorIndex = buildBigramVectors(corpus);
  const searches = {
    unicode61: (q) => ftsSearch(ftsDb, 'fts_unicode', tokenizeFtsQuery(q.query), 5),
    trigram_phrase: (q) => ftsSearch(ftsDb, 'fts_trigram', tokenizeFtsQuery(q.query), 5),
    trigram_or: (q) => ftsSearch(ftsDb, 'fts_trigram', trigramOrQuery(q.query), 5),
    cjk_bigram_fts: (q) => ftsSearch(ftsDb, 'fts_bigram', bigramQuery(q.query), 5),
    char_bigram_tfidf_proxy: (q) => vectorSearch(vectorIndex, q.query, 5),
    rrf_trigram_bigram_proxy: (q) =>
      rrfFuse(
        [
          ftsSearch(ftsDb, 'fts_trigram', trigramOrQuery(q.query), 10),
          ftsSearch(ftsDb, 'fts_bigram', bigramQuery(q.query), 10),
          vectorSearch(vectorIndex, q.query, 10),
        ],
        60,
        5,
      ),
  };
  const metrics = {};
  for (const [name, runSearch] of Object.entries(searches)) {
    metrics[name] = evaluate(selectedQueries, runSearch);
  }

  const pureNames = ['trigram_phrase', 'trigram_or', 'cjk_bigram_fts'];
  const bestLexicalName = pureNames.reduce((best, name) =>
    metrics[name].recall_at_5 > metrics[best].recall_at_5 ? name : best,
  );
  const bestPure = metrics[bestLexicalName].recall_at_5;
  const proxyGain = metrics.char_bigram_tfidf_proxy.recall_at_5 - bestPure;
  const decision =
    bestPure >= 0.7
      ? 'pure_tokenizer_sufficient_no_vector'
      : proxyGain >= 0.15
        ? 'consider_opt_in_vector_adr'
        : 'inconclusive_no_vector_adopt_now';

  const report = {
    probe: 'A',
    generated_at: new Date().toISOString(),
    source_db: dbPath || null,
    corpus: {
      total: corpus.length,
      real_claims: realClaims.length,
      synthetic_claims: synthetic.length,
      note:
        realClaims.length < 100
          ? 'Local DB had fewer than 100 active claims; remaining corpus entries are deterministic synthetic Chinese memories (clearly labeled).'
          : 'Corpus sourced from local active claims.',
    },
    queries: {
      total: selectedQueries.length,
      real_targets: selectedQueries.filter((query) => query.source === 'real').length,
      synthetic_targets: selectedQueries.filter((query) => query.source === 'synthetic').length,
      sample: selectedQueries.slice(0, 8).map((query) => ({
        query: query.query,
        target: byId.get(query.targetId)?.text.slice(0, 60),
        source: query.source,
      })),
    },
    tokenizer_baseline: 'unicode61 (current claims_fts)',
    vector_backend:
      'char_bigram_tfidf_cosine_proxy (bge-small-zh not installed; offline lexical proxy only)',
    metrics,
    decision: {
      best_pure_tokenizer: bestLexicalName,
      best_pure_recall_at_5: bestPure,
      proxy_recall_gain: Math.round(proxyGain * 10_000) / 10_000,
      outcome: decision,
      thresholds: {
        pure_tokenizer_sufficient: '>= 0.70 Recall@5',
        opt_in_vector_gain: '>= 0.15 Recall@5 over best pure tokenizer',
      },
    },
  };

  mkdirSync(opts.outDir, { recursive: true });
  const stamp = report.generated_at.replace(/[:.]/g, '-').slice(0, 19);
  const jsonPath = join(opts.outDir, `probe-A-recall-${stamp}.json`);
  const mdPath = join(opts.outDir, `probe-A-recall-${stamp}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const md = [
    '# Probe A — 中文记忆召回分词基线',
    '',
    `- 生成时间：${report.generated_at}`,
    `- 来源 DB：${report.source_db ?? 'none (synthetic-only corpus)'}`,
    `- 语料：${report.corpus.total} 条（真实 ${report.corpus.real_claims} / 合成 ${report.corpus.synthetic_claims}）`,
    `- 查询：${report.queries.total} 条（真实目标 ${report.queries.real_targets} / 合成目标 ${report.queries.synthetic_targets}）`,
    `- 向量基线：${report.vector_backend}`,
    '',
    '| 方案 | Recall@5 | MRR | 平均结果数 | p50 ms | p95 ms |',
    '| :--- | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(metrics).map(
      ([name, m]) =>
        `| ${name} | ${m.recall_at_5} | ${m.mrr} | ${m.avg_results} | ${m.latency_p50_ms} | ${m.latency_p95_ms} |`,
    ),
    '',
    '## 判定',
    '',
    `- 最佳纯分词：${bestLexicalName}，Recall@5 = ${bestPure}`,
    `- 向量代理增益：${report.decision.proxy_recall_gain}`,
    `- 结论：\`${decision}\``,
    '',
    '> 真实向量模型（bge-small-zh）未在本机安装且探针不调用外部凭据；向量列仅为离线字 bigram TF-IDF 余弦代理，不足以替代真实语义模型评估。',
    '',
    '样本查询摘录：',
    ...report.queries.sample.map(
      (sample) => `- \`${sample.query}\` → ${sample.target}（${sample.source}）`,
    ),
    '',
  ].join('\n');
  writeFileSync(mdPath, md, 'utf8');
  console.log(
    JSON.stringify(
      { report: { json: jsonPath, md: mdPath }, decision: report.decision, metrics },
      null,
      2,
    ),
  );
}

main();
