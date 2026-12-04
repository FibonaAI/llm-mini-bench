// Per-target run history for the task picker: a read-only projection of recorded run summaries.
// Identity is the exact submitted pair (route_id, thinking) within one bank version; never a model-name match.

/** Exact history identity for one submitted route/Thinking pair. */
export const targetHistoryKey = (routeId, thinking) => JSON.stringify([routeId, thinking]);

const ACTIVE_STATUSES = new Set(['queued', 'running', 'cancelling']);
const count = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
const timeOf = value => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
};

/** Summarize one run's recorded outcome with the same three anomaly categories as task history. */
export function runOutcome(run) {
  const counts = run?.sample_status_counts || {};
  const quality = run?.result_quality || {};
  const endedAfterTimeout = count(quality.ended_after_timeout_samples);
  const timeout = count(counts.timeout) + endedAfterTimeout;
  const endedAfterNonModel = count(
    quality.ended_after_non_model_samples ?? count(quality.ended_after_submission_samples) - endedAfterTimeout
  );
  const modelAnomaly = count(quality.model_anomaly_samples ?? quality.no_submission_samples);
  const status = typeof run?.status === 'string' ? run.status : '';
  const notes = [];
  let tone, label;
  if (status === 'queued') [tone, label] = ['queued', '排队中'];
  else if (status === 'running') [tone, label] = ['running', '运行中'];
  else if (status === 'cancelling') [tone, label] = ['cancelling', '取消中'];
  else if (status === 'failed') [tone, label] = ['failed', count(counts.completed) > 0 ? '部分失败' : '失败'];
  else if (status === 'interrupted') [tone, label] = ['interrupted', '中断'];
  else if (status === 'cancelled') [tone, label] = ['cancelled', '已取消'];
  else if (status === 'incomplete') [tone, label] = ['timeout', '未完成'];
  else if (status === 'completed') {
    if (timeout) notes.push(`${timeout} 超时`);
    if (endedAfterNonModel) notes.push(`${endedAfterNonModel} 异常`);
    if (modelAnomaly) notes.push(`${modelAnomaly} 未提交`);
    tone = timeout || endedAfterNonModel ? 'timeout' : modelAnomaly ? 'model' : 'completed';
    label = '已完成';
  } else [tone, label] = ['cancelled', status || '状态未知'];
  const metrics = run?.metrics || {};
  const meanScore =
    status === 'completed' &&
    metrics.score_complete === true &&
    typeof metrics.mean_score === 'number' &&
    Number.isFinite(metrics.mean_score)
      ? metrics.mean_score
      : null;
  return { tone, label, notes, meanScore, clean: status === 'completed' && tone === 'completed' };
}

/**
 * Index recorded runs by exact (route_id, thinking) for one bank version.
 * Multi-target legacy runs contribute to each recorded target; run-level outcome is shared.
 * @returns {Map<string, {runCount: number, activeCount: number, last: Object, lastClean: Object|null, baseline: Object|null, baselineCount: number}>}
 */
export function buildTargetHistoryIndex(runs, bankVersion) {
  const index = new Map();
  if (!bankVersion || !Array.isArray(runs)) return index;
  for (const run of runs) {
    // Summaries carry top-level targets/bank_version; older payloads only recorded them under plan.
    const targets = run?.targets ?? run?.plan?.targets;
    const version = run?.bank_version ?? run?.plan?.bank_version;
    if (!run || typeof run.id !== 'string' || version !== bankVersion || !Array.isArray(targets)) continue;
    const promoted = new Set(
      (Array.isArray(run.baseline_targets) ? run.baseline_targets : [])
        .filter(item => typeof item?.baseline_id === 'string' && item.baseline_id)
        .map(item => item.target_id)
    );
    const at = timeOf(run.created_at);
    const outcome = runOutcome(run);
    const entry = { runId: run.id, taskId: run.task_id ?? null, createdAt: run.created_at ?? null, at, status: run.status, ...outcome };
    const seen = new Set();
    for (const target of targets) {
      if (typeof target?.route_id !== 'string' || typeof target.thinking !== 'string' || !target.thinking) continue;
      const key = targetHistoryKey(target.route_id, target.thinking);
      const isBaseline = promoted.has(target.id);
      if (seen.has(key)) {
        // Duplicate pair inside one legacy run: only upgrade baseline membership.
        if (isBaseline) markBaseline(index.get(key), entry);
        continue;
      }
      seen.add(key);
      let item = index.get(key);
      if (!item) {
        item = { runCount: 0, activeCount: 0, last: null, lastClean: null, baseline: null, baselineCount: 0 };
        index.set(key, item);
      }
      item.runCount++;
      if (ACTIVE_STATUSES.has(run.status)) item.activeCount++;
      if (!item.last || at > item.last.at) item.last = entry;
      if (entry.clean && (!item.lastClean || at > item.lastClean.at)) item.lastClean = entry;
      if (isBaseline) markBaseline(item, entry);
    }
  }
  return index;
}

function markBaseline(item, entry) {
  if (!item) return;
  item.baselineCount++;
  if (!item.baseline || entry.at > item.baseline.at) item.baseline = entry;
}

/** Merge several exact leaves (e.g. one Thinking chip across multiple selected accounts). */
export function mergeTargetHistory(items) {
  const present = items.filter(Boolean);
  if (!present.length) return null;
  // A single exact leaf keeps its own record; several leaves always merge so never-run leaves block the baseline marker.
  if (items.length === 1) return present[0];
  const latest = pick =>
    present
      .map(pick)
      .filter(Boolean)
      .sort((a, b) => b.at - a.at)[0] ?? null;
  return {
    runCount: present.reduce((sum, item) => sum + item.runCount, 0),
    activeCount: present.reduce((sum, item) => sum + item.activeCount, 0),
    last: latest(item => item.last),
    lastClean: latest(item => item.lastClean),
    baseline: latest(item => item.baseline),
    baselineCount: present.reduce((sum, item) => sum + item.baselineCount, 0),
    // Baseline marker on a merged chip only when every merged leaf has one.
    allBaseline: present.length === items.length && present.every(item => item.baseline)
  };
}

const pad = value => String(value).padStart(2, '0');
/** Compact local timestamp: omit the year within the current year. */
export function compactTime(value, now = new Date()) {
  const date = new Date(typeof value === 'string' ? value : NaN);
  if (Number.isNaN(date.getTime())) return '时间未记录';
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return date.getFullYear() === now.getFullYear()
    ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    : `${date.getFullYear()}-${day}`;
}

const outcomeText = entry => [entry.label, ...entry.notes].join(' · ');

/**
 * Presentation for one leaf or merged chip; null history means never run in this bank.
 * @param {Object|null} item
 * @param {{bankVersion?: string|null, formatDate?: (value: unknown) => string, now?: Date}} [options]
 */
export function describeTargetHistory(item, { bankVersion = null, formatDate = String, now = new Date() } = {}) {
  const bankText = bankVersion ? `题库 ${bankVersion}` : '当前题库';
  if (!item || !item.runCount) {
    return { tone: null, baseline: false, short: `${bankText}未运行过`, title: `${bankText}：尚未运行过此目标`, lastRunId: null };
  }
  const last = item.last;
  const lines = [];
  const baseline = Boolean(item.allBaseline ?? item.baseline);
  const baselineSource = item.baseline ? `（最近一份来自 ${formatDate(item.baseline.createdAt)} 的运行）` : '';
  lines.push(
    baseline
      ? `有基线${item.baselineCount > 1 ? ` ${item.baselineCount} 份` : ''}${baselineSource}`
      : item.baseline
        ? `部分目标有基线（${item.baselineCount} 份）${baselineSource}`
        : '暂无基线'
  );
  const score = last.meanScore !== null ? ` · 均分 ${last.meanScore.toFixed(2)}` : '';
  lines.push(`上次运行：${formatDate(last.createdAt)} · ${outcomeText(last)}${score}`);
  if (!last.clean && item.lastClean && item.lastClean.runId !== last.runId)
    lines.push(`上次无异常完成：${formatDate(item.lastClean.createdAt)}`);
  lines.push(`${bankText}共 ${item.runCount} 次运行${item.activeCount ? `，${item.activeCount} 次进行中` : ''}`);
  const shortOutcome = last.notes.length ? `${last.label} · ${last.notes.join(' · ')}` : last.label;
  return {
    tone: last.tone,
    baseline,
    short: `上次 ${compactTime(last.createdAt, now)} ${shortOutcome} · 共 ${item.runCount} 次`,
    title: lines.join('\n'),
    lastRunId: last.runId
  };
}
